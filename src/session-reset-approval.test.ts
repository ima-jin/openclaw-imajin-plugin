import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import * as ed from "@noble/ed25519";
import { canonicalize, verifyMessage } from "./approval-bridge.js";
import { GatewayApprovalsBridge, KernelNotifyError, type KernelApprovalRequestedPayload, type KernelBusEventFrame } from "./gateway-approvals-bridge.js";
import { createAgentNotifyClient } from "./agent-notify.js";
import { createSessionResetApprovals, executeApprovedSessionReset, type SessionResetRequest } from "./session-reset-approval.js";
import { createSessionGateway, type GatewaySession } from "./session-command-gateway.js";
import { buildSessionCommandBody, createSessionCommandAttester, createSessionCommandExecutor, signSessionCommandBody, type SessionCommandFrame } from "./session-commands.js";
import { createLoopTracker } from "./loop-tracker.js";
import type { ApprovalSourceRequest } from "./sources/types.js";

const mocks = vi.hoisted(() => ({ create: vi.fn(), ready: vi.fn(), request: vi.fn(), stop: vi.fn() }));
vi.mock("./gateway-operator-client.js", () => ({ createOperatorGatewayClient: mocks.create }));
vi.mock("openclaw/plugin-sdk/gateway-runtime", () => ({ startGatewayClientWhenEventLoopReady: mocks.ready }));
const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.clearAllMocks();
  mocks.create.mockResolvedValue({ request: mocks.request, stop: mocks.stop });
  mocks.ready.mockResolvedValue({ ready: true });
  mocks.request.mockResolvedValue({ ok: true });
});

