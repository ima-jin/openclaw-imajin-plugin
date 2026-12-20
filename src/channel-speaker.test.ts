import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import type { AgentIdentity } from "./agent-identities.js";
import { ImajinClient } from "./client.js";
import { canonicalize } from "./approval-bridge.js";
import type { GatewayOperator } from "./webchat-operator.js";
import { readGatewayOperator } from "./webchat-operator.js";
import {
  CHANNEL_SPEAKER_PATH, createChannelAdmissionHandler, createChannelIngressHandler, createChannelSpeakerResolver,
  type ChannelIngressContext,
} from "./channel-speaker.js";

const account = { channel: "telegram", channelUid: "12345" };
const linked = { did: "did:imajin:human", admitted: true, reason: null };

function fixture(actAs: string | undefined = "did:imajin:org", getGatewayOperator?: () => GatewayOperator | undefined) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signer = {
    did: "did:imajin:bot",
    publicKey: (publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(-32).toString("hex"),
    signChallenge: vi.fn(async (text: string) => sign(null, Buffer.from(text), privateKey).toString("hex")),
  };
  const identity: AgentIdentity = {
    config: { did: signer.did, actAs, keypair: { source: "store", provider: "sealed", id: "bot" } },
    signer, client: new ImajinClient({ nodeUrl: "https://kernel.invalid", signer, did: signer.did }),
  };
  let current: AgentIdentity | undefined = identity;
  const auth = {
    identity: vi.fn((id: string) => {
      if (id !== "bot" || !current) throw new Error("private identity diagnostic");
      return current;
    }),
    credential: vi.fn(async () => ({ token: "fixture-bot-credential", expiresAt: Date.now() + 600_000 })),
  };
  const lookup = vi.fn(async (_url?: unknown, _init?: any) => Response.json(linked));
  const resolve = createChannelSpeakerResolver("https://kernel.invalid///", auth, lookup);
  const records: any[] = [];
  const post = vi.fn(async (_url, init) => {
    records.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  });
  const abort = new AbortController();
  const warn = vi.fn();
  const recordSpeakerReceipt = vi.fn();
  const handler = createChannelIngressHandler({
    nodeUrl: "https://kernel.invalid", getIdentity: (id) => id === "bot" ? current : undefined,
    resolveSpeaker: resolve, signal: abort.signal, fetchImpl: post, warn,
    getGatewayOperator,
  });
  const admission = createChannelAdmissionHandler({
    getIdentity: (id) => id === "bot" ? current : undefined,
    requiresAdmission: (id) => (id === undefined || id === "bot") && Boolean(identity.config.actAs && identity.config.actAs !== identity.config.did),
    resolveSpeaker: resolve, signal: abort.signal, getGatewayOperator, recordOperatorTurn: handler,
    recordSpeakerReceipt,
  });
  const context: ChannelIngressContext = {
    agentId: "bot", sessionKey: "agent:bot:telegram:group:team",
    channelId: "telegram", senderId: account.channelUid, runId: "turn-one",
  };
  return { identity, publicKey, auth, lookup, resolve, records, post, abort, warn, handler, admission, context, recordSpeakerReceipt,
    retire: () => { current = undefined; }, replace: () => { current = { ...identity }; } };
}

afterEach(() => vi.useRealTimers());

