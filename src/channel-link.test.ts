import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "./agent-identities.js";
import { createChannelAdmissionHandler, createChannelSpeakerResolver } from "./channel-speaker.js";
import {
  CHANNEL_LINK_FAILURE, createChannelLinkHandler, registerChannelLinkCommand, type ChannelLinkContext,
} from "./channel-link.js";

const now = Date.parse("2026-12-20T12:00:00Z");
const url = `https://kernel.invalid/auth/channel-link/${"a".repeat(32)}`;
const minted = () => ({ url, expiresAt: new Date(now + 900_000).toISOString() });
const logMethods = ["log", "warn", "error", "info", "debug"] as const;
const sensitive = [url, "https://kernel.invalid", "fixture-own-bot", "did:imajin:owner",
  "did:imajin:business", "did:imajin:bot", "Bearer", "fixture.jwt.material"];

function expectFailureLog(reason: string) {
  expect(console.warn).toHaveBeenCalledOnce();
  expect(console.warn).toHaveBeenCalledWith(reason);
  for (const method of logMethods) {
    if (method !== "warn") expect(console[method]).not.toHaveBeenCalled();
    const output = JSON.stringify(vi.mocked(console[method]).mock.calls);
    for (const value of sensitive) expect(output).not.toContain(value);
  }
}

function fixture(actAs: string | undefined = "did:imajin:owner") {
  const identity = { config: { did: "did:imajin:bot", actAs } } as AgentIdentity;
  let current = identity;
  let active = true;
  const auth = {
    identity: vi.fn((id: string) => {
      if (id !== "bot") throw new Error("identity unavailable");
      return current;
    }),
    credential: vi.fn(async () => ({ token: "fixture-own-bot", expiresAt: now + 600_000 })),
  };
  const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json(minted(), { status: 201 }));
  const prepareIdentities = vi.fn(async () => {});
  const ctx: ChannelLinkContext = {
    channel: "telegram", senderId: "12345", from: "telegram:12345", agentId: "bot",
    accountId: "personal-bot", sessionKey: "agent:bot:telegram:direct:12345",
    isAuthorizedSender: true, senderIsOwner: true, assertOwnerCurrent: vi.fn(),
  };
  const handler = createChannelLinkHandler("https://kernel.invalid///", {
    auth, fetcher, prepareIdentities, isActive: () => active, now: () => now,
  });
  return { ctx, handler, auth, fetcher, prepareIdentities, identity,
    retire: () => { active = false; }, replace: () => { current = { ...identity }; } };
}

