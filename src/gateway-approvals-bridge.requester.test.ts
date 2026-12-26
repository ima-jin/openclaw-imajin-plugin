import { generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalize, type SignedMessage } from "./approval-bridge.js";
import { approvalRequesterAgentId, type ApprovalRequester, type ApprovalRequesterContext } from "./approval-requester.js";
import { ApprovalExecutionRegistry, type ApprovalLoopBinding } from "./approval-execution.js";
import { ApprovalsStateStore } from "./approvals-state.js";
import { ApprovalsCursorStore, APPROVAL_DECIDED_EVENT_TYPE } from "./approvals-catchup.js";
import { GatewayApprovalsBridge, KernelNotifyError, type KernelApprovalRequestedPayload, type KernelBusEventFrame } from "./gateway-approvals-bridge.js";
import { createGatewayExecSource, type GatewayExecApprovalRecord } from "./sources/gateway-exec.js";
import type { ApprovalSource } from "./sources/types.js";

const OPERATOR = "did:imajin:operator";
const NODE = "https://kernel.invalid";
const scope = { nodeUrl: NODE, agentDid: "did:imajin:main", operatorDid: OPERATOR };
const bridges: GatewayApprovalsBridge[] = [];
afterEach(() => { for (const bridge of bridges.splice(0)) bridge.dispose(); });

function identity(id: string) {
  const keys = generateKeyPairSync("ed25519");
  const publicHex = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const signer = {
    did: `did:imajin:${id}`,
    signChallenge: vi.fn(async (message: string) => sign(null, Buffer.from(message), keys.privateKey).toString("hex")),
  };
  const kernel = { publishApprovalRequested: vi.fn(async (_card: KernelApprovalRequestedPayload) => {}),
    publishMismatch: vi.fn(async () => {}) };
  return {
    keys, publicHex, signer, kernel, actAs: `did:imajin:org-${id}`,
    publishApprovalBinding: vi.fn(async (_binding: SignedMessage<ApprovalLoopBinding>) => {}),
  };
}

function setup(agentId = "tenant", store = new ApprovalsStateStore(undefined, scope)) {
  const main = identity("main");
  const tenant = identity("tenant");
  const operator = identity("operator");
  const identities = new Map<string, ApprovalRequester>([["main", main], ["tenant", tenant]]);
  const record: GatewayExecApprovalRecord = {
    id: "exec-1", createdAtMs: Date.now(), expiresAtMs: Date.parse("2035-01-01"),
    request: { command: "printf safe", agentId, sessionKey: `agent:${agentId}:main` },
  };
  let requested!: (record: GatewayExecApprovalRecord) => void;
  const client = {
    list: vi.fn(async () => [record]), resolve: vi.fn(async () => ({ applied: true })),
    onRequested: (handler: typeof requested) => { requested = handler; }, onFinished: vi.fn(),
  };
  const source = createGatewayExecSource(client, { agentDid: main.signer.did });
  const registry = new ApprovalExecutionRegistry();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const sources = new Map<string, ApprovalSource>([[source.id, source]]);
  const lookupRef = vi.fn(() => ({
    loopId: "loop-1", parentLoopId: null, agentDid: `did:imajin:${agentId}`,
  }));
  const config = { agentDid: main.signer.did, operatorDid: OPERATOR, agentSigner: main.signer,
    getRequester: (id: string) => identities.get(id), requireOperatorCountersignature: true };
  const makeBridge = (stateStore = store) => {
    const bridge = new GatewayApprovalsBridge(config, sources, main.kernel, logger,
      { resolveOperatorPublicKey: async () => operator.publicHex }, undefined,
      { stateStore, executionRegistry: registry, publishRetryDelaysMs: [],
        loopTracker: { lookupRef, block: vi.fn(), unblock: vi.fn() }, loopBlockSweepIntervalMs: 0 });
    bridges.push(bridge);
    return bridge;
  };
  const bridge = makeBridge();
  const card = () => (agentId === "main" ? main : tenant).kernel.publishApprovalRequested.mock.calls[0]?.[0];
  const frame = (): KernelBusEventFrame => {
    const contentHash = card().contentHash;
    const decidedAt = new Date().toISOString();
    const fields = { contentHash: contentHash.replace(/^sha256:/, ""), decision: "approve", decidedAt };
    return {
      type: "bus_event", eventType: APPROVAL_DECIDED_EVENT_TYPE, issuer: OPERATOR,
      subject: OPERATOR, scope: "operator",
      payload: { proposalId: record.id, decision: "approve", decidedBy: OPERATOR, contentHash, decidedAt,
        operatorSignature: { alg: "ed25519", keyId: operator.publicHex,
          sig: sign(null, Buffer.from(canonicalize(fields)), operator.keys.privateKey).toString("hex") } },
    };
  };
  return { bridge, main, tenant, identities, source, sources, client, record, registry, frame, card,
    emit: () => requested(record), logger, lookupRef, store, makeBridge };
}