describe("org channel admission before dispatch", () => {
  const refusal = { handled: true, text: expect.stringContaining("could not admit") };

  it.each(["did:imajin:owner", "did:imajin:business"])(
    "recovers token-auth TUI as %s after upgrade, even while kernel calls fail", async (actAs) => {
      const context = { channelId: "webchat", sessionKey: "agent:bot:main", messageId: "tui-message" };
      const scope = {
        hasCurrentClientAuthority: vi.fn(() => true),
        client: {
          connect: { role: "operator", client: { id: "openclaw-tui", mode: "ui" } },
          authPolicy: { authMethod: "token" },
          internal: { authenticatedOperator: true },
        },
      };
      const f = fixture(actAs, () => readGatewayOperator(() => scope));
      f.lookup.mockRejectedValue(new Error("kernel unavailable"));
      f.post.mockRejectedValue(new Error("receipt unavailable"));
      expect(await f.admission({ senderId: "not-owner-evidence" }, context)).toBeUndefined();
      await vi.waitFor(() => expect(f.post).toHaveBeenCalledOnce());
      expect(f.records).toEqual([]);
      expect(f.lookup).not.toHaveBeenCalled();
      expect(f.auth.credential).not.toHaveBeenCalled();
      scope.hasCurrentClientAuthority.mockReturnValue(false);
      expect(await f.admission({}, context)).toEqual(refusal);
    },
  );

  it.each(["did:imajin:owner", "did:imajin:business"])(
    "keeps unlinked Telegram refused under operator authority for %s and names the real approval page", async (actAs) => {
      const f = fixture(actAs, () => ({ assertCurrent: () => {} }));
      f.lookup.mockResolvedValue(Response.json({ did: null, admitted: false, reason: "unknown_sender" }));
      const decision = await f.admission({
        channel: "telegram", ...{ senderIsOwner: true, commandAuthorized: true },
      }, f.context);
      expect(decision).toEqual(refusal);
      expect(decision!.text).toContain("/auth/channel-link/<token>");
      expect(decision!.text).toContain("private");
      expect(decision!.text).toContain("TUI/Control UI");
      expect(decision!.text).not.toContain("/auth/settings");
      expect(f.lookup).toHaveBeenCalledOnce();
      expect(f.recordSpeakerReceipt).not.toHaveBeenCalled();
    },
  );

  it("records only a kernel-issued receipt for the admitted sender and exact session", async () => {
    const f = fixture();
    f.lookup.mockResolvedValue(Response.json({ ...linked, receiptId: "att_123" }));
    expect(await f.admission({}, f.context)).toBeUndefined();
    expect(f.recordSpeakerReceipt).toHaveBeenCalledWith(
      "bot", f.context.sessionKey, "telegram", account.channelUid, "att_123",
    );
  });

  it.each([undefined, null, "msg_wrong", "did:imajin:human", "att_", "att_bad\n", `att_${"x".repeat(151)}`])(
    "omits invalid/legacy receipt %# without changing admission", async (receiptId) => {
      const f = fixture();
      f.lookup.mockResolvedValue(Response.json({ ...linked, receiptId }));
      expect(await f.admission({}, f.context)).toBeUndefined();
      expect(f.recordSpeakerReceipt).not.toHaveBeenCalled();
    },
  );

  it("never records a receipt for a refused speaker", async () => {
    const f = fixture();
    f.lookup.mockResolvedValue(Response.json({ ...linked, admitted: false, reason: "removed", receiptId: "att_123" }));
    expect(await f.admission({}, f.context)).toEqual(refusal);
    expect(f.recordSpeakerReceipt).not.toHaveBeenCalled();
  });

  describe.each(["tailscale", "trusted-proxy"])("%s request-scoped operator", (authMethod) => {
    it.each([undefined, "handshake-device"])("admits the org turn and signs the acting owner with device %s", async (deviceId) => {
      const context = { channelId: "webchat", sessionKey: "agent:bot:main", messageId: "webchat-message" };
      const scope = {
        hasCurrentClientAuthority: vi.fn(() => true),
        client: {
          connect: { role: "operator", ...deviceId ? { device: { id: deviceId } } : {} },
          authPolicy: { authMethod, verifiedIdentity: "operator@example.invalid" },
          internal: { authenticatedControlUi: true, authenticatedOperator: true },
        },
      };
      const f = fixture("did:imajin:org", () => readGatewayOperator(() => scope));
      expect(await f.admission({ senderId: "untrusted-label" }, context)).toBeUndefined();
      await vi.waitFor(() => expect(f.records).toHaveLength(1));
      expect(f.records[0].payload).toMatchObject({
        principal: "did:imajin:org",
        speaker: { did: "did:imajin:org", basis: "gateway_operator", admitted: true },
      });
      expect(f.records[0].payload.speaker.deviceId).toBe(deviceId);
      expect(JSON.stringify(f.records)).not.toContain("operator@example.invalid");
      expect(JSON.stringify(f.records)).not.toContain("untrusted-label");
      scope.hasCurrentClientAuthority.mockReturnValue(false);
      expect(await f.admission({}, context)).toEqual(refusal);
      expect(f.records).toHaveLength(1);
      expect(f.lookup).not.toHaveBeenCalled();
    });
  });

  it("admits an active linked member solely on the kernel answer without a local member/grant list", async () => {
    const f = fixture();
    // before_dispatch supplies canonical session/sender, but no runId or agentId.
    expect(await f.admission({}, { ...f.context, agentId: undefined, runId: undefined })).toBeUndefined();
    expect(f.lookup).toHaveBeenCalledOnce();
    expect(f.post).not.toHaveBeenCalled(); // admission is not inference, usage or billing
    expect(f.auth.credential).toHaveBeenCalledWith("bot");
  });

  it.each(["not_member", "removed", "presence_refused", "agent_refused", "not_owner"])(
    "refuses linked %s even for an allowlisted/owner group sender before model or billing", async (reason) => {
      const f = fixture();
      f.lookup.mockResolvedValue(Response.json({ ...linked, admitted: false, reason }));
      const model = vi.fn();
      const bill = vi.fn();
      const decision = await f.admission({
        channel: "telegram",
        ...{ senderIsOwner: true, commandAuthorized: true, isGroup: true, conversationId: "approved-group" },
      }, f.context);
      if (!decision?.handled) { model(); bill(); }
      expect(decision).toEqual(refusal);
      expect(model).not.toHaveBeenCalled();
      expect(bill).not.toHaveBeenCalled();
      expect(f.post).not.toHaveBeenCalled();
    },
  );

  it.each(["unknown_sender", "malformed", "network", "401", "403", "503"])(
    "fails closed for %s without leaking diagnostics", async (failure) => {
      const f = fixture();
      if (failure === "network") f.lookup.mockRejectedValue(new Error("private diagnostic"));
      else if (failure === "unknown_sender") f.lookup.mockResolvedValue(Response.json({ did: null, admitted: false, reason: failure }));
      else if (failure === "malformed") f.lookup.mockResolvedValue(Response.json({ ...linked, admitted: "true" }));
      else f.lookup.mockResolvedValue(Response.json({ error: "private diagnostic" }, { status: Number(failure) }));
      expect(await f.admission({}, f.context)).toEqual(refusal);
      expect(f.lookup).toHaveBeenCalledOnce();
    },
  );

  it("checks each group sender and every new message, including removal and unlinking", async () => {
    const f = fixture();
    expect(await f.admission({}, f.context)).toBeUndefined();
    f.lookup.mockResolvedValueOnce(Response.json({ ...linked, admitted: false, reason: "not_member" }));
    expect(await f.admission({}, { ...f.context, senderId: "67890" })).toEqual(refusal);
    f.lookup.mockResolvedValueOnce(Response.json({ ...linked, admitted: false, reason: "removed" }));
    expect(await f.admission({}, f.context)).toEqual(refusal);
    f.lookup.mockResolvedValueOnce(Response.json({ did: null, admitted: false, reason: "unknown_sender" }));
    expect(await f.admission({}, f.context)).toEqual(refusal);
    expect(f.lookup.mock.calls.map(([, init]) => JSON.parse(init.body).channelUid))
      .toEqual(["12345", "67890", "12345", "12345"]);
  });

  it("never shares a pending admission between two group members", async () => {
    const f = fixture();
    let finishFirst!: (response: Response) => void;
    f.lookup.mockImplementationOnce(() => new Promise<Response>((resolve) => { finishFirst = resolve; }));
    const first = f.admission({}, f.context);
    await vi.waitFor(() => expect(f.lookup).toHaveBeenCalledOnce());
    f.lookup.mockResolvedValueOnce(Response.json({ ...linked, admitted: false, reason: "not_member" }));
    expect(await f.admission({}, { ...f.context, senderId: "67890" })).toEqual(refusal);
    finishFirst(Response.json(linked));
    expect(await first).toBeUndefined();
  });

  it.each(["", " ", "a\nb", "a".repeat(513), undefined])("refuses invalid/missing sender %#, never substituting the group id", async (senderId) => {
    const f = fixture();
    expect(await f.admission({}, { ...f.context, senderId })).toEqual(refusal);
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it("refuses ownerless/non-canonical channel sessions when an org agent is configured", async () => {
    const f = fixture();
    expect(await f.admission({}, {})).toEqual(refusal);
    expect(await f.admission({}, { sessionKey: "global", channelId: "telegram" })).toEqual(refusal);
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it.each(["", " ", "a".repeat(65), "email", undefined])("refuses invalid/missing/unsupported channel %#", async (channelId) => {
    const f = fixture();
    expect(await f.admission({}, { ...f.context, channelId })).toEqual(refusal);
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it("uses trusted context sender over event facts, with event-only support", async () => {
    const f = fixture();
    await f.admission({ senderId: "wrong" }, f.context);
    await f.admission({ channel: "telegram", senderId: "event-sender", sessionKey: f.context.sessionKey });
    expect(f.lookup.mock.calls.map(([, init]) => JSON.parse(init.body).channelUid)).toEqual(["12345", "event-sender"]);
  });

  it("refuses conflicting agent owners without borrowing either identity", async () => {
    const f = fixture();
    expect(await f.admission({}, { ...f.context, agentId: "other" })).toEqual(refusal);
    expect(await f.admission({}, { ...f.context, sessionKey: "agent:other:main" })).toEqual(refusal);
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it.each(["retire", "replace", "abort"] as const)("refuses an in-flight runtime %s", async (action) => {
    const f = fixture();
    f.lookup.mockImplementationOnce(async () => {
      if (action === "abort") f.abort.abort();
      else f[action]();
      return Response.json(linked);
    });
    expect(await f.admission({}, f.context)).toEqual(refusal);
  });

  it("refuses a configured org agent with no signer and an already-aborted runtime", async () => {
    const f = fixture();
    f.retire();
    expect(await f.admission({}, f.context)).toEqual(refusal);
    expect(f.lookup).not.toHaveBeenCalled();
    const stopped = fixture();
    stopped.abort.abort();
    expect(await stopped.admission({}, stopped.context)).toEqual(refusal);
    expect(stopped.lookup).not.toHaveBeenCalled();
  });

  it("leaves personal/self-acting agents unchanged, including missing owners in a personal-only runtime", async () => {
    const f = fixture();
    f.identity.config.actAs = undefined;
    expect(await f.admission({}, f.context)).toBeUndefined();
    f.identity.config.actAs = f.identity.config.did;
    expect(await f.admission({}, f.context)).toBeUndefined();
    expect(await f.admission({}, {})).toBeUndefined();
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it("refuses an unexpected resolver exception", async () => {
    const f = fixture();
    const handler = createChannelAdmissionHandler({
      getIdentity: () => f.identity, signal: f.abort.signal,
      resolveSpeaker: async () => { throw new Error("private diagnostic"); },
    });
    expect(await handler({}, f.context)).toEqual(refusal);
  });

  it.each(["credential", "response"])("bounds a hung %s before the host can fail open", async (stage) => {
    vi.useFakeTimers();
    const f = fixture();
    if (stage === "credential") f.auth.credential.mockImplementationOnce(() => new Promise(() => {}));
    else f.lookup.mockImplementationOnce(() => new Promise(() => {}));
    const pending = f.admission({}, f.context);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await pending).toEqual(refusal);
  });
});

describe("webchat owner admission and signed receipts", () => {
  const operator = { deviceId: "paired-device", assertCurrent: () => {} };
  const context = { channelId: "webchat", sessionKey: "agent:bot:main", messageId: "webchat-message" };
  const refusal = { handled: true, text: expect.stringContaining("could not admit") };

  it.each(["did:imajin:owner", "did:imajin:business"])("signs owner %s with operator basis, never a kernel speaker", async (actAs) => {
    const f = fixture(actAs, () => operator);
    expect(await f.admission({}, context)).toBeUndefined();
    await vi.waitFor(() => expect(f.records).toHaveLength(1));
    const [record] = f.records;
    expect(record.payload).toMatchObject({
      principal: actAs, refs: {}, messageId: "webchat-message",
      speaker: {
        account: { channel: "webchat" }, did: actAs, status: "admitted",
        admitted: true, reason: null, basis: "gateway_operator", deviceId: "paired-device",
      },
    });
    expect(record.payload.speaker.account).not.toHaveProperty("channelUid");
    expect(verify(null, Buffer.from(canonicalize({ type: record.type, payload: record.payload })),
      f.publicKey, Buffer.from(record.signature.sig, "hex"))).toBe(true);
    expect(f.lookup).not.toHaveBeenCalled();
    expect(f.auth.credential).not.toHaveBeenCalled();
  });

  it("refuses missing operator evidence even if a custom resolver would admit webchat", async () => {
    const f = fixture();
    const resolveSpeaker = vi.fn(async () => ({ account, status: "resolved" as const, ...linked }));
    const admission = createChannelAdmissionHandler({
      getIdentity: () => f.identity, resolveSpeaker, signal: f.abort.signal,
    });
    expect(await admission({}, context)).toEqual(refusal);
    expect(resolveSpeaker).not.toHaveBeenCalled();
    await f.handler({}, context);
    expect(f.records).toEqual([]);
  });

  it.each(["missing-agent", "conflicting-agent", "missing-identity", "aborted"])("does not let operator auth override %s", async (failure) => {
    const f = fixture("did:imajin:owner", () => operator);
    if (failure === "missing-identity") f.retire();
    if (failure === "aborted") f.abort.abort();
    const ctx = { ...context, sessionKey: failure === "missing-agent" ? "global" : context.sessionKey,
      ...failure === "conflicting-agent" ? { agentId: "other" } : {} };
    expect(await f.admission({}, ctx)).toEqual(refusal);
    expect(f.records).toEqual([]);
  });

  it("refuses an operator reader exception or revoked authority", async () => {
    const f = fixture("did:imajin:owner", () => { throw new Error("private"); });
    expect(await f.admission({}, context)).toEqual(refusal);
    const revoked = fixture("did:imajin:owner", () => ({ assertCurrent: () => { throw new Error("private"); } }));
    expect(await revoked.admission({}, context)).toEqual(refusal);
    expect(revoked.records).toEqual([]);
  });

  it.each(["retire", "replace", "abort", "revoke"])("does not post a receipt after %s during signing", async (action) => {
    const assertCurrent = vi.fn();
    const f = fixture("did:imajin:owner", () => ({ assertCurrent }));
    f.identity.signer.signChallenge = vi.fn(async () => {
      if (action === "revoke") assertCurrent.mockImplementation(() => { throw new Error("private"); });
      else if (action === "abort") f.abort.abort();
      else f[action as "retire" | "replace"]();
      return "ab".repeat(64);
    });
    await f.handler({}, context);
    expect(f.post).not.toHaveBeenCalled();
  });

  it("uses a host runId where exposed and does not invent missing correlation", async () => {
    const f = fixture("did:imajin:owner", () => operator);
    await f.handler({}, { ...context, runId: "host-run" });
    expect(f.records[0].payload.refs).toEqual({ runId: "host-run" });
    await f.handler({}, { ...context, messageId: undefined });
    expect(f.records).toHaveLength(1);
  });

  it("does not wait for a slow receipt before returning the authenticated admission decision", async () => {
    const f = fixture("did:imajin:owner", () => operator);
    f.identity.signer.signChallenge = vi.fn(() => new Promise<string>(() => {}));
    expect(await f.admission({}, context)).toBeUndefined();
    expect(f.post).not.toHaveBeenCalled();
  });

  it.each(["telegram", "whatsapp", "signal"])("preserves both kernel admission answers and receipts on %s", async (channel) => {
    const f = fixture("did:imajin:business", () => operator);
    const ctx = { ...f.context, channelId: channel };
    expect(await f.admission({}, ctx)).toBeUndefined();
    f.lookup.mockResolvedValueOnce(Response.json({ ...linked, admitted: false, reason: "not_member" }));
    expect(await f.admission({}, ctx)).toEqual(refusal);
    await f.handler({}, ctx);
    expect(f.records[0].payload.speaker).toEqual({
      account: { channel, channelUid: account.channelUid }, status: "resolved", ...linked,
    });
    expect(f.lookup).toHaveBeenCalledTimes(3);
  });
});

describe("channel speaker resolution", () => {
  it("uses the bot's inference credential, org acting identity, POST body and no human header", async () => {
    const f = fixture();
    expect(await f.resolve("bot", account)).toEqual({ account, status: "resolved", ...linked });
    expect(f.auth.credential).toHaveBeenCalledWith("bot");
    const [url, init] = f.lookup.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://kernel.invalid${CHANNEL_SPEAKER_PATH}`);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(JSON.parse(init.body as string)).toEqual(account);
    expect(init.headers).toEqual({
      "Content-Type": "application/json", "Cache-Control": "no-store",
      Authorization: "Bearer fixture-bot-credential", "x-acting-as": "did:imajin:org",
    });
  });

  it("copies and freezes per-turn results without caching links or admission", async () => {
    const f = fixture();
    const input = { ...account };
    const first = await f.resolve("bot", input);
    input.channelUid = "other";
    f.lookup.mockResolvedValueOnce(Response.json({ ...linked, admitted: false, reason: "removed" }));
    expect(await f.resolve("bot", account)).toMatchObject({ status: "resolved", reason: "removed", admitted: false });
    f.lookup.mockResolvedValueOnce(Response.json({ did: null, admitted: false, reason: "unknown_sender" }));
    expect(await f.resolve("bot", account)).toMatchObject({ status: "unresolved", did: null, reason: "unknown_sender" });
    expect(first.account).toEqual(account);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.account)).toBe(true);
    expect(f.lookup).toHaveBeenCalledTimes(3);
  });

  it.each(["not_member", "removed", "presence_refused", "agent_refused", "not_owner"])(
    "exposes kernel metadata %s without making a policy decision", async (reason) => {
      const f = fixture();
      f.lookup.mockResolvedValue(Response.json({ ...linked, admitted: false, reason }));
      expect(await f.resolve("bot", account)).toMatchObject({ ...linked, status: "resolved", admitted: false, reason });
    },
  );

  it.each([
    null, [], {}, { ...linked, did: "not-a-did" }, { ...linked, did: "did:imajin:" },
    { ...linked, did: `did:imajin:${"a".repeat(513)}` },
    { ...linked, admitted: "true" }, { ...linked, admitted: false }, { ...linked, reason: "not_member" },
    { did: null, admitted: true, reason: null }, { did: null, admitted: false, reason: "removed" },
    { ...linked, admitted: false, reason: "private detail" },
  ])("does not trust an invalid response %#", async (body) => {
    const f = fixture();
    f.lookup.mockResolvedValue(Response.json(body));
    expect(await f.resolve("bot", account)).toMatchObject({ status: "unresolved", reason: "invalid_response" });
  });

  it.each([401, 403, 404, 500])("HTTP %s does not retry or fall back to app/session auth", async (status) => {
    const f = fixture();
    f.lookup.mockResolvedValue(Response.json({ error: "private detail" }, { status }));
    const result = await f.resolve("bot", account);
    expect(result).toMatchObject({ status: "unresolved", reason: status < 404 ? "forbidden" : "unavailable" });
    expect(JSON.stringify(result)).not.toContain("private detail");
    expect(f.lookup).toHaveBeenCalledOnce();
  });

  it.each(["", " ", "a\nb", "a".repeat(513)])("rejects invalid channel account %# before auth", async (channelUid) => {
    const f = fixture();
    expect(await f.resolve("bot", { ...account, channelUid })).toMatchObject({ reason: "invalid_sender" });
    expect(f.auth.credential).not.toHaveBeenCalled();
  });

  it("rejects unsupported channels and missing/mismatched identities without borrowing a key", async () => {
    const f = fixture();
    expect(await f.resolve("bot", { ...account, channel: "email" })).toMatchObject({ reason: "unsupported_channel" });
    expect(await f.resolve("absent", account)).toMatchObject({ reason: "unavailable" });
    f.identity.config.actAs = undefined;
    expect(await f.resolve("bot", account)).toMatchObject({ reason: "forbidden" });
    f.identity.config.actAs = f.identity.config.did;
    expect(await f.resolve("bot", account)).toMatchObject({ reason: "forbidden" });
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it("bounds the resolve request deadline and hides timeout/JSON/auth diagnostics", async () => {
    const f = fixture();
    f.lookup.mockImplementationOnce(async (_url?: unknown, init?: any) => new Promise<Response>((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("private detail")));
    }));
    // AbortSignal.timeout uses real time; the request also obeys runtime cancellation.
    const pending = f.resolve("bot", account, f.abort.signal);
    await vi.waitFor(() => expect(f.lookup).toHaveBeenCalled());
    f.abort.abort();
    expect(await pending).toMatchObject({ reason: "unavailable" });
    f.lookup.mockResolvedValueOnce(new Response("invalid json"));
    expect(await f.resolve("bot", account)).toMatchObject({ reason: "unavailable" });
    f.auth.credential.mockRejectedValueOnce(new Error("private detail"));
    expect(await f.resolve("bot", account)).toMatchObject({ reason: "unavailable" });
  });

  it("records a timeout when the route exceeds its five-second deadline", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    try {
      const f = fixture();
      f.lookup.mockImplementationOnce(async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("private timeout detail")));
      }));
      const pending = f.resolve("bot", account);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toMatchObject({ status: "unresolved", reason: "unavailable" });
      expect(timeout).toHaveBeenCalledWith(5_000);
    } finally {
      timeout.mockRestore();
    }
  });
});

describe("signed ingress speaker records", () => {
  it("records the resolved speaker at ingress under the bot signature and org principal", async () => {
    const f = fixture();
    expect(await f.handler({}, f.context)).toBeUndefined(); // no claim, refusal or provider override
    const [record] = f.records;
    expect(record).toMatchObject({
      type: "loop.progress", publisherDid: f.identity.config.did,
      payload: {
        principal: f.identity.config.actAs, refs: { runId: "turn-one" },
        speaker: { status: "resolved", did: linked.did, account },
      },
    });
    expect(verify(null, Buffer.from(canonicalize({ type: record.type, payload: record.payload })),
      f.publicKey, Buffer.from(record.signature.sig, "hex"))).toBe(true);
    record.payload.speaker.did = "did:imajin:impostor";
    expect(verify(null, Buffer.from(canonicalize({ type: record.type, payload: record.payload })),
      f.publicKey, Buffer.from(record.signature.sig, "hex"))).toBe(false);
    expect(JSON.stringify(record)).not.toContain(f.context.sessionKey);
    expect(f.post.mock.calls[0][1].headers).toEqual({ "Content-Type": "application/json" });
  });

  it.each(["unknown_sender", "network", "missing_sender"])("records unresolved %s instead of deciding admission", async (failure) => {
    const f = fixture();
    if (failure === "network") f.lookup.mockRejectedValue(new Error("private detail"));
    else f.lookup.mockResolvedValue(Response.json({ did: null, admitted: false, reason: "unknown_sender" }));
    const ctx = { ...f.context, senderId: failure === "missing_sender" ? undefined : account.channelUid };
    expect(await f.handler({}, ctx)).toBeUndefined();
    expect(f.records[0].payload.speaker).toMatchObject({ status: "unresolved", did: null });
    expect(JSON.stringify(f.records)).not.toContain("private detail");
  });

  it("never swaps two concurrent speakers in the same session when lookups complete in reverse order", async () => {
    const f = fixture();
    let finishFirst!: (response: Response) => void;
    f.lookup.mockImplementationOnce(() => new Promise<Response>((resolve) => { finishFirst = resolve; }));
    f.lookup.mockResolvedValueOnce(Response.json({ ...linked, did: "did:imajin:second" }));
    const first = f.handler({}, f.context);
    await vi.waitFor(() => expect(f.lookup).toHaveBeenCalledOnce());
    await f.handler({}, { ...f.context, senderId: "67890", runId: "turn-two" });
    finishFirst(Response.json(linked));
    await first;
    expect(f.records.map((r) => [r.payload.refs.runId, r.payload.speaker.did, r.payload.speaker.account.channelUid]))
      .toEqual([["turn-two", "did:imajin:second", "67890"], ["turn-one", linked.did, account.channelUid]]);
  });

  it("uses context sender in groups, never the group id or event body, and supports event-only facts", async () => {
    const f = fixture();
    await f.handler({ senderId: "wrong-event-sender" }, f.context);
    await f.handler({ channel: "telegram", senderId: "event-sender", runId: "event-turn",
      sessionKey: f.context.sessionKey });
    expect(f.records.map((r) => r.payload.speaker.account.channelUid)).toEqual(["12345", "event-sender"]);
  });

  it("ignores missing/conflicting owners, missing turn ids, autonomous hooks and personal agents", async () => {
    const f = fixture();
    await f.handler({}, {});
    await f.handler({}, { ...f.context, agentId: "other" });
    await f.handler({}, { ...f.context, runId: undefined });
    await f.handler({}, { agentId: "bot", runId: "cron" });
    f.identity.config.actAs = undefined;
    await f.handler({}, f.context);
    expect(f.lookup).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it.each(["retire", "replace", "abort"] as const)("does not publish after runtime %s", async (action) => {
    const f = fixture();
    f.lookup.mockImplementationOnce(async () => {
      if (action === "abort") f.abort.abort();
      else f[action]();
      return Response.json(linked);
    });
    await f.handler({}, f.context);
    expect(f.post).not.toHaveBeenCalled();
  });

  it("logs only safe failures and never refuses or retries a rejected ingress record", async () => {
    const f = fixture();
    f.post.mockResolvedValueOnce(Response.json({ error: "private detail" }, { status: 403 }));
    await expect(f.handler({}, f.context)).resolves.toBeUndefined();
    expect(f.post).toHaveBeenCalledOnce();
    expect(f.warn).toHaveBeenCalledWith("[imajin-speaker] signed ingress record rejected");
    f.post.mockRejectedValueOnce(new Error("private detail"));
    await f.handler({}, { ...f.context, runId: "next" });
    expect(JSON.stringify(f.warn.mock.calls)).not.toContain("private detail");
  });
});
