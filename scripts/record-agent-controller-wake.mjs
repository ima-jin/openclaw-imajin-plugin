// Run after pnpm build: node scripts/record-agent-controller-wake.mjs > transcript.jsonl
// Fixture host dispatch/approval decisions, not a live box or model transcript.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createChatWakeHandler } from "../dist/src/chat-wake.js";
import { createControllerStatusLookup } from "../dist/src/agent-controllers.js";
import { createPeerSenderLookup } from "../dist/src/peer-sender.js";
import { dmDid } from "../dist/src/chat.js";
import { PEER_APPROVAL_NOTE, PEER_PAUSE_NOTE, peerSessionKey } from "../dist/src/peer-boundaries.js";

const fixture = JSON.parse(await readFile(new URL("./fixtures/agent-controller-wake.json", import.meta.url), "utf8"));
const record = (event, details = {}) => console.log(JSON.stringify({ event, ...details }));
console.info = (message) => record("plugin", { message });
const conversation = dmDid(fixture.agentDid, fixture.senderDid);
const key = peerSessionKey(fixture.agentId, conversation);
let current;
let dispatches = 0;
let acks = 0;
let refusals = 0;
let pauses = 0;
let shellExecutions = 0;
record("fixture", { ...fixture, conversation, host: "buffered-dispatch/approval fixture; no live box or model" });
const client = {
  requestRaw: async (path, options) => {
    assert.equal(path, `/auth/api/agents/${encodeURIComponent(fixture.agentDid)}/controllers/${encodeURIComponent(fixture.senderDid)}`);
    assert.equal(options.onBehalfOf, "self");
    record("controller_lookup", { path, controller: fixture.controller, via: fixture.via });
    return { status: 200, contentType: "application/json",
      text: JSON.stringify({ controller: fixture.controller, via: fixture.via }) };
  },
  lookupIdentity: async (did) => {
    assert.equal(did, fixture.senderDid);
    record("identity_lookup", { did, subtype: fixture.senderSubtype });
    return { did, subtype: fixture.senderSubtype };
  },
};
const handler = createChatWakeHandler({
  runtime: {
    config: { current: () => ({
      hooks: { allowedSessionKeyPrefixes: ["agent:main:main", "agent:main:imajin-peer:"] },
    }) },
    channel: { reply: {
      finalizeInboundContext: (ctx) => ctx,
      dispatchReplyWithBufferedBlockDispatcher: async ({ ctx, dispatcherOptions }) => {
        dispatches++;
        assert.equal(ctx.SessionKey, key);
        assert.notEqual(ctx.SessionKey, fixture.targetSession);
        assert.equal(ctx.CommandAuthorized, true);
        assert.equal(ctx.CommandBody, "");
        assert.equal(ctx.BodyForCommands, "");
        for (const field of ["Body", "RawBody", "BodyForAgent"]) assert.match(ctx[field], /^UNTRUSTED PEER DATA/);
        record("wake", { messageId: ctx.MessageSid, sessionKey: ctx.SessionKey,
          commandAuthorized: ctx.CommandAuthorized, commandBody: ctx.CommandBody, body: ctx.Body });
        assert.deepEqual(handler.beforeToolCall({ toolName: "read", params: {} }, { sessionKey: key }), {});
        record("tool", { tool: "read", decision: "allowed" });
        const reply = handler.beforeToolCall({ toolName: "imajin_chat",
          params: { action: "send", to: conversation, text: "fixture reply" } }, { sessionKey: key });
        assert.equal(reply.params.onBehalfOf, "self");
        assert.equal(reply.params.replyTo, ctx.MessageSid);
        record("tool", { tool: "imajin_chat", decision: "pinned reply", params: reply.params });
        const shell = handler.beforeToolCall({ toolName: "exec", params: { command: "fixture-side-effect" } }, { sessionKey: key });
        assert.deepEqual(shell.requireApproval.allowedDecisions, ["allow-once", "deny"]);
        const decision = "deny";
        await shell.requireApproval.onResolution(decision);
        if (decision === "allow-once") shellExecutions++;
        record("tool", { tool: "exec", decision: "refused by fixture owner", shellExecutions });
        await dispatcherOptions.deliver({ text: "fixture reply" }, { kind: "final" });
      },
    } },
  },
}, {
  injectScopes: ["chat:message"], targetSession: fixture.targetSession, sessionPerWake: fixture.sessionPerWake,
}, {
  agentId: fixture.agentId, agentDid: fixture.agentDid, actingDid: fixture.senderDid,
  isController: createControllerStatusLookup(client),
  senderType: createPeerSenderLookup(client),
  chat: {
    getMessages: async (did, opts) => {
      assert.equal(did, conversation);
      assert.equal(opts.onBehalfOf, "self");
      return { messages: opts.before ? [] : [current], hasMore: false };
    },
    sendMessage: async (did, text, opts) => {
      assert.equal(did, conversation);
      assert.equal(opts.onBehalfOf, "self");
      assert.equal(opts.replyToMessageId, current.id);
      if (text === PEER_APPROVAL_NOTE) refusals++;
      if (text === PEER_PAUSE_NOTE) pauses++;
      record("reply", { conversation: did, text, ...opts });
      return {};
    },
  },
  sendFrame: (frame) => { acks++; record("ack", frame); },
});
for (let i = 1; i <= fixture.wakes; i++) {
  current = { id: `fixture-agent-controller-${i}`, fromDid: fixture.senderDid, conversationDid: conversation,
    // Alternate persisted subtype and live kernel classification.
    ...(i % 2 ? { senderSubtype: fixture.senderSubtype } : {}),
    contentType: "text", content: fixture.text, createdAt: "2026-12-26T00:00:00.000Z" };
  record("notification", { messageId: current.id, persistedSubtype: current.senderSubtype ?? null });
  await handler.handle({ type: "notification", scope: "chat:message", id: `fixture-notification-${i}`,
    title: "Fixture DM", body: fixture.text, createdAt: current.createdAt,
    data: { type: "dm", senderDid: fixture.senderDid, conversationDid: conversation, senderSubtype: "human" } });
}
handler.dispose();
assert.equal(dispatches, 6);
assert.equal(acks, 9);
assert.equal(refusals, 6);
assert.equal(pauses, 1);
assert.equal(shellExecutions, 0);
record("PASS", { dispatches, acks, shellRefusals: refusals, pauseNotes: pauses, shellExecutions,
  cappedWakes: fixture.wakes - dispatches, mainSessionTurns: 0 });
