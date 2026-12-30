import { createPublicKey, verify } from "node:crypto";
import * as ed from "@noble/ed25519";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publicKeyDid, signerFromValue } from "./agent-identities.js";
import { canonicalize } from "./approval-bridge.js";
import { ImajinClient } from "./client.js";
import { dmDid, ImajinChat } from "./chat.js";
import { createChatWakeHandler } from "./chat-wake.js";
import { createChatTool } from "./tools.js";
import type { NotificationFrame } from "./ws-service.js";

const OWNER = "did:imajin:owner";
const TEXT = 'Agent reply: "hello" 👋\nsecond line';
const CREATED = "2026-12-30T16:00:00.000Z";

async function fixture(seed = 1, actAs: string | undefined = OWNER) {
  // Test-only key material goes through the production sealed-value validator.
  const privateKey = Buffer.alloc(32, seed).toString("hex");
  const publicKey = Buffer.from(await ed.getPublicKeyAsync(Buffer.from(privateKey, "hex"))).toString("hex");
  const otherPublicKey = Buffer.from(await ed.getPublicKeyAsync(Buffer.alloc(32, 9))).toString("hex");
  const did = publicKeyDid(publicKey);
  const signer = await signerFromValue({ did, publicKey, privateKey }, did);
  const sign = vi.spyOn(signer, "signChallenge");
  const conversationDid = dmDid(did, OWNER);
  const incoming = { id: "incoming-message", conversationDid, fromDid: OWNER, senderSubtype: "human",
    content: { type: "text", text: "hello" }, contentType: "text", createdAt: CREATED };
  const wire: Array<{ path: string; headers: Headers; body?: string }> = [];
  let identity: unknown = { did, subtype: "agent", publicKey };
  let identityStatus = 200;
  let sendStatus = 201;
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : undefined;
    wire.push({ path, headers, body });
    if (path.endsWith("/challenge")) return Response.json({
      challengeId: "challenge", challenge: "login-challenge", expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    if (path.endsWith("/verify")) return Response.json({}, { headers: { "set-cookie": "session=fixture; HttpOnly" } });
    if (path.startsWith("/registry/")) return Response.json(identity, { status: identityStatus });
    if (init?.method === "POST") return Response.json({
      message: { ...JSON.parse(body!), id: "reply-message", conversationDid, fromDid: did },
    }, { status: sendStatus });
    return Response.json({ messages: [incoming], hasMore: false });
  });
  vi.stubGlobal("fetch", fetcher);
  const client = new ImajinClient({ nodeUrl: "https://kernel.invalid", did, actAs, signer });
  const chat = new ImajinChat(client, did);
  const posts = () => wire.filter(row => row.path.startsWith("/chat/") && row.body);
  const wake = () => {
    const sendFrame = vi.fn();
    const dispatch = vi.fn(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: TEXT }, { kind: "final" });
    });
    const handler = createChatWakeHandler({
      runtime: { channel: { reply: {
        finalizeInboundContext: ctx => ctx, dispatchReplyWithBufferedBlockDispatcher: dispatch,
      } } },
    }, { injectScopes: ["chat:message"] }, {
      agentId: "selected", agentDid: did, actingDid: actAs,
      isController: async () => true, senderType: async () => "human", chat, sendFrame,
    });
    const frame: NotificationFrame = {
      type: "notification", scope: "chat:message", id: "wake", title: "DM",
      body: "hello", createdAt: CREATED,
      data: { type: "dm", senderDid: OWNER, conversationDid },
    };
    return { handler, frame, dispatch, sendFrame };
  };
  return { did, publicKey, otherPublicKey, signer, sign, client, chat, conversationDid, posts, wire, wake,
    identity: (value: unknown, status = 200) => { identity = value; identityStatus = status; },
    sendStatus: (status: number) => { sendStatus = status; } };
}

function verifies(signature: string, fields: unknown, publicKey: string): boolean {
  // Independent Ed25519 implementation, not a mocked signer or signature check.
  const key = createPublicKey({ key: Buffer.from(`302a300506032b6570032100${publicKey}`, "hex"),
    format: "der", type: "spki" });
  return verify(null, Buffer.from(canonicalize(fields)), key, Buffer.from(signature, "hex"));
}