describe("approved reset connection lifetime", () => {
  const pin = () => ({
    commandId: "c", agentDid, principal: orgDid, loopId: "loop", sessionKey,
    expectedSessionId: "native", expiresAtMs: Date.now() + 60_000,
  });

  it.each(["aborted", "expired"])("never opens a connection for a grant already %s", async (fault) => {
    const controller = new AbortController();
    const grant = pin();
    if (fault === "aborted") controller.abort();
    else grant.expiresAtMs = Date.now() - 1;
    await expect(executeApprovedSessionReset(grant, { getConfig: () => ({}), signal: controller.signal }))
      .rejects.toMatchObject({ reason: "missing_scope" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each(["aborted", "expired", "throws"])("stops a connection whose startup %s before any privileged RPC", async (fault) => {
    const controller = new AbortController();
    const grant = pin();
    mocks.ready.mockImplementation(async () => {
      if (fault === "aborted") controller.abort();
      if (fault === "expired") grant.expiresAtMs = Date.now() - 1;
      if (fault === "throws") throw new Error("startup unavailable");
      return { ready: true };
    });
    await expect(executeApprovedSessionReset(grant, { getConfig: () => ({}), signal: controller.signal })).rejects.toThrow();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.stop).toHaveBeenCalled();
  });
});
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const agentDid = "did:imajin:agent";
const personalDid = "did:imajin:person";
const orgDid = "did:imajin:business";
const sessionKey = "agent:main:dashboard";
const silent = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

async function fixture(principal = personalDid) {
  const ownerKey = randomBytes(32).toString("hex");
  const kernelKey = randomBytes(32).toString("hex");
  const agentKey = randomBytes(32).toString("hex");
  const actorKey = randomBytes(32);
  const actorPublicKey = Buffer.from(await ed.getPublicKeyAsync(actorKey)).toString("hex");
  const rows: GatewaySession[] = [{ key: sessionKey, sessionId: "native-before" }];
  const tracker = createLoopTracker({ did: agentDid, emit: () => {} });
  tracker.onSessionSnapshot(rows[0]);
  const loopId = tracker.lookupSession(sessionKey)!.loopId;
  const read = vi.fn(async () => ({ sessions: structuredClone(rows) }));
  const gateway = createSessionGateway(read);
  const signal = new AbortController();
  const serviceOf = vi.fn(async () => true);
  const reset = createSessionResetApprovals({
    agentDid, operatorDid: principal, gateway, isServiceOf: serviceOf,
    execute: (pin) => executeApprovedSessionReset(pin, { getConfig: () => ({}), signal: signal.signal }),
  });
  cleanup.push(() => { reset.dispose(); signal.abort(); });
  mocks.request.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
    expect(params.expectedSessionId).toBe(rows[0].sessionId);
    rows[0].sessionId = "native-after";
    return { ok: true };
  });
  const sent = vi.fn();
  const signer = { did: agentDid, signChallenge: async (message: string) =>
    Buffer.from(await ed.signAsync(new TextEncoder().encode(message), Buffer.from(agentKey, "hex"))).toString("hex") };
  const attester = createSessionCommandAttester({ did: agentDid, signer, send: sent });
  const probe: SessionCommandFrame = {
    type: "session.reset", commandId: "reset-1", to: agentDid, principal,
    issuer: "did:imajin:kernel", issuedAt: new Date().toISOString(), payload: { loopId },
  };
  const kernelSignature = await signSessionCommandBody(buildSessionCommandBody(probe), kernelKey);
  const ownerSignature = await signSessionCommandBody(buildSessionCommandBody(probe), ownerKey);
  const executor = createSessionCommandExecutor({
    agentDid, kernelPublicKeyHex: kernelSignature.keyId, allowedPrincipal: principal,
  }, {
    gateway, loopTracker: tracker, resetWithApproval: reset.request, attest: attester,
    resolveServiceOf: async () => [principal], resolvePublicKey: async () => ownerSignature.keyId, logger: silent,
  });
  const published = vi.fn(async (_payload: KernelApprovalRequestedPayload) => {});
  const publishBinding = vi.fn();
  const resolveOperatorPublicKey = vi.fn(async () => ownerSignature.keyId);
  const bridge = new GatewayApprovalsBridge({
    agentDid, operatorDid: principal, agentPrivateKeyHex: agentKey,
    // Legacy bridge setting must NEVER permit an unsigned reset grant.
    requireOperatorCountersignature: false,
  }, new Map([[reset.source.id, reset.source]]), {
    publishApprovalRequested: published, publishMismatch: vi.fn(),
  }, silent, { resolveOperatorPublicKey }, undefined,
  { publishRetryDelaysMs: [], loopTracker: tracker, publishApprovalBinding: publishBinding });
  cleanup.push(() => bridge.dispose());
  let sequence = 0;
  async function command(overrides: Partial<SessionCommandFrame> = {}) {
    const frame = { ...probe, commandId: `reset-${++sequence}`, issuedAt: new Date().toISOString(), ...overrides };
    frame.signature = await signSessionCommandBody(buildSessionCommandBody(frame), kernelKey);
    frame.countersignature = await signSessionCommandBody(buildSessionCommandBody(frame), ownerKey);
    return frame;
  }
  async function start(overrides: Partial<SessionCommandFrame> = {}) {
    const frame = await command(overrides);
    const outcome = executor.handleFrame(frame);
    await vi.waitFor(() => expect(published).toHaveBeenCalled());
    return { outcome, frame, card: published.mock.calls.at(-1)![0] };
  }
  async function decision(card: KernelApprovalRequestedPayload, decision = "approve",
    extraFields: Record<string, unknown> = {}): Promise<KernelBusEventFrame> {
    const fields = { contentHash: card.contentHash.slice(7), decision, decidedAt: new Date().toISOString(), ...extraFields };
    const sig = Buffer.from(await ed.signAsync(
      new TextEncoder().encode(canonicalize(fields)), Buffer.from(ownerKey, "hex"),
    )).toString("hex");
    const actorSignature = {
      keyId: actorPublicKey, alg: "ed25519",
      sig: Buffer.from(await ed.signAsync(new TextEncoder().encode(canonicalize(fields)), actorKey)).toString("hex"),
    };
    return {
      type: "bus_event", eventType: "operator.approval.decided", issuer: principal, subject: agentDid, scope: "operator",
      payload: { ...fields, contentHash: card.contentHash, proposalId: card.proposalId, decidedBy: principal,
        operatorSignature: { keyId: ownerSignature.keyId, alg: "ed25519", sig },
        ...(principal === orgDid ? { actorDid: personalDid, actorSignature } : {}) },
    };
  }
  async function signedOutcome(reason?: string) {
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
    const attestation = sent.mock.calls[0][0].attestation;
    expect(attestation.payload).toMatchObject({
      command: "session.reset", principal, loopId, outcome: reason ? "failed" : "completed",
      ...(reason ? { reason } : {}),
    });
    const pub = Buffer.from(await ed.getPublicKeyAsync(Buffer.from(agentKey, "hex"))).toString("hex");
    expect(await verifyMessage(attestation, pub)).toBe(true);
    return attestation.payload;
  }
  const agentPublicKey = Buffer.from(await ed.getPublicKeyAsync(Buffer.from(agentKey, "hex"))).toString("hex");
  return { reset, bridge, start, decision, rows, sent, read, serviceOf, command, executor, published,
    publishBinding, signedOutcome, agentPublicKey, resolveOperatorPublicKey, loopId, signer };
}

describe("per-request reset operator approval", () => {
  it.each([personalDid, orgDid])("publishes the agent-signed six-field reset pin directly to %s", async (principal) => {
    const h = await fixture(principal);
    const { card, frame, outcome } = await h.start();
    const { contentHash, signature, signerDid, ...digest } = card;
    expect(Object.keys(digest).sort()).toEqual(["detail", "keysTouched", "kind", "proposalId", "source", "summary"]);
    expect(digest).toMatchObject({
      source: "session-reset", kind: "session-reset:once", keysTouched: [],
      detail: {
        commandId: frame.commandId, agentDid: signerDid, principal, loopId: h.loopId,
        method: "sessions.reset", requiredScope: "operator.admin", expectedSessionId: "native-before",
        targetHash: createHash("sha256").update(sessionKey).digest("hex"),
        expiresAt: new Date(Date.parse(frame.issuedAt) + 300_000).toISOString(),
        sourceRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(signerDid).toBe(agentDid);
    const bytes = new TextEncoder().encode(canonicalize(digest));
    expect(contentHash).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
    expect(await ed.verifyAsync(Buffer.from(signature, "hex"), bytes, Buffer.from(h.agentPublicKey, "hex"))).toBe(true);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = `${encode({ typ: "app-service+jwt", alg: "EdDSA" })}.${encode({
      azp: agentDid, sub: agentDid, aud: "imajin:apps", scope: "notify:send", exp: Date.now() / 1000 + 600,
    })}.fixture`;
    const fetch = vi.fn(async (url: string, _init: RequestInit) => Response.json(
      url.endsWith("/token/service") ? { token, expiresIn: 600, scopes: ["notify:send"] } : {},
    ));
    vi.stubGlobal("fetch", fetch);
    const client = createAgentNotifyClient({
      nodeUrl: "https://kernel.test/", operatorDid: principal, signer: h.signer, actAs: principal,
    });
    await client.publishApprovalRequested(card);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toBe("https://kernel.test/auth/api/apps/token/service");
    const mint = JSON.parse(fetch.mock.calls[0][1].body as string);
    expect(mint.appDid).toBe(agentDid);
    expect(await ed.verifyAsync(Buffer.from(mint.signature, "hex"),
      new TextEncoder().encode(`${agentDid}:${mint.nonce}:${mint.timestamp}`),
      Buffer.from(h.agentPublicKey, "hex"))).toBe(true);
    expect(fetch).toHaveBeenCalledWith("https://kernel.test/notify/api/send", expect.objectContaining({ method: "POST" }));
    const headers = new Headers(fetch.mock.calls[1][1].headers);
    expect(headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(headers.get("x-acting-as")).toBe(principal);
    expect(headers.has("x-webhook-secret")).toBe(false);
    const body = JSON.parse(fetch.mock.calls[1][1].body as string);
    expect(body).toEqual({ to: principal, scope: "operator.approval.requested", data: card });
    expect(JSON.stringify(body)).not.toContain(sessionKey);
    h.reset.dispose();
    expect(await outcome).toMatchObject({ reason: "missing_scope" });
  });

  it.each(["unsigned", "expired", "misaddressed", "principal_mismatch", "missing_countersignature", "invalid_payload"])(
    "does not stage authority for a command rejected as %s", async (reason) => {
      const h = await fixture();
      const overrides: Partial<SessionCommandFrame> = {};
      if (reason === "expired") overrides.issuedAt = new Date(Date.now() - 600_000).toISOString();
      if (reason === "misaddressed") overrides.to = "did:imajin:other-agent";
      if (reason === "principal_mismatch") overrides.principal = orgDid;
      if (reason === "invalid_payload") overrides.payload = { loopId: "loop", scope: "operator.admin" };
      const frame = await h.command(overrides);
      if (reason === "unsigned") delete frame.signature;
      if (reason === "missing_countersignature") delete frame.countersignature;
      expect(await h.executor.handleFrame(frame)).toMatchObject({ ok: false, reason });
      expect(h.published).not.toHaveBeenCalled();
      expect(mocks.create).not.toHaveBeenCalled();
    },
  );

  it.each([10_000, 3_600_000])("caps a signed %dms request at the earlier command deadline or five minutes", async (ttl) => {
    const h = await fixture();
    const issuedAt = new Date().toISOString();
    const expiresAt = new Date(Date.parse(issuedAt) + ttl).toISOString();
    const { card, outcome } = await h.start({ issuedAt, expiresAt });
    expect(card.detail.expiresAt).toBe(new Date(Date.parse(issuedAt) + Math.min(ttl, 300_000)).toISOString());
    h.reset.dispose();
    expect(await outcome).toMatchObject({ reason: "missing_scope" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([personalDid, orgDid])("resets only after the acting operator %s signs this card, then retires admin", async (principal) => {
    const h = await fixture(principal);
    const { outcome, card, frame } = await h.start();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(h.sent).not.toHaveBeenCalled();
    expect(card).toMatchObject({
      source: "session-reset", kind: "session-reset:once",
      detail: { commandId: frame.commandId, principal, method: "sessions.reset", requiredScope: "operator.admin",
        expectedSessionId: "native-before" },
    });
    expect(JSON.stringify(card)).not.toContain(sessionKey);
    await h.bridge.republishApprovalBindings();
    expect(h.publishBinding).not.toHaveBeenCalled();
    const grant = await h.decision(card);
    if (principal === orgDid) {
      expect(grant).toMatchObject({
        issuer: orgDid, payload: { decidedBy: orgDid, actorDid: personalDid, actorSignature: { alg: "ed25519" } },
      });
      expect(grant.payload!.actorSignature).not.toEqual(grant.payload!.operatorSignature);
    } else {
      expect(grant.payload).not.toHaveProperty("actorDid");
      expect(grant.payload).not.toHaveProperty("actorSignature");
    }
    await Promise.all([h.bridge.handleKernelDecision(grant), h.bridge.handleKernelDecision(grant)]);
    expect(await outcome).toMatchObject({ ok: true });
    expect(h.rows[0].sessionId).toBe("native-after");
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.create.mock.calls[0][0].scopes).toEqual(["operator.admin"]);
    expect(mocks.request).toHaveBeenCalledOnce();
    expect(mocks.request).toHaveBeenCalledWith("sessions.reset", {
      key: sessionKey, expectedSessionId: "native-before", reason: "reset",
    });
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(h.resolveOperatorPublicKey).toHaveBeenCalledWith(principal);
    await h.signedOutcome();
    await h.bridge.handleKernelDecision(grant);
    expect(await h.executor.handleFrame(frame)).toMatchObject({ reason: "replayed" });
    expect(mocks.create).toHaveBeenCalledOnce();
    const second = h.executor.handleFrame(await h.command());
    await vi.waitFor(() => expect(h.published).toHaveBeenCalledTimes(2));
    expect(mocks.create).toHaveBeenCalledOnce(); // no standing grant for the next reset
    h.reset.dispose();
    expect(await second).toMatchObject({ reason: "missing_scope" });
  });

  describe.each([personalDid, orgDid])("refusal for acting principal %s", (principal) => {
    it.each(["reject", "withdrawn"])("preserves a signed missing_scope with actionable /jin detail after %s", async (decision) => {
      const h = await fixture(principal);
      const { card, outcome } = await h.start();
      await h.bridge.handleKernelDecision(await h.decision(card, decision));
      expect(await outcome).toMatchObject({ reason: "missing_scope" });
      expect(await h.signedOutcome("missing_scope")).toMatchObject({ detail: expect.stringContaining("/jin") });
      expect(h.rows[0].sessionId).toBe("native-before");
      expect(mocks.create).not.toHaveBeenCalled();
    });
  });

  it.each(["mode", "replyMessage"])("rejects reset-specific forbidden %s even when countersigned", async (field) => {
    const h = await fixture(orgDid);
    const { card, outcome } = await h.start();
    const grant = await h.decision(card, "approve", { [field]: field === "mode" ? "allow-once" : "" });
    expect(await h.bridge.handleKernelDecision(grant)).toBe("rejected");
    expect(mocks.create).not.toHaveBeenCalled();
    h.reset.dispose();
    expect(await outcome).toMatchObject({ reason: "missing_scope" });
    await h.signedOutcome("missing_scope");
  });

  it.each(["actor only", "personal signature", "decidedBy", "subject", "invalid signature", "prefixed digest"])(
    "does not substitute human authority for the org pin: %s", async (fault) => {
      const h = await fixture(orgDid);
      const { card, outcome } = await h.start();
      const grant = await h.decision(card, "approve", fault === "prefixed digest" ? { contentHash: card.contentHash } : {});
      if (fault === "actor only") delete grant.payload!.operatorSignature;
      if (fault === "personal signature") grant.payload!.operatorSignature = grant.payload!.actorSignature;
      if (fault === "decidedBy") grant.payload!.decidedBy = personalDid;
      if (fault === "subject") grant.subject = "did:imajin:another-org";
      if (fault === "invalid signature") (grant.payload!.operatorSignature as { sig: string }).sig = "00".repeat(64);
      expect(await h.bridge.handleKernelDecision(grant)).toBe("rejected");
      expect(mocks.create).not.toHaveBeenCalled();
      h.reset.dispose();
      expect(await outcome).toMatchObject({ reason: "missing_scope" });
      await h.signedOutcome("missing_scope");
    },
  );

  it.each(["unsigned", "wrong operator", "wrong key", "wrong hash", "wrong proposal"])("refuses a %s approval without admin authority", async (fault) => {
    const h = await fixture(orgDid);
    const { card, outcome } = await h.start();
    const grant = await h.decision(card);
    if (fault === "unsigned") delete grant.payload!.operatorSignature;
    if (fault === "wrong operator") grant.issuer = personalDid;
    if (fault === "wrong key") (grant.payload!.operatorSignature as { keyId: string }).keyId = randomBytes(32).toString("hex");
    if (fault === "wrong hash") grant.payload!.contentHash = `sha256:${"0".repeat(64)}`;
    if (fault === "wrong proposal") grant.payload!.proposalId = "another-request";
    await h.bridge.handleKernelDecision(grant);
    expect(mocks.create).not.toHaveBeenCalled();
    h.reset.dispose();
    expect(await outcome).toMatchObject({ reason: "missing_scope" });
    await h.signedOutcome("missing_scope");
  });

  it.each(["replaced", "archived", "gone", "unserved", "unverifiable"])("refuses a grant after its target or authority is %s", async (change) => {
    const h = await fixture();
    const { card, outcome } = await h.start();
    if (change === "replaced") h.rows[0].sessionId = "changed";
    if (change === "archived") h.rows[0].archived = true;
    if (change === "gone") h.rows.length = 0;
    if (change === "unserved") h.serviceOf.mockResolvedValue(false);
    if (change === "unverifiable") h.serviceOf.mockRejectedValue(new Error("identity lookup unavailable"));
    await h.bridge.handleKernelDecision(await h.decision(card));
    expect(await outcome).toMatchObject({ reason: "missing_scope" });
    await h.signedOutcome("missing_scope");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("expires without a grant and never accepts a late decision", async () => {
    const h = await fixture();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { card, outcome } = await h.start();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(await outcome).toMatchObject({ reason: "missing_scope" });
    await h.bridge.handleKernelDecision(await h.decision(card));
    expect(mocks.create).not.toHaveBeenCalled();
    await h.signedOutcome("missing_scope");
  });

  it("attests card publication failure without opening admin", async () => {
    const h = await fixture();
    h.published.mockRejectedValue(new KernelNotifyError(400, "card rejected"));
    const { outcome } = await h.start();
    expect(await outcome).toMatchObject({ reason: "missing_scope" });
    await h.signedOutcome("missing_scope");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each(["ready", "scope", "rpc", "unconfirmed"])("retires the request connection on %s failure and signs the refusal", async (fault) => {
    const h = await fixture();
    if (fault === "ready") mocks.ready.mockResolvedValue({ ready: false });
    if (fault === "scope") mocks.request.mockRejectedValue(new Error("FORBIDDEN: missing scope: operator.admin"));
    if (fault === "rpc") mocks.request.mockRejectedValue(new Error("private gateway diagnostic"));
    if (fault === "unconfirmed") mocks.request.mockResolvedValue({});
    const { card, outcome } = await h.start();
    await h.bridge.handleKernelDecision(await h.decision(card));
    expect(await outcome).toMatchObject({ ok: false });
    expect(mocks.stop).toHaveBeenCalledOnce();
    const payload = await h.signedOutcome(fault === "ready" || fault === "scope" ? "missing_scope" : "gateway_error");
    expect(JSON.stringify(payload)).not.toContain("private gateway diagnostic");
  });
});

describe("reset source guards", () => {
  function source() {
    const execute = vi.fn(async () => {});
    const rows: GatewaySession[] = [{ key: sessionKey, sessionId: "native" }];
    const reset = createSessionResetApprovals({ agentDid, operatorDid: orgDid,
      gateway: { list: async () => rows }, isServiceOf: async () => true, execute });
    cleanup.push(() => reset.dispose());
    const cards: ApprovalSourceRequest[] = [];
    const input: SessionResetRequest = { commandId: "c", agentDid, principal: orgDid,
      loopId: "loop", sessionKey, expiresAtMs: Date.now() + 60_000 };
    return { reset, execute, rows, cards, input };
  }

  it("fails immediately if the bridge is unavailable or stopped", async () => {
    const h = source();
    await expect(h.reset.request(h.input)).rejects.toMatchObject({ reason: "missing_scope" });
    h.reset.source.subscribe(() => {});
    h.reset.dispose();
    await expect(h.reset.request(h.input)).rejects.toMatchObject({ reason: "missing_scope" });
    expect(h.execute).not.toHaveBeenCalled();
  });

  it.each(["principal", "agentDid", "expired", "nan", "missing", "duplicate"])("fails closed for %s input", async (fault) => {
    const h = source();
    h.reset.source.subscribe((card) => h.cards.push(card));
    if (fault === "principal") h.input.principal = personalDid;
    if (fault === "agentDid") h.input.agentDid = "did:imajin:other";
    if (fault === "expired") h.input.expiresAtMs = Date.now() - 1;
    if (fault === "nan") h.input.expiresAtMs = NaN;
    if (fault === "missing") h.rows.length = 0;
    let first: Promise<unknown> | undefined;
    if (fault === "duplicate") {
      first = h.reset.request(h.input).catch((error: unknown) => error);
      await vi.waitFor(() => expect(h.cards).toHaveLength(1));
    }
    await expect(h.reset.request(h.input)).rejects.toMatchObject({
      reason: fault === "missing" ? "session_not_found" : "missing_scope",
    });
    h.reset.dispose();
    await first;
    expect(h.execute).not.toHaveBeenCalled();
  });

  it("does not reuse a consumed request or accept another revision", async () => {
    const h = source();
    h.reset.source.subscribe((card) => h.cards.push(card));
    const outcome = h.reset.request(h.input).catch((error: unknown) => error);
    await vi.waitFor(() => expect(h.cards).toHaveLength(1));
    const card = h.cards[0];
    expect(await h.reset.source.resolve(card.proposalId, "approve", "other-revision")).toEqual({ applied: true });
    expect(await outcome).toMatchObject({ reason: "missing_scope" });
    expect(await h.reset.source.resolve(card.proposalId, "approve", card.sourceRevision)).toEqual({ applied: false });
    expect(h.execute).not.toHaveBeenCalled();
  });

  it("bounds the pending queue and fails closed when capacity is reached", async () => {
    const h = source();
    h.reset.source.subscribe((card) => h.cards.push(card));
    const outcomes = Array.from({ length: 128 }, (_, i) =>
      h.reset.request({ ...h.input, commandId: `pending-${i}` }).catch((error: unknown) => error));
    await vi.waitFor(() => expect(h.cards).toHaveLength(128));
    await expect(h.reset.request(h.input)).rejects.toMatchObject({ reason: "missing_scope" });
    h.reset.dispose();
    await Promise.all(outcomes);
    expect(h.execute).not.toHaveBeenCalled();
  });
});