beforeEach(() => {
  for (const method of logMethods) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("private owner Telegram channel linking", () => {
  it.each(["did:imajin:owner", "did:imajin:business"])(
    "uses bot credentials and configured acting identity %s, never a signed-in identity", async (actAs) => {
      const f = fixture(actAs);
      const reply = await f.handler(f.ctx);
      expect(reply.text).not.toContain(url);
      expect(reply.channelData).toEqual({
        telegram: { linkPreview: false, buttons: [[{ text: "Approve Telegram link", url }]] },
      });
      expect(reply.text).toContain("15 minutes");
      expect(reply.text).toContain("personal owner identity (not an org identity)");
      expect(f.auth.credential).toHaveBeenCalledWith("bot");
      expect(f.fetcher).toHaveBeenCalledOnce();
      expect(f.fetcher).toHaveBeenCalledWith("https://kernel.invalid/auth/api/channel-link/agent", {
        method: "POST", redirect: "error",
        headers: {
          "Content-Type": "application/json", "Cache-Control": "no-store",
          Authorization: "Bearer fixture-own-bot", "X-Acting-As": actAs,
        },
        body: JSON.stringify({ channel: "telegram", channelUid: "12345" }),
        signal: expect.any(AbortSignal),
      });
      expect(f.ctx.accountId).toBe("personal-bot");
      expect(f.ctx.from).toBe("telegram:12345");
      expect(Object.keys(reply).sort()).toEqual(["channelData", "text"]); // No model continuation or routing override.
      for (const method of logMethods) expect(console[method]).not.toHaveBeenCalled();
    },
  );

  it("registers a native owner-scoped command, not a model tool or dispatch bypass", () => {
    const registerCommand = vi.fn();
    const handler = vi.fn();
    registerChannelLinkCommand({ registerCommand }, handler);
    expect(registerCommand).toHaveBeenCalledWith({
      name: "imajin_link", description: expect.any(String), channels: ["telegram"],
      acceptsArgs: true, requireAuth: true, requiredScopes: ["operator.admin"], handler,
    });
    expect(() => registerChannelLinkCommand({}, handler)).not.toThrow();
  });

  it.each([
    { channel: "webchat" }, { channel: "whatsapp" }, { isAuthorizedSender: false },
    { senderIsOwner: false }, { senderIsOwner: undefined }, { assertOwnerCurrent: undefined },
    { senderId: undefined }, { senderId: "" }, { senderId: "-12345" }, { senderId: "0" },
    { senderId: "name" }, { senderId: "12345\n" }, { senderId: "1".repeat(21) },
    { from: undefined }, { from: "telegram:999" }, { from: "telegram:group:-123" },
    { sessionKey: "agent:bot:telegram:group:12345" }, { sessionKey: "agent:bot:telegram:channel:12345" },
    { messageThreadId: 12 }, { threadParentId: "123" }, { args: "999" },
    { args: "channelUid=999" }, { args: "did:imajin:other" }, { agentId: undefined },
    { agentId: "another" }, { sessionKey: "agent:other:main" },
  ] satisfies Partial<ChannelLinkContext>[])("rejects invalid/untrusted trigger %# before auth or I/O", async (patch) => {
    const f = fixture();
    const reply = await f.handler({ ...f.ctx, ...patch });
    expect(reply.text).not.toContain(url);
    expect(f.prepareIdentities).not.toHaveBeenCalled();
    expect(f.auth.credential).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it.each([undefined, "did:imajin:bot"])("requires a distinct configured acting owner %s", async (actAs) => {
    const f = fixture();
    f.identity.config.actAs = actAs;
    expect((await f.handler(f.ctx)).text).not.toContain(url);
    expect(f.auth.credential).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 404, 429, 500, 503, 200])("sanitizes HTTP %s without retry or credential fallback", async (status) => {
    const f = fixture();
    const response = Response.json({ error: sensitive.join(" ") }, { status });
    const json = vi.spyOn(response, "json");
    f.fetcher.mockResolvedValue(response);
    expect(await f.handler(f.ctx)).toEqual({ text: CHANNEL_LINK_FAILURE });
    expectFailureLog(`kernel_status=${status}`);
    expect(json).not.toHaveBeenCalled();
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(f.auth.credential).toHaveBeenCalledOnce();
  });

  it("keeps the kernel status as the only log even if body cancellation fails", async () => {
    const f = fixture();
    const response = new Response("fixture response body", { status: 403 });
    vi.spyOn(response.body!, "cancel").mockRejectedValue(new Error(sensitive.join(" ")));
    f.fetcher.mockResolvedValue(response);
    expect(await f.handler(f.ctx)).toEqual({ text: CHANNEL_LINK_FAILURE });
    expectFailureLog("kernel_status=403");
  });

  it("preserves the failure reply byte-for-byte", () => {
    expect(CHANNEL_LINK_FAILURE).toBe("Could not create your private Telegram approval link. Try /imajin_link again in this bot's DM, or use authenticated TUI/Control UI.");
  });

  it.each([
    null, [], {}, { ...minted(), url: undefined }, { ...minted(), expiresAt: 1 },
    { ...minted(), url: "not-a-url" }, { ...minted(), url: url.replace("https:", "http:") },
    { ...minted(), url: url.replace("kernel.invalid", "other.invalid") },
    { ...minted(), url: `${url}?redirect=other` }, { ...minted(), url: `${url}#other` },
    { ...minted(), url: url.replace("https://", "https://user:pass@") },
    { ...minted(), url: url.replace("/auth/channel-link/", "/other/") },
    { ...minted(), url: `${url}x` },
    { ...minted(), url: ` ${url}` }, { ...minted(), url: `${url}\n` },
    { ...minted(), expiresAt: "invalid" }, { ...minted(), expiresAt: new Date(now).toISOString() },
    { ...minted(), expiresAt: new Date(now + 900_001).toISOString() },
  ])("rejects an invalid/expired/foreign kernel link %#", async (body) => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json(body, { status: 201 }));
    expect(await f.handler(f.ctx)).toEqual({ text: CHANNEL_LINK_FAILURE });
    expectFailureLog("invalid_url");
  });

  it.each(["prepare", "credential", "fetch", "json", "owner"] as const)("logs only the %s exception class, never its values", async (step) => {
    const f = fixture();
    const failure = new Error(sensitive.join(" "));
    if (step === "prepare") f.prepareIdentities.mockRejectedValue(failure);
    if (step === "credential") f.auth.credential.mockRejectedValue(failure);
    if (step === "fetch") f.fetcher.mockRejectedValue(failure);
    if (step === "json") f.fetcher.mockResolvedValue(new Response("invalid", { status: 201 }));
    if (step === "owner") vi.mocked(f.ctx.assertOwnerCurrent!).mockImplementation(() => { throw failure; });
    expect(await f.handler(f.ctx)).toEqual({ text: CHANNEL_LINK_FAILURE });
    expectFailureLog(`exception=${step === "json" ? "SyntaxError" : "Error"}`);
  });

  it.each(["did:imajin:owner", "did:imajin:business"])("logs value-free failures for acting identity %s", async (actAs) => {
    const f = fixture(actAs);
    f.fetcher.mockResolvedValue(Response.json({ error: sensitive.join(" ") }, { status: 403 }));
    expect(await f.handler(f.ctx)).toEqual({ text: CHANNEL_LINK_FAILURE });
    expectFailureLog("kernel_status=403");
    expect(f.fetcher.mock.calls[0][1]?.headers).toMatchObject({ "X-Acting-As": actAs });
  });

  it.each([
    ["TypeError", new TypeError(sensitive.join(" "))],
    ["AbortError", new DOMException(sensitive.join(" "), "AbortError")],
    ["TimeoutError", new DOMException(sensitive.join(" "), "TimeoutError")],
    ["Error", Object.assign(new Error(sensitive.join(" ")), { name: sensitive.join("\n") })],
    ["Error", sensitive.join(" ")],
    ["Error", { name: sensitive.join(" "), message: sensitive.join(" ") }],
    ["Error", null],
  ])("logs only the safe class %s for thrown value %#", async (name, failure) => {
    const f = fixture();
    f.fetcher.mockRejectedValue(failure);
    expect(await f.handler(f.ctx)).toEqual({ text: CHANNEL_LINK_FAILURE });
    expectFailureLog(`exception=${name}`);
  });

  it.each(["retire", "replace", "revoke", "sender", "account", "agent", "owner", "group"] as const)(
    "withholds the URL after %s changes while minting", async (change) => {
      const f = fixture();
      f.fetcher.mockImplementation(async () => {
        if (change === "retire" || change === "replace") f[change]();
        if (change === "revoke") vi.mocked(f.ctx.assertOwnerCurrent!).mockImplementation(() => { throw new Error(); });
        if (change === "sender") f.ctx.senderId = "999";
        if (change === "account") f.ctx.accountId = "another-bot";
        if (change === "agent") f.ctx.agentId = "other";
        if (change === "owner") f.identity.config.actAs = "did:imajin:other";
        if (change === "group") f.ctx.from = "telegram:group:-123";
        return Response.json(minted(), { status: 201 });
      });
      expect(await f.handler(f.ctx)).toEqual({ text: CHANNEL_LINK_FAILURE });
    },
  );

  it("does not mint after authority is revoked during credential preparation", async () => {
    const f = fixture();
    f.auth.credential.mockImplementation(async () => {
      f.retire();
      return { token: "fixture-own-bot", expiresAt: now + 600_000 };
    });
    expect(await f.handler(f.ctx)).toEqual({ text: CHANNEL_LINK_FAILURE });
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("admits the next message only after the kernel confirms approval, with no cached bypass", async () => {
    const f = fixture();
    let approved = false;
    const lookup = vi.fn(async () => Response.json(approved
      ? { did: "did:imajin:owner", admitted: true, reason: null }
      : { did: null, admitted: false, reason: "unknown_sender" }));
    const admission = createChannelAdmissionHandler({
      getIdentity: () => f.identity, signal: new AbortController().signal,
      resolveSpeaker: createChannelSpeakerResolver("https://kernel.invalid", f.auth, lookup),
    });
    const context = { agentId: "bot", sessionKey: f.ctx.sessionKey, channelId: "telegram", senderId: "12345" };
    expect(await admission({}, context)).toMatchObject({ handled: true, text: expect.stringContaining("/imajin_link") });
    await f.handler(f.ctx);
    expect(await admission({}, context)).toMatchObject({ handled: true });
    approved = true;
    expect(await admission({}, context)).toBeUndefined();
    approved = false;
    expect(await admission({}, context)).toMatchObject({ handled: true });
    expect(lookup).toHaveBeenCalledTimes(4);
  });
});
