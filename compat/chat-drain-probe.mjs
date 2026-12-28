import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createChatWakeHandler } from "../dist/src/chat-wake.js";
import { dmDid } from "../dist/src/chat.js";

// Read-only published core. Hashes/export aliases are pinned with its version,
// like provider-auth-probe.mjs; no copied admission check or core modification.
const core = resolve(process.env.IMAJIN_OPENCLAW_ROOT ?? "");
assert.equal(JSON.parse(await readFile(join(core, "package.json"), "utf8")).version, "2026.12.13");
const {
  t: GatewayDrainingError, j: tryBeginGatewayIndependentRootWorkAdmission,
  f: isGatewaySubordinateWorkAdmissionClosed, p: isGatewayWorkAdmissionClosed,
  h: markGatewayRestartDraining, _: resetGatewayWorkAdmission,
} = await import(pathToFileURL(join(core, "dist/gateway-work-admission-DJc9YPeN.mjs")).href);
const { n: enqueueCommandInLane } = await import(
  pathToFileURL(join(core, "dist/command-queue-BiM2So9_.mjs")).href
);

const did = "did:imajin:artifact";
const sender = "did:imajin:peer";
const conversationDid = dmDid(did, sender);
const createdAt = "2026-12-28T21:04:17Z";
const message = { id: "msg-restart", conversationDid, fromDid: sender, senderSubtype: "agent",
  contentType: "text", content: "hello", createdAt };
const frame = { type: "notification", scope: "chat:message", id: "ntf-restart",
  title: "Message", body: "hello", createdAt,
  data: { type: "dm", senderDid: sender, conversationDid } };
let attempts = 0;
let replies = 0;
const acks = [];
const failures = [];
const api = { runtime: {
  config: { current: () => ({ hooks: { allowedSessionKeyPrefixes: ["agent:artifact:imajin-peer:"] } }) },
  channel: { reply: { finalizeInboundContext: (ctx) => ctx, dispatchReplyWithBufferedBlockDispatcher: async (params) => {
    attempts++;
    assert.equal(isGatewaySubordinateWorkAdmissionClosed(), false, "plugin must not inherit the retired socket root");
    // The first call encounters a real global drain, not just a fake Error.
    markGatewayRestartDraining("chat-drain-regression");
    api.runtime.channel.reply = { finalizeInboundContext: (ctx) => ctx,
      dispatchReplyWithBufferedBlockDispatcher: async (freshParams) => {
        attempts++;
        return enqueueCommandInLane("imajin-chat-regression", async () =>
          freshParams.dispatcherOptions.deliver({ text: "answered after restart" }, { kind: "final" }));
      } };
    try {
      await enqueueCommandInLane("imajin-chat-regression", async () => assert.fail("draining core admitted a turn"));
    } catch (error) {
      assert.ok(error instanceof GatewayDrainingError);
      throw error;
    } finally {
      resetGatewayWorkAdmission();
    }
  } } },
} };

const startup = tryBeginGatewayIndependentRootWorkAdmission("imajin-service-start");
assert.ok(startup);
let handler;
let socket;
await startup.run(async () => {
  handler = createChatWakeHandler(api, { injectScopes: ["chat:message"], peer: { maxConsecutiveExchanges: 1 } }, {
    agentId: "artifact", agentDid: did,
    isController: async () => false, senderType: async () => "agent",
    chat: { getMessages: async () => ({ messages: [message], hasMore: false }),
      sendMessage: async (_conversation, text) => { assert.equal(text, "answered after restart"); replies++; } },
    sendFrame: (ack) => acks.push(ack), reportFailure: async (failure) => { failures.push(failure); },
  });
  socket = new AsyncResource("kernel-socket-regression");
});
startup.release();
resetGatewayWorkAdmission(); // Gateway is accepting again; socket still carries the old root.
assert.equal(isGatewayWorkAdmissionClosed(), false);
assert.equal(socket.runInAsyncScope(isGatewaySubordinateWorkAdmissionClosed), true);
assert.match(String(new GatewayDrainingError()), /Gateway is temporarily unavailable/);
try {
  await socket.runInAsyncScope(() => handler.handle(frame));
  assert.equal(attempts, 2, "one refused core admission, one fresh successful dispatch");
  assert.equal(replies, 1);
  assert.deepEqual(acks, [{ type: "notification_ack", id: frame.id }]);
  assert.deepEqual(failures, []);
  await socket.runInAsyncScope(() => handler.handle({ ...frame, id: "ntf-replayed" }));
  assert.equal(attempts, 2, "persisted-message dedupe must prevent another turn");
  assert.equal(replies, 1);
  console.log("2026.12.13: false drain reproduced on accepting core; plugin detached it; real drain retried with fresh facade, one reply and one ack");
} finally {
  handler.dispose();
  socket.emitDestroy();
}