describe("trusted approval requester context", () => {
  it.each([
    [{ agentId: "tenant" }, "tenant"],
    [{ sessionKey: "agent:tenant:main" }, "tenant"],
    [{ agentId: "tenant", sessionKey: "agent:tenant:main" }, "tenant"],
    [{ agentId: "main", sessionKey: "agent:tenant:main" }, undefined],
    [{}, undefined], [{ agentId: "" }, undefined], [{ agentId: " main" }, undefined],
    [{ agentId: "__proto__" }, undefined], [{ sessionKey: "agent:tenant:" }, undefined],
    [{ agentId: "tenant", sessionKey: "" }, undefined],
    [{ agentId: "tenant", sessionKey: "foreign" }, undefined],
    [{ agentId: "tenant", sessionKey: 42 }, undefined],
    [{ agentId: 42, sessionKey: "agent:tenant:main" }, undefined],
  ])("resolves host context %j without stripping selectors", (context, expected) => {
    expect(approvalRequesterAgentId(context as ApprovalRequesterContext)).toBe(expected);
  });
});

describe("gateway-wide approval requester attribution", () => {
  it.each(["main", "tenant"])("signs %s live/backfill requests and bindings only as their requester", async (agentId) => {
    const f = setup(agentId);
    f.emit();
    await vi.waitFor(() => expect(f.card()).toBeDefined());
    await f.bridge.reconcile();
    const owner = agentId === "main" ? f.main : f.tenant;
    const other = agentId === "main" ? f.tenant : f.main;
    const { signature, signerDid, contentHash, ...digest } = f.card();
    expect(signerDid).toBe(owner.signer.did);
    expect(digest.detail.requestedBy).toBe(owner.signer.did);
    expect(verify(null, Buffer.from(canonicalize(digest)), owner.keys.publicKey, Buffer.from(signature, "hex"))).toBe(true);
    expect(other.signer.signChallenge).not.toHaveBeenCalled();
    expect(other.kernel.publishApprovalRequested).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(owner.publishApprovalBinding).toHaveBeenCalledOnce());
    const binding = owner.publishApprovalBinding.mock.calls[0][0];
    expect(binding.from).toBe(owner.signer.did);
    expect(binding.payload).toMatchObject({ agentDid: owner.signer.did, approvalId: f.record.id, loopId: "loop-1" });
    const { signature: bindingSignature, ...unsigned } = binding;
    expect(verify(null, Buffer.from(canonicalize(unsigned)), owner.keys.publicKey, Buffer.from(bindingSignature, "hex"))).toBe(true);
    expect(JSON.stringify(binding)).not.toContain("agent:");
    await f.bridge.republishApprovalBindings();
    expect(owner.publishApprovalBinding).toHaveBeenCalledTimes(2);
    expect(owner.kernel.publishApprovalRequested).toHaveBeenCalledOnce();
    expect(f.registry.claim(f.record.id)).toBe(true);
    expect(contentHash).toMatch(/^sha256:/);
  });

  it.each(["missing", "unresolved", "conflict", "malformed-session", "detail-only"])(
    "withholds and denies %s requesters, with no gateway fallback", async (failure) => {
      const f = setup();
      if (failure === "missing") f.record.request = { command: "printf safe" };
      if (failure === "unresolved") f.identities.delete("tenant");
      if (failure === "conflict") f.record.request.agentId = "main";
      if (failure === "malformed-session") f.record.request.sessionKey = "tenant";
      if (failure === "detail-only") f.record.request = { command: "printf safe", requestedBy: f.main.signer.did };
      await f.bridge.reconcile();
      expect(f.main.signer.signChallenge).not.toHaveBeenCalled();
      expect(f.tenant.signer.signChallenge).not.toHaveBeenCalled();
      expect(f.main.kernel.publishApprovalRequested).not.toHaveBeenCalled();
      expect(f.tenant.kernel.publishApprovalRequested).not.toHaveBeenCalled();
      expect(f.client.resolve.mock.calls).toEqual([[f.record.id, "deny"]]);
    },
  );

  it("does not bind a tenant approval to the gateway's loop", async () => {
    const f = setup();
    f.lookupRef.mockReturnValue({ loopId: "main-loop", parentLoopId: null, agentDid: f.main.signer.did });
    await f.bridge.reconcile();
    expect(f.tenant.publishApprovalBinding).not.toHaveBeenCalled();
    expect(f.main.publishApprovalBinding).not.toHaveBeenCalled();
    expect(f.registry.getBinding(f.record.id)).toBeUndefined();
  });

  it("rejects a local loop owner that conflicts with trusted requester context", async () => {
    const f = setup();
    const [request] = await f.source.list();
    vi.spyOn(f.source, "list").mockResolvedValue([{ ...request, owner: { sessionKey: "agent:main:main" } }]);
    await f.bridge.reconcile();
    expect(f.tenant.signer.signChallenge).not.toHaveBeenCalled();
    expect(f.main.signer.signChallenge).not.toHaveBeenCalled();
    expect(f.client.resolve.mock.calls).toEqual([[f.record.id, "deny"]]);
  });

  it("never retries tenant notification rejection with gateway credentials", async () => {
    const f = setup();
    f.tenant.kernel.publishApprovalRequested.mockRejectedValue(new KernelNotifyError(403, "unavailable"));
    await f.bridge.reconcile();
    expect(f.tenant.kernel.publishApprovalRequested).toHaveBeenCalledOnce();
    expect(f.main.kernel.publishApprovalRequested).not.toHaveBeenCalled();
    expect(f.main.signer.signChallenge).not.toHaveBeenCalled();
    expect(f.client.resolve.mock.calls).toEqual([[f.record.id, "deny"]]);
  });

  it.each(["system-agent", "imajin-catalog", "session-reset"])("keeps genuine %s administration on the gateway", async (sourceId) => {
    const f = setup();
    f.sources.clear();
    f.sources.set(sourceId, { id: sourceId, list: async () => [{
      proposalId: "admin", kind: `${sourceId}:admin`, summary: "Gateway administration", sourceRevision: "rev",
    }], subscribe: () => () => {}, getCurrent: async () => null, resolve: vi.fn() });
    await f.bridge.reconcile();
    expect(f.main.kernel.publishApprovalRequested).toHaveBeenCalledOnce();
    expect(f.main.kernel.publishApprovalRequested.mock.calls[0][0].signerDid).toBe(f.main.signer.did);
    expect(f.tenant.signer.signChallenge).not.toHaveBeenCalled();
  });

  it.each(["main", "tenant"])("uses gateway catch-up for %s decisions with countersignatures and one execution", async (agentId) => {
    const f = setup(agentId);
    await f.bridge.reconcile();
    const frame = f.frame();
    const cursorStore = new ApprovalsCursorStore(undefined, scope);
    const requestRaw = vi.fn(async (path: string) => {
      const cursor = new URL(path, NODE).searchParams.get("cursor");
      return { status: 200, contentType: "application/json", text: JSON.stringify({
        entitledEventTypes: [APPROVAL_DECIDED_EVENT_TYPE], nextCursor: "7",
        events: cursor === "7" ? [] : [{ ...frame, id: "evt", cursor: "7" }],
      }) };
    });
    await Promise.all([
      f.bridge.handleKernelDecision(frame),
      f.bridge.syncWithKernel({ http: { requestRaw }, cursorStore, operatorDid: OPERATOR }),
    ]);
    expect(f.client.resolve.mock.calls).toEqual([[f.record.id, "allow-once"]]);
    expect(cursorStore.get()).toBe("7");
    for (const [, options] of requestRaw.mock.calls as unknown as Array<[string, unknown]>) {
      expect(options).toEqual({ onBehalfOf: "self" });
    }
    expect(f.main.kernel.publishApprovalRequested).toHaveBeenCalledTimes(agentId === "main" ? 1 : 0);
  });

  it.each(["requester-drift", "session-drift", "identity-retired", "identity-replaced", "selector-stripped", "signature", "issuer", "subject", "hash", "detail"])(
    "rejects %s before consuming an execution claim", async (failure) => {
      const f = setup();
      await f.bridge.reconcile();
      const frame = f.frame();
      if (failure === "requester-drift") f.record.request.agentId = "main";
      if (failure === "session-drift") f.record.request.sessionKey = "agent:tenant:other";
      if (failure === "identity-retired") f.identities.delete("tenant");
      if (failure === "identity-replaced") f.identities.set("tenant", f.main);
      if (failure === "selector-stripped") f.identities.set("tenant", { ...f.tenant, actAs: undefined });
      if (failure === "signature") delete frame.payload!.operatorSignature;
      if (failure === "issuer") frame.issuer = f.tenant.signer.did;
      if (failure === "subject") frame.subject = f.tenant.signer.did;
      if (failure === "hash") frame.payload!.contentHash = "sha256:" + "0".repeat(64);
      if (failure === "detail") f.record.request.command = "changed";
      expect(await f.bridge.handleKernelDecision(frame)).toBe("rejected");
      expect(f.client.resolve).not.toHaveBeenCalled();
      expect(f.registry.claim(f.record.id)).toBe(true);
      expect(f.main.kernel.publishMismatch).not.toHaveBeenCalled();
    },
  );

  it("retains requester attribution over disk restore without re-signing as gateway", async () => {
    const dir = await mkdtemp(join(tmpdir(), "approval-requester-"));
    const file = join(dir, "state.json");
    const f = setup("tenant", new ApprovalsStateStore(file, scope));
    // Exercise omitted properties across JSON serialization.
    delete f.record.request.agentId;
    await f.bridge.reconcile();
    const frame = f.frame();
    f.bridge.dispose();
    const store = new ApprovalsStateStore(file, scope);
    await store.load();
    expect(store.proposals.get(f.record.id)?.signerDid).toBe(f.tenant.signer.did);
    expect(JSON.stringify(JSON.parse(await readFile(file, "utf8")))).not.toContain("privateKey");
    const restored = f.makeBridge(store);
    await restored.reconcile();
    expect(f.tenant.kernel.publishApprovalRequested).toHaveBeenCalledOnce();
    expect(await restored.handleKernelDecision(frame)).toBe("applied");
    expect(f.main.signer.signChallenge).not.toHaveBeenCalled();
  });

  it("never upgrades a pre-attribution persisted card to tenant authority", async () => {
    const f = setup();
    await f.bridge.reconcile();
    delete f.store.proposals.get(f.record.id)!.signerDid;
    expect(await f.bridge.handleKernelDecision(f.frame())).toBe("rejected");
    expect(f.client.resolve).not.toHaveBeenCalled();
    expect(f.registry.claim(f.record.id)).toBe(true);
  });

  it("fails closed if identity retires during signing and never logs signer diagnostics", async () => {
    const f = setup();
    f.tenant.signer.signChallenge.mockImplementationOnce(async () => {
      f.identities.delete("tenant");
      return "retired-signature";
    });
    await f.bridge.reconcile();
    expect(f.tenant.kernel.publishApprovalRequested).not.toHaveBeenCalled();
    expect(f.main.kernel.publishApprovalRequested).not.toHaveBeenCalled();
    expect(f.client.resolve.mock.calls).toEqual([[f.record.id, "deny"]]);
    const g = setup();
    g.tenant.signer.signChallenge.mockRejectedValue(new Error("protected-provider-diagnostic"));
    await g.bridge.reconcile();
    expect(JSON.stringify(g.logger.error.mock.calls)).not.toContain("protected-provider-diagnostic");
  });
});
