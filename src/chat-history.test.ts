import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatReadError, ImajinChat } from "./chat.js";
import { ImajinClient } from "./client.js";
import { hydratePeerHistory, PEER_HISTORY_UNAVAILABLE } from "./peer-history.js";

const AGENT = "did:imajin:staff";
const ORG = "did:imajin:org";
const CONVERSATION = "did:imajin:dm:history";
const current = { id: "current", conversationDid: CONVERSATION, fromDid: AGENT,
  contentType: "text", content: "now", createdAt: "2026-12-30T12:00:00Z" };
const identity = { agentDid: AGENT, actingDid: ORG, senderType: vi.fn().mockResolvedValue("agent") };

function setup() {
  const client = new ImajinClient({ nodeUrl: "https://kernel.invalid", did: AGENT, actAs: ORG });
  const authenticate = vi.spyOn(client, "authenticate").mockResolvedValue();
  const transport = vi.fn().mockResolvedValue(new Response(JSON.stringify({ messages: [], hasMore: false })));
  vi.stubGlobal("fetch", transport);
  return { chat: new ImajinChat(client, AGENT), authenticate, transport };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("kernel chat history transport", () => {
  it("reads the exact conversation/cursor as self on a staff box without the configured org header", async () => {
    const f = setup();
    await f.chat.getMessages(CONVERSATION, { before: "msg_123", limit: 7, onBehalfOf: "self" });
    expect(f.transport).toHaveBeenCalledOnce();
    const [url, opts] = f.transport.mock.calls[0];
    expect(url).toBe(`https://kernel.invalid/chat/api/d/${encodeURIComponent(CONVERSATION)}/messages?limit=7&before=msg_123`);
    expect(opts.headers).toEqual({ Accept: "application/json", "X-Agent-DID": AGENT });
    expect(opts.redirect).toBe("error");
  });

  it.each([401, 403, 404, 500])("keeps HTTP %s refusals value-free through real chat hydration without authority fallback", async (status) => {
    const f = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    f.transport.mockResolvedValue(new Response("private response body", { status }));
    expect(await hydratePeerHistory(f.chat, current, identity)).toBe(PEER_HISTORY_UNAVAILABLE);
    expect(warn.mock.calls).toEqual([[`[imajin-chat] peer history unavailable: kind=http status=${status}`]]);
    expect(f.transport).toHaveBeenCalledOnce();
    expect(f.transport.mock.calls[0][1].headers).not.toHaveProperty("X-Acting-As");
  });

  it.each([
    "private invalid JSON", "null", "[]", "{}", '{"messages":null,"hasMore":false}',
    '{"messages":{},"hasMore":false}', '{"messages":[]}', '{"messages":[],"hasMore":"false"}',
  ])("rejects malformed pages rather than fabricating empty history: %s", async (body) => {
    const f = setup();
    f.transport.mockResolvedValue(new Response(body));
    await expect(f.chat.getMessages(CONVERSATION)).rejects.toMatchObject({
      kind: "invalid-response", status: 200, message: "Chat read failed: invalid-response",
    });
    expect(f.transport).toHaveBeenCalledOnce();
  });

  it("logs authentication failure without its message or making a data request", async () => {
    const f = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    f.authenticate.mockRejectedValue(new Error("private authentication body"));
    expect(await hydratePeerHistory(f.chat, current, identity)).toBe(PEER_HISTORY_UNAVAILABLE);
    expect(f.transport).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([["[imajin-chat] peer history unavailable: kind=authentication status=none"]]);
  });

  it("does not retain transport diagnostics as a message or cause", async () => {
    const f = setup();
    f.transport.mockRejectedValue(new Error("private transport detail"));
    const error = await f.chat.getMessages(CONVERSATION).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ChatReadError);
    expect(error).toMatchObject({ kind: "transport", message: "Chat read failed: transport" });
    expect(error).not.toHaveProperty("cause");
    expect(f.transport).toHaveBeenCalledOnce();
  });

  it("hydrates a kernel-shaped page on a staff box without redundant sender lookup", async () => {
    const f = setup();
    const messages = Array.from({ length: 20 }, (_, i) => ({
      ...current, id: `old-${i}`, fromDid: "did:imajin:peer", senderSubtype: "agent",
      content: { type: "text", text: `prior ${i}` }, createdAt: `2026-12-29T12:00:${String(i).padStart(2, "0")}Z`,
    }));
    f.transport.mockResolvedValue(new Response(JSON.stringify({ messages, hasMore: true })));
    const senderType = vi.fn().mockRejectedValue(new Error("must use persisted subtype"));
    const text = await hydratePeerHistory(f.chat, current, { ...identity, senderType });
    expect(text).not.toContain(PEER_HISTORY_UNAVAILABLE);
    expect(text.match(/"senderKind":"agent"/g)).toHaveLength(20);
    expect(text.indexOf('"text":"prior 0"')).toBeLessThan(text.indexOf('"text":"prior 19"'));
    expect(text.length).toBeLessThanOrEqual(16_000);
    expect(senderType).not.toHaveBeenCalled();
  });
});
