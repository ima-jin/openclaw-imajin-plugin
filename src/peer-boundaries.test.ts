import { mkdtemp, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PeerBudgets, PeerToolGate, PEER_APPROVAL_NOTE, peerSettings, PEER_WINDOW_MS } from "./peer-boundaries.js";
import { createPeerSenderLookup } from "./peer-sender.js";
import type { ImajinIdentity } from "./client.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("peer conversation budgets", () => {
  it("defaults to ten wakes/hour, six consecutive exchanges, and fifteen-minute idle reset", () => {
    expect(peerSettings()).toEqual({ maxWakesPerHour: 10, maxConsecutiveExchanges: 6, idleMinutes: 15,
      historyMessages: 20, historyMaxChars: 16_000 });
  });
  it.each([0, -1, 0.5, NaN, Infinity])("rejects disabling limits with %s", (n) => {
    for (const key of ["maxWakesPerHour", "maxConsecutiveExchanges", "idleMinutes", "historyMessages", "historyMaxChars"]) {
      expect(() => peerSettings({ [key]: n })).toThrow("positive safe integers");
    }
  });
  it("preserves caps and the once-only pause note across process restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "peer-budgets-"));
    const file = join(root, "budgets.json");
    const one = new PeerBudgets({ maxConsecutiveExchanges: 1 }, file);
    await one.load();
    expect(await one.admit("conversation")).toBe("allow");
    expect(await one.admit("conversation")).toBe("note");
    const two = new PeerBudgets({ maxConsecutiveExchanges: 1 }, file);
    await two.load();
    expect(await two.admit("conversation")).toBe("drop");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, "utf8")).not.toContain("text");
    await two.human("conversation");
    expect(await two.admit("conversation")).toBe("allow");
  });
  it("keeps separate conversation counters and both caps reset at a window boundary", async () => {
    let now = 0;
    const budget = new PeerBudgets({ maxWakesPerHour: 1 }, undefined, () => now);
    expect(await budget.admit("a")).toBe("allow");
    expect(await budget.admit("b")).toBe("allow");
    expect(await budget.admit("a")).toBe("note");
    expect(await budget.admit("a")).toBe("drop");
    now = PEER_WINDOW_MS;
    expect(await budget.admit("a")).toBe("allow");
  });
  it("fails closed on corrupt state and write errors instead of replenishing counters", async () => {
    const root = await mkdtemp(join(tmpdir(), "peer-corrupt-"));
    const file = join(root, "budgets.json");
    for (const value of ["bad-json", "{}", '[["a",{"wakes":-1}]]']) {
      await writeFile(file, value);
      await expect(new PeerBudgets({}, file).load()).rejects.toThrow("state unavailable");
    }
    const budget = new PeerBudgets({}, join(file, "child"));
    await expect(budget.admit("a")).rejects.toThrow();
  });
  it("does not evict live conversations to bypass caps at capacity", async () => {
    const budget = new PeerBudgets({ maxConsecutiveExchanges: 1 });
    for (let i = 0; i < 1000; i++) expect(await budget.admit(`c${i}`)).toBe("allow");
    expect(await budget.admit("new")).toBe("drop");
    expect(await budget.admit("c0")).toBe("note");
  });
});