function expectSignedPost(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.posts()).toHaveLength(1);
  const post = f.posts()[0];
  const body = JSON.parse(post.body!);
  expect(post.path).toBe(`/chat/api/d/${encodeURIComponent(f.conversationDid)}/messages`);
  expect(post.headers.get("x-agent-did")).toBe(f.did);
  expect(post.headers.has("x-acting-as")).toBe(false);
  expect(body).toEqual({
    content: { type: "text", text: TEXT }, contentType: "text",
    recipientDid: OWNER, replyToMessageId: "incoming-message",
    signature: expect.stringMatching(/^[0-9a-f]{128}$/), createdAt: expect.any(String),
  });
  expect(new Date(body.createdAt).toISOString()).toBe(body.createdAt);
  expect(Math.abs(Date.now() - Date.parse(body.createdAt))).toBeLessThan(300_000);
  const fields = { conversationDid: f.conversationDid, content: body.content, fromDid: f.did, createdAt: body.createdAt };
  expect(verifies(body.signature, fields, f.publicKey)).toBe(true);
  expect(verifies(body.signature, fields, f.otherPublicKey)).toBe(false);
  // Pin the actual kernel canonical bytes independently of object insertion order.
  expect(canonicalize(fields)).toBe(`{"content":{"text":${JSON.stringify(TEXT)},"type":"text"},"conversationDid":${JSON.stringify(f.conversationDid)},"createdAt":${JSON.stringify(body.createdAt)},"fromDid":${JSON.stringify(f.did)}}`);
  for (const patch of [
    { content: { type: "text", text: "tampered" } },
    { conversationDid: "did:imajin:dm:other" },
    { fromDid: OWNER },
    { createdAt: new Date(Date.parse(body.createdAt) + 1).toISOString() },
  ]) {
    expect(verifies(body.signature, { ...fields, ...patch }, f.publicKey)).toBe(false);
  }
  return body;
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("self-authored chat signing (#280)", () => {
  it.each([1, 2])("send_dm uses selected agent key %s, not the configured acting principal", async seed => {
    const f = await fixture(seed, "did:imajin:org");
    const result = await createChatTool(f.chat).execute("dm", {
      action: "send_dm", to: OWNER, text: TEXT, replyTo: "incoming-message", onBehalfOf: "self",
    });
    expect(result.details).toMatchObject({ fromDid: f.did, conversationDid: f.conversationDid });
    const body = expectSignedPost(f);
    expect(f.sign).toHaveBeenCalledWith(canonicalize({
      content: body.content, conversationDid: f.conversationDid, createdAt: body.createdAt, fromDid: f.did,
    }));
  });

  it("woken replies take the same HTTP signing path and preserve replyToMessageId", async () => {
    const f = await fixture();
    const wake = f.wake();
    await wake.handler.handle(wake.frame);
    expect(wake.dispatch).toHaveBeenCalledOnce();
    expectSignedPost(f);
    expect(wake.sendFrame).toHaveBeenCalledWith({ type: "notification_ack", id: "wake" });
    wake.handler.dispose();
  });

  it.each([undefined, "self"])("implicit/explicit DM self (%s) suppresses actAs and signs", async onBehalfOf => {
    const f = await fixture();
    await f.chat.sendDM(OWNER, TEXT, "incoming-message", onBehalfOf);
    expectSignedPost(f);
  });

  it("signs a self-authored group send using the same canonical fields", async () => {
    const f = await fixture();
    await f.chat.sendMessage("did:imajin:group:team", TEXT, { onBehalfOf: "self", replyToMessageId: "incoming-message" });
    const body = JSON.parse(f.posts()[0].body!);
    expect(verifies(body.signature, { conversationDid: "did:imajin:group:team",
      content: body.content, fromDid: f.did, createdAt: body.createdAt }, f.publicKey)).toBe(true);
  });

  it.each(["human", "presence"])("keeps %s send bodies byte-for-byte unchanged", async subtype => {
    const f = await fixture();
    f.identity({ did: f.did, subtype, publicKey: f.publicKey });
    await f.chat.sendDM(OWNER, TEXT, "incoming-message", "self");
    expect(f.posts()[0].body).toBe(JSON.stringify({
      content: { type: "text", text: TEXT }, contentType: "text",
      replyToMessageId: "incoming-message", recipientDid: OWNER,
    }));
    expect(f.sign).toHaveBeenCalledTimes(1); // Login only.
  });

  it.each([OWNER, "did:imajin:org"])("keeps delegated sends to %s byte-for-byte unchanged", async onBehalfOf => {
    const f = await fixture();
    await f.chat.sendDM(OWNER, TEXT, "incoming-message", onBehalfOf);
    expect(f.posts()[0].headers.get("x-acting-as")).toBe(onBehalfOf);
    expect(f.posts()[0].body).toBe(JSON.stringify({
      content: { type: "text", text: TEXT }, contentType: "text",
      replyToMessageId: "incoming-message", recipientDid: OWNER,
    }));
    expect(f.wire.some(row => row.path.startsWith("/registry/"))).toBe(false);
    expect(f.sign).toHaveBeenCalledTimes(1);
  });

  it("keeps configured default delegation for non-DM sends unchanged", async () => {
    const f = await fixture();
    await f.chat.sendMessage("did:imajin:group:team", TEXT);
    expect(f.posts()[0].headers.get("x-acting-as")).toBe(OWNER);
    expect(f.posts()[0].body).toBe(JSON.stringify({ content: { type: "text", text: TEXT }, contentType: "text" }));
    expect(f.wire.some(row => row.path.startsWith("/registry/"))).toBe(false);
  });

  it("refuses a chat/client identity mismatch before lookup or send", async () => {
    const f = await fixture();
    await expect(new ImajinChat(f.client, OWNER).sendDM(OWNER, TEXT, undefined, "self"))
      .rejects.toThrow("Agent chat signing key unavailable");
    expect(f.posts()).toEqual([]);
    expect(f.wire.some(row => row.path.startsWith("/registry/"))).toBe(false);
  });

  it.each(["dm", "wake"])("refuses a missing signing key without an unsigned fallback (%s)", async path => {
    const f = await fixture();
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid", did: f.did });
    const chat = new ImajinChat(client, f.did);
    await expect(chat.sendDM(OWNER, TEXT, undefined, "self")).rejects.toThrow("Agent signing identity unavailable");
    // Even an already-authenticated/cached session cannot bypass the signing guard.
    vi.spyOn(client, "authenticate").mockResolvedValue();
    if (path === "dm") {
      await expect(chat.sendDM(OWNER, TEXT, undefined, "self")).rejects.toThrow("Agent chat signing key unavailable");
    } else {
      const wake = f.wake();
      vi.spyOn(f.chat, "sendMessage").mockImplementation(chat.sendMessage.bind(chat));
      await wake.handler.handle(wake.frame);
      expect(wake.sendFrame).not.toHaveBeenCalled();
      wake.handler.dispose();
    }
    expect(f.posts()).toEqual([]);
  });

  it.each([
    "missing-public-key", "missing-signer-public-key", "mismatched-public-key", "lookup-error", "missing-identity",
    "wrong-identity", "unknown-subtype", "signer-error", "empty-signature", "invalid-signature",
  ])("refuses %s without leaking provider diagnostics or sending unsigned", async failure => {
    const f = await fixture();
    await f.client.authenticate();
    if (failure === "missing-public-key") f.identity({ did: f.did, subtype: "agent" });
    if (failure === "missing-signer-public-key") delete f.signer.publicKey;
    if (failure === "mismatched-public-key") f.identity({ did: f.did, subtype: "agent", publicKey: "ff".repeat(32) });
    if (failure === "lookup-error") f.identity({ error: "private diagnostic" }, 503);
    if (failure === "missing-identity") f.identity({ identity: null });
    if (failure === "wrong-identity") f.identity({ did: OWNER, subtype: "agent", publicKey: f.publicKey });
    if (failure === "unknown-subtype") f.identity({ did: f.did, publicKey: f.publicKey });
    if (failure === "signer-error") f.sign.mockRejectedValue(new Error("private diagnostic"));
    if (failure === "empty-signature") f.sign.mockResolvedValue("");
    if (failure === "invalid-signature") f.sign.mockResolvedValue("not-hex");
    await expect(f.chat.sendDM(OWNER, TEXT, undefined, "self"))
      .rejects.toThrow(/^Agent chat signing unavailable; message not sent$/);
    expect(f.posts()).toEqual([]);
  });

  it("does not retry a kernel refusal with an unsigned body", async () => {
    const f = await fixture();
    f.sendStatus(403);
    await expect(f.chat.sendDM(OWNER, TEXT, "incoming-message", "self")).rejects.toThrow("403");
    expectSignedPost(f);
  });
});