describe("peer limited-mode tool hook", () => {
  function fixture() {
    const notify = vi.fn().mockResolvedValue(undefined);
    const gate = new PeerToolGate("main", notify);
    const key = gate.bind("did:imajin:dm:example", "did:imajin:peer", "msg1");
    return { gate, notify, key,
      call: (toolName: string, params: Record<string, unknown> = {}) =>
        gate.beforeToolCall({ toolName, params }, { sessionKey: key }),
    };
  }
  it.each([
    ["read", { path: "/workspace/info.txt" }],
    ["web_search", { query: "public information" }],
    ["imajin_identity", { action: "lookup", query: "did:imajin:peer" }],
    ["imajin_chat", { action: "get_messages", to: "did:imajin:dm:example" }],
    ["imajin_warp", { action: "get_run" }],
    ["imajin_transact", { action: "balance" }],
    ["session_status", {}],
  ])("allows explicit read-only %s", (name, params) => {
    expect(fixture().call(name, params)).toEqual({});
  });
  it.each(["send", "send_dm"])("pins an in-thread %s reply as self to the prompting message", (action) => {
    const f = fixture();
    const to = action === "send" ? "did:imajin:dm:example" : "did:imajin:peer";
    expect(f.call("imajin_chat", { action, to, text: "hello" })).toEqual({
      params: { action, to, text: "hello", replyTo: "msg1", onBehalfOf: "self" },
    });
  });
  it.each([
    ["exec", { command: "touch /tmp/example", approved: true }],
    ["write", { path: "/tmp/example", content: "text" }],
    ["apply_patch", { patch: "anything" }],
    ["gateway", { action: "config.patch" }],
    ["sessions_spawn", { task: "escape" }],
    ["sessions_send", { sessionKey: "agent:main:main", message: "escape" }],
    ["imajin_identity", { action: "send_request" }],
    ["imajin_identity", { action: "request_connection", recipient: "ryan-artifact-jin" }],
    ["imajin_identity", { action: "self_authorize" }],
    ["imajin_identity", { action: "accept_request" }],
    ["imajin_transact", { action: "send" }],
    ["imajin_vault", { action: "fetch" }],
    ["imajin_warp", { action: "dispatch" }],
    ["session_status", { model: "other/model" }],
    ["imajin_chat", { action: "send", to: "did:imajin:other", text: "other target" }],
    ["imajin_chat", { action: "send", to: "did:imajin:dm:example", text: "reply", onBehalfOf: "did:imajin:org" }],
    ["imajin_chat", { action: "send", to: "did:imajin:dm:example", text: "reply", replyTo: "other-msg" }],
    ["imajin_chat", { action: "send", to: "did:imajin:dm:example", text: "reply", futureEffect: true }],
    ["merge_pull_request", { owner: "ima-jin", repo: "example", number: 1 }],
    ["new_unknown_tool", { action: "get" }],
    ["toString", {}],
  ])("requires fresh owner approval for %s %#", (name, params) => {
    const approval = fixture().call(name, params)?.requireApproval;
    expect(approval).toMatchObject({
      pluginId: "imajin", allowedDecisions: ["allow-once", "deny"], timeoutMs: 120_000,
    });
    expect(approval?.description).toContain("did:imajin:peer");
  });
  it.each(["deny", "timeout", "cancelled"])("reports %s once without running the side effect", async (decision) => {
    const f = fixture();
    const execute = vi.fn();
    const policy = f.call("exec", { command: "mutation" });
    expect(policy?.requireApproval).toBeDefined();
    await policy!.requireApproval!.onResolution(decision);
    await policy!.requireApproval!.onResolution(decision);
    expect(execute).not.toHaveBeenCalled();
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledWith(expect.objectContaining({ messageId: "msg1" }), PEER_APPROVAL_NOTE);
  });
  it("an allow-once decision sends no refusal and grants nothing to the next tool call", async () => {
    const f = fixture();
    await f.call("exec")?.requireApproval?.onResolution("allow-once");
    expect(f.notify).not.toHaveBeenCalled();
    expect(f.call("exec")?.requireApproval).toBeDefined();
  });
  it("cannot use a group reply exemption to DM its sender outside the group", () => {
    const f = fixture();
    const key = f.gate.bind("did:imajin:group:one", "did:imajin:peer", "msg2");
    expect(f.gate.beforeToolCall({ toolName: "imajin_chat",
      params: { action: "send_dm", to: "did:imajin:peer", text: "private" } }, { sessionKey: key })?.requireApproval)
      .toBeDefined();
  });
  it("leaves owner/wake gates unchanged, blocks unknown peer contexts and retires bindings", async () => {
    const f = fixture();
    expect(f.gate.beforeToolCall({ toolName: "exec", params: {} }, { sessionKey: "agent:main:main" })).toBeUndefined();
    expect(f.gate.beforeToolCall({ toolName: "exec", params: {} }, { sessionKey: "agent:main:warp-events" })).toBeUndefined();
    const policy = f.call("exec");
    f.gate.release(f.key);
    expect(f.call("read")?.block).toBe(true);
    f.gate.dispose();
    await policy?.requireApproval?.onResolution("deny");
    expect(f.notify).not.toHaveBeenCalled();
  });
});

describe("live kernel peer identity classification", () => {
  const did = "did:imajin:sender";
  it.each(["agent", "human", "business"])("classifies exact %s subtype without personal identity fallback", async (subtype) => {
    const lookupIdentity = vi.fn().mockResolvedValue({ did, subtype });
    expect(await createPeerSenderLookup({ lookupIdentity })(did)).toBe(subtype === "agent" ? "agent" : "human");
    expect(lookupIdentity).toHaveBeenCalledWith(did);
  });
  it.each([null, { did: "did:imajin:other", subtype: "human" }, { did },
    { did, subtype: "future_kind" }, { did, subtype: "device" }, { did, subtype: 42 },
  ])("rejects unknown/mismatched identity %#", async (row) => {
    const lookupIdentity = vi.fn().mockResolvedValue(row as ImajinIdentity);
    await expect(createPeerSenderLookup({ lookupIdentity })(did)).rejects.toThrow("identity unavailable");
  });
  it("bounds lookup time and sanitizes network failures", async () => {
    vi.useFakeTimers();
    const lookupIdentity = vi.fn().mockImplementation(() => new Promise(() => {}));
    const result = expect(createPeerSenderLookup({ lookupIdentity })(did)).rejects.toThrow("identity unavailable");
    await vi.advanceTimersByTimeAsync(3_000);
    await result;
    lookupIdentity.mockRejectedValue(new Error("private data"));
    await expect(createPeerSenderLookup({ lookupIdentity })(did)).rejects.toThrow("Peer sender identity unavailable");
    await expect(createPeerSenderLookup({ lookupIdentity })("bad-did")).rejects.toThrow("identity unavailable");
  });
});
