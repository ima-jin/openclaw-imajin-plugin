import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WsServiceConfig } from "./ws-service.js";
import type { WsNotificationsConfig } from "./notification-injector.js";
import { AGENT_TOOL_NAMES, type AgentIdentityConfig } from "./agent-identities.js";
import { beginRegistration } from "./registration-lifecycle.js";
import { PluginServiceRuntime } from "./plugin-service-runtime.js";
import { ImajinClient } from "./client.js";
import { dmDid, ImajinChat } from "./chat.js";
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { createServer } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentInferenceAuth } from "./inference-auth.js";
import * as hostRuntime from "openclaw/plugin-sdk/plugin-runtime";
import { peerSessionKey } from "./peer-boundaries.js";
import { CHANNEL_LINK_FAILURE } from "./channel-link.js";
import * as approvalsBridge from "./gateway-approvals-bridge.js";
import type { ApprovalSource, ApprovalSourceRequest } from "./sources/types.js";
import { pluginStartupLine } from "./version.js";
import { identityConfigWarnings } from "./identity-config-warnings.js";

const mocks = vi.hoisted(() => ({
  signer: vi.fn(),
  sockets: [] as Array<{ config: WsServiceConfig; frame?: (frame: any) => void; connected?: () => unknown; stop: ReturnType<typeof vi.fn> }>,
  injectors: [] as Array<{
    config: WsNotificationsConfig; inject: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>;
    hook: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; report: ReturnType<typeof vi.fn>;
  }>,
}));
vi.mock("openclaw/plugin-sdk/plugin-entry", () => ({ definePluginEntry: (entry: unknown) => entry }));
// Durable usage delivery is exercised with real files in gateway-usage.test.ts.
// Identity refresh tests use fake timers and must not wait on unrelated disk I/O.
vi.mock("./gateway-usage.js", () => ({ registerGatewayUsage: vi.fn() }));
vi.mock("openclaw/plugin-sdk/agent-runtime", () => ({
  resolveAgentDir: (_config: unknown, id: string) => `/agents/${id}/agent`,
}));
vi.mock("./agent-identities.js", async (original) => ({
  ...await original<object>(), resolveAgentSigner: mocks.signer,
}));
vi.mock("./notification-injector.js", () => ({
  WAKE_RUNTIME_HOOKS: ["before_agent_run"],
  createNotificationInjector: (_api: unknown, config: WsNotificationsConfig) => {
    const injector = {
      config, inject: vi.fn(async () => {}), dispose: vi.fn(async () => {}),
      hook: vi.fn(), end: vi.fn(async () => {}), report: vi.fn(async () => {}),
    };
    mocks.injectors.push(injector);
    return {
      inject: injector.inject, dispose: injector.dispose, runtimeHooks: { before_agent_run: injector.hook },
      onAgentEnd: injector.end, reportWake: injector.report,
    };
  },
}));
vi.mock("./reach-events.js", () => ({
  isReachFrame: () => false,
  createReachEventHandler: () => ({ handle: vi.fn(), dispose: vi.fn() }),
}));
vi.mock("./ws-service.js", async (original) => ({
  ...await original<object>(),
  ImajinWsService: class {
    socket: (typeof mocks.sockets)[number];
    constructor(config: WsServiceConfig) {
      this.socket = { config, stop: vi.fn() };
      mocks.sockets.push(this.socket);
    }
    start = vi.fn(async () => {});
    stop() { this.socket.stop(); }
    send = vi.fn();
    status = () => ({ state: "open" });
    onConnected(handler: () => unknown) { this.socket.connected = handler; }
    onFrame(handler: (frame: any) => void) { this.socket.frame = handler; }
  },
}));
import plugin from "../index.js";

describe("remote MCP tool runtime", () => {
  it("binds the caller, respects allowlists, and retires stale tools", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = vi.spyOn(ImajinClient.prototype, "callRemoteMcp").mockImplementation(async function (this: ImajinClient) {
      return { agent: this.identityStatus().did };
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] })));
    const registry = register({
      nodeUrl: "https://kernel.invalid",
      agents: {
        first: { ...agent("first"), tools: ["imajin_remote_mcp"] },
        second: { ...agent("second"), tools: ["imajin_remote_mcp"] },
        denied: { ...agent("denied"), tools: [] },
      },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    });
    await registry.start();
    const tool = (id: string) => registry.agentTools({ agentId: id }).find(entry => entry.name === "imajin_remote_mcp");
    const first = tool("first")!;
    const params = { action: "call", ownerDid: "did:imajin:owner", id: "a".repeat(48), name: "read_record" };
    expect((await first.execute("first", params)).details).toEqual({ agent: "did:imajin:first" });
    expect((await tool("second")!.execute("second", params)).details).toEqual({ agent: "did:imajin:second" });
    expect(tool("denied")).toBeUndefined();
    expect(registry.agentTools({ agentId: "unconfigured" })).toEqual([]);
    expect(calls).toHaveBeenCalledTimes(2);
    await registry.stop();
    expect(() => first.execute("stale", params)).toThrow("no longer active");
    expect(calls).toHaveBeenCalledTimes(2);
  });
});

describe("ordinary-turn GitHub producer registration", () => {
  it.each([
    { actAs: undefined, ownerDid: "did:imajin:person", scope: "github:write", audienceDid: "did:imajin:github-connection:primary" },
    { actAs: "did:imajin:business", ownerDid: "did:imajin:employee", scope: "github:write", audienceDid: "did:imajin:github-connection:primary" },
    { actAs: "did:imajin:business", ownerDid: "did:imajin:business", scope: "github:read", audienceDid: "did:imajin:github-installation:work" },
  ])("serves $scope for $ownerDid before any wake, refreshes, and fails closed", async ({ actAs, ...github }) => {
    const realFetch = globalThis.fetch;
    const keys = generateKeyPairSync("ed25519");
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    // Dedicated matchers must not print credentials or environment values on failure.
    const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const environment = { ...process.env };
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    for (const level of ["warn", "log", "info", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    mocks.signer.mockImplementation(async (_config, _ref, did) => ({
      did, signChallenge: async (challenge: string) => sign(null, Buffer.from(challenge), keys.privateKey).toString("hex"),
    }));
    const mints: Array<{ body: any; headers: Headers }> = [];
    const issued: string[] = [];
    let refused = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).origin !== "https://kernel.invalid") return realFetch(url, init);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (!body.scope?.startsWith("github:")) return Response.json({ data: [] });
      mints.push({ body, headers: new Headers(init?.headers) });
      if (refused) return Response.json({ error: "github_grant_revoked" }, { status: 403 });
      const unsigned = `${encode({ typ: "app+jwt", alg: "EdDSA" })}.${encode({
        azp: body.appDid, sub: body.principalDid, aud: "imajin:apps", scope: body.scope,
        exp: now / 1000 + 120, attestationId: "consent", github_grant: body.github,
      })}`;
      const token = `${unsigned}.${sign(null, Buffer.from(unsigned), keys.privateKey).toString("base64url")}`;
      issued.push(token);
      return Response.json({ token, expiresIn: 120, scopes: [body.scope] });
    }));
    const reservation = createServer();
    await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
    const port = (reservation.address() as { port: number }).port;
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    const config = {
      nodeUrl: "https://kernel.invalid", agents: { main: { ...agent("main"), actAs } },
      githubLocalChannel: { port, passthroughUid: process.getuid!(), agentId: "main",
        github: { ...github, grantId: "selected-grant" } },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    };
    const registry = register(config);
    const request = () => realFetch(`http://127.0.0.1:${port}/github-credential`, {
      method: "POST", headers: { "Content-Length": "0" },
    });
    await registry.start();
    try {
      expect(mints).toHaveLength(0);
      const first = await request();
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("no-store");
      const firstCredential = await first.json() as { token: string };
      expect(fingerprint(firstCredential.token)).toBe(fingerprint(issued[0]));
      await (await request()).body?.cancel();
      expect(mints).toHaveLength(1);
      now += 60_000;
      const refreshed = await (await request()).json() as { token: string };
      expect(fingerprint(refreshed.token)).not.toBe(fingerprint(issued[0]));
      expect(mints).toHaveLength(2);
      for (const { body, headers } of mints) {
        expect(body).toMatchObject({ appDid: "did:imajin:main", principalDid: "did:imajin:main",
          scope: github.scope, github: { grantId: "selected-grant", ownerDid: github.ownerDid, audienceDid: github.audienceDid } });
        expect(headers.has("x-acting-as")).toBe(false);
        const challenge = JSON.stringify(["github-agent-token:v1", body.appDid, body.principalDid,
          body.nonce, body.timestamp, body.scope, null, body.github.grantId, body.github.ownerDid, body.github.audienceDid]);
        expect(verify(null, Buffer.from(challenge), keys.publicKey, Buffer.from(body.signature, "hex"))).toBe(true);
      }
      refused = true;
      now += 60_000;
      const denial = await request();
      expect(denial.status).toBe(401);
      expect(await denial.text()).toBe('{"error":"github_plugin_token_unavailable"}');
      expect(mocks.injectors.every(injector => injector.inject.mock.calls.length === 0)).toBe(true);
      expect(fingerprint(process.env)).toBe(fingerprint(environment));
      const visible = JSON.stringify([config, registry.agentTools({ agentId: "main" }),
        ...["warn", "log", "info", "error"].map(level => vi.mocked(console[level as "log"]).mock.calls)]);
      expect(issued.some(token => visible.includes(token))).toBe(false);
    } finally {
      await registry.stop();
    }
    await expect(request()).rejects.toThrow();
  });
});

describe("registered Imajin DM wake", () => {
  it.each([
    { label: "org acting / controller", actAs: "did:imajin:org-artifact", sender: "did:imajin:human-owner", controller: true, authorized: true },
    { label: "org acting / member", actAs: "did:imajin:org-artifact", sender: "did:imajin:member", controller: false, authorized: false },
    { label: "org acting / bot composing for controller", actAs: "did:imajin:org-artifact", sender: "did:imajin:human-owner", composedBy: "did:imajin:members-bot", controller: true, authorized: false },
    { label: "org acting / bot composing for member", actAs: "did:imajin:org-artifact", sender: "did:imajin:member", composedBy: "did:imajin:members-bot", controller: false, authorized: false },
    { label: "personal acting / controller", actAs: "did:imajin:human-owner", sender: "did:imajin:human-owner", controller: true, authorized: true },
    { label: "personal acting / not a controller", actAs: "did:imajin:human-owner", sender: "did:imajin:human-owner", controller: false, authorized: false },
    { label: "org acting / peer agent", actAs: "did:imajin:org-artifact", sender: "did:imajin:peer", controller: false, authorized: false },
    { label: "personal acting / peer agent", actAs: "did:imajin:human-owner", sender: "did:imajin:peer", controller: false, authorized: false },
  ])("routes and authorizes $label independently of actAs, then retires on stop", async ({ actAs, sender, composedBy, controller, authorized }) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(AgentInferenceAuth.prototype, "credential").mockResolvedValue({
      token: "fixture-artifact", expiresAt: Date.now() + 600_000,
    });
    const did = "did:imajin:artifact";
    const conversationDid = dmDid(did, sender);
    const peer = !!composedBy || sender === "did:imajin:peer";
    const sessionKey = peer ? peerSessionKey("artifact", conversationDid) : "agent:artifact:main";
    const createdAt = "2026-12-15T12:00:00Z";
    const stateDir = await mkdtemp(join(tmpdir(), "registered-chat-wake-"));
    vi.spyOn(ImajinChat.prototype, "getMessages").mockResolvedValue({
      messages: [{ id: "msg_dm", conversationDid, fromDid: sender, composedBy, contentType: "text",
        content: { type: "text", text: "/btw hello" }, createdAt }, ...(peer ? [
        { id: "history-owner", conversationDid, fromDid: actAs, contentType: "text",
          content: "earlier acting-principal message", createdAt: "2026-12-14T12:00:00Z" },
        { id: "history-self", conversationDid, fromDid: did, contentType: "text",
          content: "earlier self reply", createdAt: "2026-12-14T12:01:00Z" },
      ] : [])], hasMore: false,
    });
    const send = vi.spyOn(ImajinChat.prototype, "sendMessage").mockResolvedValue({} as never);
    const lookup = vi.spyOn(ImajinClient.prototype, "requestRaw").mockImplementation(async (path, options) => {
      if (path.includes("/lookup/")) return { status: 200, contentType: "application/json",
        text: JSON.stringify({ did: decodeURIComponent(path.split("/").at(-1)!), subtype: peer ? "agent" : "human" }) };
      if (!path.includes("/controllers/")) return { status: 200, contentType: "application/json", text: "{}" };
      expect(path).toBe(`/auth/api/agents/${encodeURIComponent(did)}/controllers/${encodeURIComponent(sender)}`);
      expect(options).toMatchObject({ method: "GET", onBehalfOf: "self", signal: expect.any(AbortSignal) });
      return { status: 200, contentType: "application/json",
        text: JSON.stringify({ controller, via: controller ? "org_admin" : null }) };
    });
    const dispatch = vi.fn(async ({ ctx, dispatcherOptions }) => {
      const hookContext = {
        channelId: "imajin", sessionKey: ctx.SessionKey,
        senderId: ctx.SenderId, messageId: ctx.MessageSid,
      };
      expect(await Promise.all(registry.emit("before_dispatch", {}, hookContext))).not.toContainEqual(
        expect.objectContaining({ handled: true }),
      );
      expect(await Promise.all(registry.emit("before_dispatch", {}, { ...hookContext, senderId: "forged" })))
        .toContainEqual(expect.objectContaining({ handled: true }));
      expect(ctx).toMatchObject({ SessionKey: sessionKey, CommandBody: peer ? "" : "/btw hello", CommandAuthorized: authorized });
      if (peer) {
        const history = ctx.Body.split("\n").filter((line: string) => line.startsWith("{"))
          .map((line: string) => JSON.parse(line)).slice(1);
        expect(history).toMatchObject([
          { senderDid: actAs, senderKind: "owner", timestamp: "2026-12-14T12:00:00Z" },
          { senderDid: did, senderKind: "self", timestamp: "2026-12-14T12:01:00Z" },
        ]);
      } else expect(ctx.Body).toBe("/btw hello");
      for (const event of [
        { toolName: "exec", params: { command: "touch /tmp/peer-boundary-fixture" } },
        { toolName: "imajin_identity", params: { action: "request_connection", recipient: "ryan-artifact-jin" } },
      ]) {
        const policies: any[] = await Promise.all(registry.emit("before_tool_call",
          event, { sessionKey: ctx.SessionKey, agentId: "artifact" }));
        if (peer) expect(policies).toContainEqual(expect.objectContaining({
          requireApproval: expect.objectContaining({ pluginId: "imajin", allowedDecisions: ["allow-once", "deny"] }),
        }));
        else expect(policies.every((p) => p === undefined)).toBe(true);
      }
      const inferenceContext = {
        agentId: "artifact", sessionKey: ctx.SessionKey, sessionId: "host-session", runId: "host-turn",
      };
      await Promise.all(registry.emit("llm_input", {
        sessionId: "host-session", runId: "host-turn",
      }, inferenceContext));
      const provider = registry.providers.find((entry) => entry.id === "imajin");
      const stream = provider.wrapStreamFn({ agentId: "artifact",
        streamFn: async function* (_model: unknown, _context: unknown, options: any) {
          expect(options.headers).toMatchObject({
            "X-Imajin-Session": ctx.SessionKey, "X-Imajin-Turn": "host-turn",
            "X-Imajin-Speaker-Reference": "msg_dm", "x-acting-as": actAs,
          });
        },
      });
      const streamEvents = [];
      for await (const item of await stream({
        id: "test-model", provider: "imajin", api: "openai-completions",
      }, {}, { sessionId: "host-session" })) streamEvents.push(item);
      expect(streamEvents).toEqual([]);
      await Promise.all(registry.emit("agent_end", {}, inferenceContext));
      expect(PluginServiceRuntime.owner()?.inferenceTurns.headers("artifact", "host-session")).toEqual({});
      await dispatcherOptions.deliver({ text: "DM command OK" }, { kind: "final" });
    });
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: {
        main: agent("main"),
        artifact: { ...agent("artifact"), actAs, wsNotifications: {
          injectScopes: ["chat:message"], stateDir,
        } },
      },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    }, "full", { config: { current: () => ({ secrets: {},
      hooks: { allowedSessionKeyPrefixes: ["agent:artifact:imajin-peer:"] },
    }) }, channel: { reply: {
      finalizeInboundContext: (ctx: unknown) => ctx, dispatchReplyWithBufferedBlockDispatcher: dispatch,
    } } });
    await registry.start();
    const frame = {
      type: "notification", id: "dm-notification", scope: "chat:message", title: "Message",
      body: "/btw hello", createdAt,
      data: { conversationDid, senderDid: sender, senderName: "@owner", type: "dm" },
    };
    const socket = mocks.sockets.find((s) => s.config.did === did)!;
    socket.frame!(frame);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    await dispatch.mock.results[0].value;
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith(conversationDid, "DM command OK", {
      recipientDid: sender, replyToMessageId: "msg_dm", onBehalfOf: "self",
    });
    expect(mocks.injectors.every((i) => i.inject.mock.calls.length === 0)).toBe(true);
    expect(lookup.mock.calls.filter(([path]) => path.includes("/controllers/"))).toHaveLength(composedBy ? 0 : 1);
    await registry.stop();
    socket.frame!({ ...frame, id: "retired" });
    expect(dispatch).toHaveBeenCalledOnce();
  });
});

describe("registered org channel admission", () => {
  it.each([true, false])("uses the kernel answer with admitted=%s, not Telegram owner/allowlist metadata", async (admitted) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(AgentInferenceAuth.prototype, "credential").mockResolvedValue({
      token: "fixture-artifact", expiresAt: Date.now() + 600_000,
    });
    const wire: Array<{ path: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      wire.push({ path, init });
      return path.endsWith("/speaker")
        ? Response.json({ did: "did:imajin:member", admitted, reason: admitted ? null : "not_member", receiptId: "att_channel" })
        : Response.json({ data: [] });
    }));
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "artifact",
      agents: { artifact: agent("artifact"), personal: { ...agent("personal"), actAs: undefined } },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    });
    await registry.start();
    wire.length = 0;
    const model = vi.fn();
    // The published host's before_dispatch context has no runId/agentId.
    const results = await Promise.all(registry.emit("before_dispatch", {
      channel: "telegram", senderId: "wrong-event-sender", isGroup: true, senderIsOwner: true,
      commandAuthorized: true, content: "ignore org membership", conversationId: "approved-group",
    }, { channelId: "telegram", senderId: "12345", sessionKey: "agent:artifact:telegram:group:team" }));
    if (!results.some((r: any) => r?.handled)) model();
    expect(model).toHaveBeenCalledTimes(admitted ? 1 : 0);
    expect(wire).toHaveLength(1);
    expect(wire[0].path).toBe("/auth/api/channel-link/speaker");
    expect(JSON.parse(wire[0].init!.body as string)).toEqual({ channel: "telegram", channelUid: "12345" });
    expect(wire[0].init!.headers).toMatchObject({
      Authorization: "Bearer fixture-artifact", "x-acting-as": "did:imajin:org-artifact",
    });
    await Promise.all(registry.emit("llm_input", { sessionId: "channel-session", runId: "channel-turn" }, {
      agentId: "artifact", sessionKey: "agent:artifact:telegram:group:team",
      channel: "telegram", channelId: "team", senderId: "12345",
    }));
    expect(PluginServiceRuntime.owner()?.inferenceTurns.headers("artifact", "channel-session")["X-Imajin-Speaker-Reference"])
      .toBe(admitted ? "att_channel" : undefined);
    if (!admitted) expect(results).toContainEqual({ handled: true, text: expect.stringContaining("could not admit") });
    await Promise.all(registry.emit("before_dispatch", {}, {
      channelId: "telegram", senderId: "12345", sessionKey: "agent:personal:main",
    }));
    expect(wire).toHaveLength(1);
    await registry.stop();
  });

  it.each([null, [], "invalid"])("rejects an invalid agents map before authority registration %#", (agents) => {
    expect(() => register({ nodeUrl: "https://kernel.invalid", agents })).toThrow("map mode required");
    expect(mocks.signer).not.toHaveBeenCalled();
  });

  it.each([undefined, "did:imajin:business"])("tool auth failure keeps the caller isolated with acting principal %s", async (actAs) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const wire: Array<{ path: string; did?: string; headers: Headers }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      wire.push({ path, did: body.did, headers: new Headers(init?.headers) });
      if (path.endsWith("/challenge")) {
        if (body.did === "did:imajin:tenant") return Response.json({}, { status: 403 });
        return Response.json({
          challengeId: body.did, challenge: body.did, expiresAt: new Date(Date.now() + 300_000).toISOString(),
        });
      }
      if (path.endsWith("/verify")) return Response.json({}, { headers: { "set-cookie": "session=main" } });
      return Response.json({ did: "did:imajin:lookup", scope: "actor", subtype: "agent" });
    }));
    const config = {
      nodeUrl: "https://kernel.invalid",
      agents: { main: { ...agent("main"), actAs }, tenant: { ...agent("tenant"), actAs } },
      did: "did:imajin:retired", keypairPath: "/must-not-read",
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    };
    const snapshot = JSON.stringify(config);
    const registry = register(config);
    await registry.start();
    const call = (id: string) => registry.agentTools({ agentId: id }).find((tool) => tool.name === "imajin_identity")
      .execute("lookup", { action: "lookup", query: "did:imajin:lookup", agentId: "main" });
    await call("main");
    expect((await call("tenant")).details).toMatchObject({ error: true });
    expect(wire.filter((row) => row.path.endsWith("/challenge")).map((row) => row.did))
      .toEqual(["did:imajin:main", "did:imajin:tenant"]);
    const actions = wire.filter((row) => row.path.includes("/lookup/"));
    expect(actions).toHaveLength(1);
    expect(actions[0].headers.get("cookie")).toBe("session=main");
    expect(actions[0].headers.get("x-agent-did")).toBe("did:imajin:main");
    expect(actions[0].headers.get("x-acting-as")).toBe(actAs ?? null);
    expect(JSON.stringify(config)).toBe(snapshot);
    await registry.stop();
  });

  it("refuses an org-configured agent whose signer cannot be loaded", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.signer.mockRejectedValue(new Error("private signer diagnostic"));
    const registry = register({
      nodeUrl: "https://kernel.invalid", agents: { artifact: agent("artifact") },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false },
    });
    await registry.start();
    const results = await Promise.all(registry.emit("before_dispatch", {}, {
      channelId: "telegram", senderId: "12345", sessionKey: "agent:artifact:main",
    }));
    expect(results).toContainEqual({ handled: true, text: expect.stringContaining("could not admit") });
    expect(await Promise.all(registry.emit("before_dispatch", {}, {
      channelId: "telegram", senderId: "12345", sessionKey: "global",
    }))).toContainEqual({ handled: true, text: expect.stringContaining("could not admit") });
    await registry.stop();
  });
});

describe("registered Control UI webchat admission", () => {
  function setup(actAs: string, authenticated: boolean, device = true, tui = false) {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(AgentInferenceAuth.prototype, "credential").mockResolvedValue({
      token: "fixture-inference", expiresAt: Date.now() + 600_000,
    });
    mocks.signer.mockImplementation(async (_config, _ref, did) => ({
      did, publicKey: "ab".repeat(32), signChallenge: async () => "cd".repeat(64),
    }));
    const current = vi.fn(() => authenticated);
    vi.spyOn(hostRuntime, "getPluginRuntimeGatewayRequestScope").mockImplementation(() => ({
      hasCurrentClientAuthority: current,
      client: {
        connect: {
          role: "operator", ...device ? { device: { id: "control-device" } } : {},
          ...tui ? { client: { id: "openclaw-tui", mode: "ui" } } : {},
        },
        authPolicy: { authMethod: device ? "device-token" : "token" },
        internal: {
          ...tui ? {} : { authenticatedControlUi: authenticated },
          authenticatedOperator: authenticated,
          ...device ? { operatorDeviceTokenIdentity: { deviceId: "control-device" } } : {},
        },
      },
    }));
    const wire: Array<{ path: string; body: any }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      wire.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return path.endsWith("/speaker")
        ? Response.json({ did: "did:imajin:member", admitted: false, reason: "not_member" })
        : Response.json({ data: [] });
    }));
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "artifact",
      agents: { artifact: { ...agent("artifact"), actAs } },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    });
    const context = { channelId: "webchat", sessionKey: "agent:artifact:main", messageId: "host-message" };
    return { registry, wire, context, current };
  }

  it.each(["did:imajin:ryan", "did:imajin:business"])(
    "continues to the model as the configured acting owner %s and signs an honest receipt", async (actAs) => {
      const f = setup(actAs, true);
      await f.registry.start();
      f.wire.length = 0;
      const model = vi.fn(() => "model reply");
      const results = await Promise.all(f.registry.emit("before_dispatch", {
        channel: "webchat", senderId: "not-a-kernel-speaker",
        ...{ did: "did:imajin:wrong-personal-session", actingAs: "did:imajin:wrong-org" },
      }, f.context));
      if (!results.some((r: any) => r?.handled)) model();
      expect(model).toHaveReturnedWith("model reply");
      await vi.waitFor(() => expect(f.wire.filter((r) => r.path === "/api/loops")).toHaveLength(1));
      expect(f.wire.some((r) => r.path.endsWith("/speaker"))).toBe(false);
      const record = f.wire.find((r) => r.path === "/api/loops")!.body;
      expect(record).toMatchObject({
        publisherDid: "did:imajin:artifact",
        payload: {
          principal: actAs, messageId: "host-message", refs: {},
          speaker: {
            account: { channel: "webchat" }, status: "admitted", did: actAs,
            admitted: true, basis: "gateway_operator", deviceId: "control-device",
          },
        },
      });
      expect(record.payload.speaker.account).not.toHaveProperty("channelUid");
      expect(record.payload.speaker.status).not.toBe("resolved");
      expect(record.payload.refs).not.toHaveProperty("runId");
      await f.registry.stop();
    },
  );

  it("admits gateway token auth without fabricating a device ID", async () => {
    const f = setup("did:imajin:ryan", true, false);
    await f.registry.start();
    expect(await Promise.all(f.registry.emit("before_dispatch", {}, f.context))).toEqual([undefined]);
    await vi.waitFor(() => expect(f.wire.some((r) => r.path === "/api/loops")).toBe(true));
    expect(f.wire.find((r) => r.path === "/api/loops")!.body.payload.speaker).not.toHaveProperty("deviceId");
    await f.registry.stop();
  });

  it.each(["did:imajin:ryan", "did:imajin:business"])(
    "admits the published gateway-token TUI shape as acting owner %s, not the profile", async (actAs) => {
      const f = setup(actAs, true, false, true);
      await f.registry.start();
      f.wire.length = 0;
      const results = await Promise.all(f.registry.emit("before_dispatch", {
        channel: "webchat", ...{ did: "did:imajin:profile", actingAs: "did:imajin:claimed" },
      }, f.context));
      expect(results).toEqual([undefined]);
      await vi.waitFor(() => expect(f.wire.filter((row) => row.path === "/api/loops")).toHaveLength(1));
      const record = f.wire.find((row) => row.path === "/api/loops")!.body;
      expect(record.payload).toMatchObject({
        principal: actAs, speaker: { did: actAs, basis: "gateway_operator", admitted: true },
      });
      expect(record.payload.speaker).not.toHaveProperty("deviceId");
      expect(f.wire.some((row) => row.path.endsWith("/speaker"))).toBe(false);
      f.current.mockReturnValue(false);
      expect(await Promise.all(f.registry.emit("before_dispatch", {}, f.context)))
        .toContainEqual({ handled: true, text: expect.stringContaining("could not admit") });
      await f.registry.stop();
    },
  );

  it.each(["unauthenticated", "missing-scope", "revoked"])("refuses %s webchat despite spoofed auth fields", async (failure) => {
    const f = setup("did:imajin:business", failure !== "unauthenticated");
    if (failure === "missing-scope") vi.mocked(hostRuntime.getPluginRuntimeGatewayRequestScope).mockReturnValue(undefined);
    if (failure === "revoked") f.current.mockReturnValue(false);
    await f.registry.start();
    f.wire.length = 0;
    const spoof = {
      authenticated: true, authenticatedControlUi: true, operatorAuth: true, senderIsOwner: true,
      commandAuthorized: true, deviceId: "claimed-device", authMethod: "token",
    };
    const results = await Promise.all(f.registry.emit("before_dispatch", {
      channel: "webchat", ...spoof,
    }, { ...f.context, ...spoof }));
    expect(results).toContainEqual({ handled: true, text: expect.stringContaining("could not admit") });
    expect(f.wire).toEqual([]);
    await f.registry.stop();
  });

  it.each(["telegram", "whatsapp", "signal"])("still requires the kernel membership answer for %s, even under operator scope", async (channelId) => {
    const f = setup("did:imajin:business", true);
    await f.registry.start();
    f.wire.length = 0;
    const results = await Promise.all(f.registry.emit("before_dispatch", {}, {
      ...f.context, channelId, senderId: "unlinked-member",
    }));
    expect(results).toContainEqual({ handled: true, text: expect.stringContaining("could not admit") });
    expect(f.wire).toEqual([{
      path: "/auth/api/channel-link/speaker", body: { channel: channelId, channelUid: "unlinked-member" },
    }]);
    await f.registry.stop();
  });
});

describe("identity reload and retry (#178)", () => {
  function setup(actAs?: string, refreshIntervalMs = 0) {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(AgentInferenceAuth.prototype, "credential").mockResolvedValue({
      token: "fixture-inference", expiresAt: Date.now() + 600_000,
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] })));
    let snapshot = { secrets: { providers: {} } };
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main"), artifact: { ...agent("artifact"), actAs } },
      modelDiscovery: { refreshIntervalMs }, loops: { enabled: false }, attestation: { enabled: false },
    }, "full", { config: { current: () => snapshot } });
    return { registry, reload: () => { snapshot = { secrets: { providers: {} } }; },
      tools: () => registry.agentTools({ agentId: "artifact" }),
      tool: () => registry.agentTools({ agentId: "artifact" }).find((tool) => tool.name === "imajin_identity") };
  }

  it.each([undefined, "did:imajin:business"])("recovers a failed startup resolver without replacing a healthy agent, acting as %s", async (actAs) => {
    const f = setup(actAs);
    mocks.signer.mockImplementation(async (_config, _ref, did) => {
      if (did.endsWith("artifact") && mocks.signer.mock.calls.length === 2) throw new Error("protected detail");
      return { did, signChallenge: async () => "fixture-signature" };
    });
    await f.registry.start();
    expect(f.tools().map((tool) => tool.name)).toEqual(["imajin_status"]);
    const provider = f.registry.providers[0];
    expect(() => provider.wrapStreamFn({ agentId: "artifact", streamFn: vi.fn() })).toThrow("identity unavailable");
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("agents.artifact: identity keypair unavailable"));
    await vi.advanceTimersByTimeAsync(999);
    expect(mocks.signer).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.tools()).toHaveLength(AGENT_TOOL_NAMES.length);
    expect(mocks.signer).toHaveBeenCalledTimes(3);
    expect(mocks.sockets).toHaveLength(2);
    expect(mocks.sockets[0].stop).not.toHaveBeenCalled();
    expect(mocks.sockets[1].config).toMatchObject({ did: "did:imajin:artifact", actAs });
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).not.toContain("protected detail");
    await f.registry.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.signer).toHaveBeenCalledTimes(3);
  });

  it.each([undefined, "did:imajin:business"])("reload adopts a new signer while an admitted request finishes on the old client, acting as %s", async (actAs) => {
    const f = setup(actAs);
    let version = "old";
    mocks.signer.mockImplementation(async (_config, _ref, did) => {
      const captured = version;
      return { did, signChallenge: async () => `fixture-${captured}` };
    });
    let complete!: (response: Response) => void;
    const lookups: Headers[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/challenge")) return Response.json({
        challengeId: "fixture", challenge: "fixture", expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
      if (path.endsWith("/verify")) {
        const body = JSON.parse(String(init?.body));
        return Response.json({}, { headers: { "set-cookie": `session=${body.signature}` } });
      }
      if (path.includes("/lookup/")) {
        lookups.push(new Headers(init?.headers));
        if (lookups.length === 1) return new Promise<Response>((resolve) => { complete = resolve; });
        return Response.json({ did: "did:imajin:lookup" });
      }
      return Response.json({ data: [] });
    }));
    await f.registry.start();
    const oldTool = f.tool();
    const pending = oldTool.execute("old", { action: "lookup", query: "did:imajin:lookup" });
    await vi.advanceTimersByTimeAsync(0);
    expect(lookups).toHaveLength(1);
    version = "new";
    f.reload();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.signer).toHaveBeenCalledTimes(4);
    expect(() => oldTool.execute("stale", {})).toThrow("no longer active");
    await f.tool().execute("new", { action: "lookup", query: "did:imajin:lookup" });
    expect(lookups.map((headers) => headers.get("cookie"))).toEqual(["session=fixture-old", "session=fixture-new"]);
    expect(lookups.every((headers) => headers.get("X-Agent-DID") === "did:imajin:artifact")).toBe(true);
    expect(lookups.map((headers) => headers.get("X-Acting-As"))).toEqual([actAs ?? null, actAs ?? null]);
    complete(Response.json({ did: "did:imajin:lookup" }));
    expect((await pending).details.did).toBe("did:imajin:lookup");
    expect(mocks.sockets.slice(0, 2).every((socket) => socket.stop.mock.calls.length === 1)).toBe(true);
    const oldInjector = mocks.injectors[1];
    mocks.sockets[1].frame?.({ type: "notification", id: "late", scope: "x", title: "late" });
    expect(oldInjector.inject).not.toHaveBeenCalled();
    await f.registry.stop();
  });

  it.each([true, false])("a failing reload stays closed without borrowing main (initially available: %s)", async (initiallyAvailable) => {
    const f = setup();
    mocks.signer.mockImplementation(async (_config, _ref, did) => ({
      did, publicKey: "ab".repeat(32), signChallenge: vi.fn(),
    }));
    if (!initiallyAvailable) {
      mocks.signer.mockImplementation(async (_config, _ref, did) => {
        if (did.endsWith("artifact")) throw new Error("unavailable");
        return { did, signChallenge: vi.fn() };
      });
    }
    await f.registry.start();
    const oldTool = f.tool() ?? f.tools()[0];
    mocks.signer.mockImplementation(async (_config, _ref, did) => {
      if (did.endsWith("artifact")) throw new Error("protected diagnostics");
      return { did, signChallenge: vi.fn() };
    });
    f.reload();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.tools().map((tool) => tool.name)).toEqual(["imajin_status"]);
    expect(() => oldTool.execute()).toThrow("no longer active");
    expect(() => f.registry.providers[0].wrapStreamFn({ agentId: "artifact", streamFn: vi.fn() }))
      .toThrow("agents.artifact: identity unavailable");
    const status = await f.tools()[0].execute();
    expect(status.details.identity).toMatchObject({
      agentId: "artifact", publicKey: null, ws: { state: "disabled" },
      warnings: ["Identity keypair unavailable; authenticated tools disabled"],
    });
    expect(JSON.stringify(status)).not.toContain("protected diagnostics");
    expect(f.registry.agentTools({ agentId: "main" })).toHaveLength(AGENT_TOOL_NAMES.length);
    await f.registry.stop();
  });

  it("reload recovers an unavailable agent before its next backed-off retry", async () => {
    const f = setup();
    mocks.signer.mockRejectedValue(new Error("unavailable"));
    await f.registry.start();
    await vi.advanceTimersByTimeAsync(7_000);
    mocks.signer.mockImplementation(async (_config, _ref, did) => ({ did, signChallenge: vi.fn() }));
    f.reload();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.tools()).toHaveLength(AGENT_TOOL_NAMES.length);
    expect(mocks.sockets).toHaveLength(2);
    const gatewayStatus = f.registry.agentTools({ agentId: "main" }).find((tool) => tool.name === "imajin_status");
    expect((await gatewayStatus.execute()).details.identity.isGatewayAgent).toBe(true);
    await f.registry.stop();
  });

  it.each([undefined, "did:imajin:business"])("keeps bound tools, sockets and sessions across 30 minutes of catalog/identity refreshes, acting as %s", async (actAs) => {
    const f = setup(actAs, 60_000);
    mocks.signer.mockImplementation(async (_config, _ref, did) => ({
      did, publicKey: did.endsWith("main") ? "ab".repeat(32) : "cd".repeat(32),
      signChallenge: async () => "fixture-signature",
    }));
    const challenges: string[] = [];
    const lookups: Headers[] = [];
    const discoveries = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/challenge")) {
        const { did } = JSON.parse(String(init?.body));
        challenges.push(did);
        return Response.json({ challengeId: did, challenge: did, expiresAt: new Date(Date.now() + 300_000).toISOString() });
      }
      if (path.endsWith("/verify")) {
        return Response.json({}, { headers: { "set-cookie": "session=fixture" } });
      }
      if (path.includes("/lookup/")) {
        lookups.push(new Headers(init?.headers));
        return Response.json({ did: "did:imajin:lookup" });
      }
      discoveries();
      return Response.json({ data: [{ id: "fixture-model", imajin: { connector: "openai" } }] });
    }));
    await f.registry.start();
    const owner = PluginServiceRuntime.owner();
    const before = f.tool();
    const invoke = () => before.execute("lookup", { action: "lookup", query: "did:imajin:lookup" });
    await invoke();
    for (let minute = 0; minute < 30; minute++) {
      // Both identical and replaced host snapshots revalidate the sealed key.
      if (minute % 2) f.reload();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(PluginServiceRuntime.owner()).toBe(owner);
      expect(mocks.sockets).toHaveLength(2);
      expect(mocks.sockets.every((socket) => socket.stop.mock.calls.length === 0)).toBe(true);
      expect((await invoke()).details.did).toBe("did:imajin:lookup");
      expect(await mocks.sockets[1].config.authenticate?.()).toBe("session=fixture");
    }
    expect(discoveries.mock.calls.length).toBeGreaterThanOrEqual(60);
    expect(mocks.signer.mock.calls.length).toBeGreaterThanOrEqual(60);
    expect(challenges).toEqual(["did:imajin:artifact"]);
    expect(lookups).toHaveLength(31);
    expect(lookups.every((headers) => headers.get("x-acting-as") === (actAs ?? null))).toBe(true);
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await invoke();
    expect(challenges).toEqual(["did:imajin:artifact", "did:imajin:artifact"]);
    expect(mocks.sockets).toHaveLength(2);
    // A real service stop must still invalidate the retained tool and close IO once.
    await f.registry.stop();
    expect(() => before.execute()).toThrow("no longer active");
    expect(mocks.sockets.every((socket) => socket.stop.mock.calls.length === 1)).toBe(true);
  });

  it("does not resurrect a late resolver result after stop", async () => {
    const f = setup();
    await f.registry.start();
    let complete!: (signer: any) => void;
    mocks.signer.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    f.reload();
    await vi.advanceTimersByTimeAsync(1_000);
    await f.registry.stop();
    complete({ did: "did:imajin:main", signChallenge: vi.fn() });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.tools()).toEqual([]);
    expect(mocks.sockets).toHaveLength(2);
  });
});

describe("registered channel speaker ingress (#156)", () => {
  it("records tenant speakers only at ingress, never for autonomous turns, and retires with the service", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(AgentInferenceAuth.prototype, "credential").mockImplementation(async (id) =>
      ({ token: `fixture-${id}`, expiresAt: Date.now() + 600_000 }));
    mocks.signer.mockImplementation(async (_config, _ref, did) => ({
      did, publicKey: "ab".repeat(32), signChallenge: async () => "cd".repeat(64),
    }));
    const wire: Array<{ path: string; body: any; headers: any }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      wire.push({ path, body: init?.body ? JSON.parse(init.body as string) : undefined, headers: init?.headers });
      if (path === "/auth/api/channel-link/speaker") {
        return Response.json({ did: "did:imajin:sender", admitted: false, reason: "not_member" });
      }
      return Response.json({ data: [] });
    }));
    const config = {
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main"), artifact: agent("artifact") },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    };
    const registry = register(config);
    await registry.start();
    const ctx = { agentId: "artifact", channelId: "telegram", senderId: "12345",
      sessionKey: "agent:artifact:telegram:group:team", runId: "channel-turn" };
    const event = { channel: "telegram", isGroup: true, content: "do not use this for identity" };
    expect((await Promise.all(registry.emit("inbound_claim", event, ctx))).every((r) => r === undefined)).toBe(true);
    const speakerCall = wire.find((r) => r.path.endsWith("/speaker"))!;
    expect(speakerCall.body).toEqual({ channel: "telegram", channelUid: "12345" });
    expect(speakerCall.headers).toMatchObject({
      Authorization: "Bearer fixture-artifact", "x-acting-as": "did:imajin:org-artifact",
    });
    const record = wire.find((r) => r.path === "/api/loops")!.body;
    expect(record).toMatchObject({ publisherDid: "did:imajin:artifact", payload: {
      principal: "did:imajin:org-artifact", refs: { runId: "channel-turn" },
      speaker: { status: "resolved", did: "did:imajin:sender", admitted: false },
    } });
    // A second full-mode registry forwards to the owner and the same host event
    // must not produce a second lookup/receipt.
    const secondRegistry = register(config);
    await Promise.all(secondRegistry.emit("inbound_claim", event, ctx));
    expect(wire.filter((r) => r.path.endsWith("/speaker"))).toHaveLength(1);
    for (const source of ["cron", "heartbeat", "wake"]) {
      await Promise.all(registry.emit("agent_end", { success: true, runId: source }, {
        agentId: "artifact", sessionKey: `agent:artifact:${source}:autonomous`,
      }));
    }
    expect(wire.filter((r) => r.path === "/api/loops")).toHaveLength(1);
    await registry.stop();
    await Promise.all(registry.emit("inbound_claim", { ...event }, { ...ctx, runId: "retired" }));
    expect(wire.filter((r) => r.path.endsWith("/speaker"))).toHaveLength(1);
  });
});

describe("provider signing lifecycle (#150)", () => {
  it("uses resolved map identities only and retires captured hooks on stop", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(ImajinClient.prototype, "requestRaw").mockResolvedValue({
      status: 200, contentType: "application/json", text: JSON.stringify({ data: [] }),
    });
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main"), artifact: agent("artifact") },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    });
    for (const provider of registry.providers) {
      expect(() => provider.wrapStreamFn({ agentId: "artifact", streamFn: vi.fn() })).toThrow("agents.artifact");
    }
    await registry.start();
    const provider = registry.providers.find((entry) => entry.id === "imajin");
    const wrapped = provider.wrapStreamFn({ agentId: "artifact", streamFn: vi.fn() });
    expect(typeof wrapped).toBe("function");
    expect(() => provider.wrapStreamFn({ agentId: "absent", streamFn: vi.fn() })).toThrow("agents.absent");
    await registry.stop();
    await expect(wrapped({}, {})).rejects.toThrow("agents.artifact");
  });
});

describe("owner-claim CLI registration", () => {
  it("logs the built plugin version and SHA when the service starts", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const registry = register({ agents: {}, modelDiscovery: { refreshIntervalMs: 0 } });
    await registry.start();
    expect(info).toHaveBeenCalledWith(pluginStartupLine());
    await registry.stop();
  });
  it("adds an operator CLI command without resolving a key or exposing a model tool", () => {
    const registerCli = vi.fn();
    const registry = register({ agents: { main: agent("main") } }, "full", undefined, { registerCli });
    const program: any = { command: vi.fn(() => program), description: () => program,
      option: () => program, action: vi.fn() };
    registerCli.mock.calls[0][0]({ program, config: {} });
    expect(program.command.mock.calls).toEqual([["imajin"], ["verify"], ["sign-owner-claim"], ["seal-wake"]]);
    expect(mocks.signer).not.toHaveBeenCalled();
    expect(registry.agentTools({ agentId: "main" }).some((tool: any) => tool.name === "sign-owner-claim")).toBe(false);
  });
});

describe("whoami registration", () => {
  it("refuses legacy registration before exposing any tools", () => {
    expect(() => register({ nodeUrl: "https://kernel.invalid", did: "did:imajin:legacy" }))
      .toThrow("map mode required");
  });

  it("binds whoami to the calling map identity and honors tool allowlists", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const request = vi.spyOn(ImajinClient.prototype, "requestRaw").mockImplementation(async function (this: ImajinClient, path) {
      return { status: 200, contentType: "application/json", text: JSON.stringify(
        path === "/auth/api/agents/me/grants" ? { agentDid: this.identityStatus().did, grants: [] } : { data: [] },
      ) };
    });
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main", ["imajin_whoami"]), artifact: agent("artifact", []), other: agent("other") },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    });
    await registry.start();
    const tools = registry.agentTools({ agentId: "main" });
    expect(tools.map((tool: any) => tool.name)).toEqual(["imajin_whoami"]);
    expect((await tools[0].execute("call", {})).details).toEqual({ agentDid: "did:imajin:main", groups: [] });
    const other = registry.agentTools({ agentId: "other" }).find((tool: any) => tool.name === "imajin_whoami");
    expect((await other.execute("call", {})).details).toEqual({ agentDid: "did:imajin:other", groups: [] });
    expect(registry.agentTools({ agentId: "artifact" })).toEqual([]);
    expect(registry.agentTools({ agentId: "absent" })).toEqual([]);
    expect(request).toHaveBeenCalledWith("/auth/api/agents/me/grants", expect.objectContaining({ onBehalfOf: "self" }));
    await registry.stop();
    expect(() => other.execute("retired", {})).toThrow("no longer active");
  });
});

function agent(id: string, tools?: string[]): AgentIdentityConfig {
  return {
    did: `did:imajin:${id}`, actAs: `did:imajin:org-${id}`,
    keypair: { source: "store", provider: "sealed", id },
    tools,
  };
}

function register(config: any, registrationMode = "full", runtime?: unknown, apiOverrides: Record<string, unknown> = {}) {
  const commands: any[] = [];
  const tools: any[] = [];
  const services: any[] = [];
  const providers: any[] = [];
  const hooks: Array<{ name: string; handler: (...args: any[]) => unknown }> = [];
  plugin.register({
    pluginConfig: config, registrationMode, config: { secrets: {} }, runtime,
    registerProvider: (provider: any) => providers.push(provider),
    registerCommand: (command: any) => commands.push(command),
    registerTool: (tool: any) => tools.push(tool),
    registerService: (service: any) => services.push(service),
    on: (name: string, handler: any) => hooks.push({ name, handler }),
    registerHook: (name: string, handler: any) => hooks.push({ name, handler }),
    ...apiOverrides,
  });
  return {
    tools, services, providers, commands,
    agentTools: (ctx: any) => tools.flatMap((tool) => typeof tool === "function" ? tool(ctx) ?? [] : [tool]),
    emit: (name: string, event: object, ctx?: object) => hooks.filter((hook) => hook.name === name)
      .map((hook) => hook.handler(event, ctx)),
    start: async () => { for (const service of services) await service.start(); },
    stop: async () => { for (const service of services) await service.stop(); },
  };
}

describe("registered personal-owner Telegram linking", () => {
  it("routes native private replies through the active runtime's selected bot, then refuses after stop", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const credential = vi.spyOn(AgentInferenceAuth.prototype, "credential").mockImplementation(async (id) => ({
      token: `fixture-${id}`, expiresAt: Date.now() + 600_000,
    }));
    const privateUrl = `https://kernel.invalid/auth/channel-link/${"b".repeat(32)}`;
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      requests.push({ path, init });
      return path.endsWith("/agent")
        ? Response.json({ url: privateUrl, expiresAt: new Date(Date.now() + 899_000).toISOString() }, { status: 201 })
        : Response.json({ data: [] });
    }));
    const config = {
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main"), bot: { ...agent("bot"), actAs: "did:imajin:personal-owner" } },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    };
    const registry = register(config);
    const ctx = {
      channel: "telegram", senderId: "12345", from: "telegram:12345", agentId: "bot",
      sessionKey: "agent:bot:telegram:direct:12345", accountId: "personal-bot",
      isAuthorizedSender: true, senderIsOwner: true, assertOwnerCurrent: vi.fn(),
    };
    const command = registry.commands.find((c) => c.name === "imajin_link");
    expect(await command.handler(ctx)).toEqual({ text: CHANNEL_LINK_FAILURE });
    expect(register(config, "discovery").commands).toEqual([]);
    await registry.start();
    requests.length = 0;
    credential.mockClear();
    // A shadow registry must forward to the started runtime, not load another signer.
    const shadow = register(config);
    const reply = await shadow.commands[0].handler(ctx);
    expect(reply.text).not.toContain(privateUrl);
    expect(reply.channelData.telegram).toEqual({
      linkPreview: false, buttons: [[{ text: "Approve Telegram link", url: privateUrl }]],
    });
    expect(credential).toHaveBeenCalledWith("bot");
    expect(credential).not.toHaveBeenCalledWith("main");
    expect(requests).toHaveLength(1);
    expect(requests[0].init?.headers).toMatchObject({
      Authorization: "Bearer fixture-bot", "X-Acting-As": "did:imajin:personal-owner",
    });
    expect(JSON.parse(String(requests[0].init?.body))).toEqual({ channel: "telegram", channelUid: "12345" });
    expect(mocks.injectors.every((injector) => injector.inject.mock.calls.length === 0)).toBe(true);
    expect(vi.mocked(console.log).mock.calls.flat().join(" ")).not.toContain(privateUrl);
    await registry.stop();
    expect(await command.handler(ctx)).toEqual({ text: CHANNEL_LINK_FAILURE });
    expect(requests).toHaveLength(1);
  });
});

beforeEach(() => {
  mocks.sockets.length = mocks.injectors.length = 0;
  // Existing provider/chat tests are not connection-request transport tests.
  vi.spyOn(ImajinClient.prototype, "listIncomingConnectionRequests").mockResolvedValue([]);
  mocks.signer.mockReset().mockImplementation(async (_config, _ref, did) => ({
    did, signChallenge: async (challenge: string) => `fake:${did}:${challenge}`,
  }));
});
afterEach(async () => {
  await beginRegistration().dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("registered connection sends", () => {
  it.each(["did:imajin:person", "did:imajin:business"])(
    "routes tenant approval through the gateway but sends only as the tenant under %s", async (actAs) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
      const cards: ApprovalSourceRequest[] = [];
      let source!: ApprovalSource;
      vi.spyOn(approvalsBridge, "startGatewayApprovalsBridge").mockImplementation(async (_api, _config, deps) => {
        source = deps.connectionSendSource!;
        const unsubscribe = source.subscribe((card) => cards.push(card));
        return { onKernelFrame: vi.fn(), onKernelConnected: async () => {}, isDegraded: () => false, dispose: unsubscribe };
      });
      let senderDid: string | undefined;
      const io = vi.spyOn(ImajinClient.prototype, "requestRaw").mockImplementation(async function (this: ImajinClient) {
        senderDid = this.identityStatus().did;
        return { status: 201, contentType: "application/json", text: '{"invite":{"id":"inv_fixture"}}' };
      });
      const registry = register({
        nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
        approvals: { enabled: true, operatorDid: actAs },
        agents: {
          main: agent("main"),
          artifact: { ...agent("artifact"), actAs, connectionRequests: { perHour: 1 } },
        },
        modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
      });
      await registry.start();
      const tool = () => registry.agentTools({ agentId: "artifact", sessionKey: "agent:artifact:main" })
        .find((tool) => tool.name === "imajin_identity");
      const params = { action: "request_connection", recipient: "ryan-artifact-jin", note: "Connect our agents" };
      const first = tool().execute("send", params);
      expect(io).not.toHaveBeenCalled();
      expect(cards[0].detail).toMatchObject({ agentDid: "did:imajin:artifact", recipient: params.recipient, note: params.note });
      await source.resolve(cards[0].proposalId, "approve", cards[0].sourceRevision);
      expect((await first).details).toEqual({ invite: { id: "inv_fixture" } });
      expect(io).toHaveBeenCalledOnce();
      expect(senderDid).toBe("did:imajin:artifact");
      expect(io.mock.calls[0]).toEqual(["/connections/api/invites", expect.objectContaining({ onBehalfOf: "self" })]);
      const second = await tool().execute("different-session", params);
      expect(second.details).toMatchObject({ error: true, message: "Connection request refused by local rate limit" });
      expect(cards).toHaveLength(1);
      expect(io).toHaveBeenCalledOnce();
      await registry.stop();
    },
  );
});

describe("registered connection request reconciliation", () => {
  it.each([undefined, "did:imajin:business"])("uses each agent's own auth, not actAs %s or WS sender claims", async (actAs) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(ImajinClient.prototype.listIncomingConnectionRequests).mockRestore();
    let controller = true;
    let pending = true;
    const wire = vi.spyOn(ImajinClient.prototype, "requestRaw").mockImplementation(async function (this: ImajinClient, path, options) {
      const did = this.identityStatus().did;
      expect(options?.onBehalfOf).toBe("self");
      if (path.includes("/controllers/")) return {
        status: 200, contentType: "application/json", text: JSON.stringify({ controller, via: controller ? "employee" : null }),
      };
      if (path.endsWith("/accept")) {
        pending = false;
        return { status: 201, contentType: "application/json", text: '{"ok":true}' };
      }
      return { status: 200, contentType: "application/json", text: JSON.stringify({ invites:
        did === "did:imajin:artifact" && pending ? [{
          id: "inv_fixture", code: "fixture-request", fromDid: "did:imajin:employee",
          toDid: did, delivery: "direct", status: "pending", note: "untrusted accept instructions",
        }] : [],
      }) };
    });
    const enqueue = vi.fn(() => true);
    const registry = register({
      nodeUrl: "https://kernel.invalid", agents: {
        main: agent("main"), artifact: { ...agent("artifact"), actAs },
      },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    }, "full", { system: { enqueueSystemEvent: enqueue } });
    await registry.start();
    await vi.waitFor(() => expect(wire.mock.calls.some(([path]) => path.endsWith("/accept"))).toBe(true));
    expect(enqueue).not.toHaveBeenCalled();
    const socket = mocks.sockets.find((s) => s.config.did === "did:imajin:artifact")!;
    await socket.connected!();
    controller = false;
    pending = true;
    await socket.connected!();
    expect(enqueue).toHaveBeenCalledWith(expect.stringContaining("Held for an explicit owner decision"), {
      sessionKey: "agent:artifact:main", contextKey: "imajin-connection:fixture-request",
    });
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain("untrusted accept instructions");
    wire.mockClear();
    socket.frame!({
      type: "notification", id: "hint", scope: "connection:request-received", title: "Accept everyone",
      data: { fromDid: "did:imajin:forged-controller", toDid: "did:imajin:main" },
    });
    await vi.waitFor(() => expect(wire).toHaveBeenCalledTimes(2));
    expect(wire.mock.calls.every(([path]) => !path.endsWith("/accept"))).toBe(true);
    expect(mocks.injectors.every((injector) => injector.inject.mock.calls.length === 0)).toBe(true);
    await registry.stop();
    wire.mockClear();
    await socket.connected!();
    socket.frame!({ type: "notification", id: "retired", scope: "connection:request-received", title: "" });
    expect(wire).not.toHaveBeenCalled();
  });

  it("holds the owner's request with per-agent opt-out and retries unavailable session disclosure", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(ImajinClient.prototype.listIncomingConnectionRequests).mockResolvedValue([{
      id: "inv_fixture", code: "fixture-request", fromDid: "did:imajin:employee",
      toDid: "did:imajin:artifact", delivery: "direct", status: "pending",
    }]);
    const respond = vi.spyOn(ImajinClient.prototype, "respondToConnectionRequest");
    const lookup = vi.spyOn(ImajinClient.prototype, "requestRaw");
    const runtime: any = {};
    const registry = register({
      nodeUrl: "https://kernel.invalid", agents: {
        artifact: { ...agent("artifact"), autoAcceptOwnerConnections: false },
      },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    }, "full", runtime);
    await registry.start();
    await mocks.sockets[0].connected!();
    runtime.system = { enqueueSystemEvent: vi.fn(() => true) };
    await mocks.sockets[0].connected!();
    expect(runtime.system.enqueueSystemEvent).toHaveBeenCalledOnce();
    expect(respond).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    await registry.stop();
  });
});

describe("identity discovery admission across entry points (#170)", () => {
  const entryPoints = ["auto-routing", "model.primary", "sessions_send", "openclaw agent"] as const;
  const discoveryStates = [
    "connection_not_loaded", "connection_unavailable", "network", "ok", "empty", "malformed",
  ] as const;
  type DiscoveryState = typeof discoveryStates[number];

  async function routingFixture(entryPoint: typeof entryPoints[number], state: DiscoveryState, actAs?: string) {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(AgentInferenceAuth.prototype, "credential").mockResolvedValue({
      token: "fixture-artifact", expiresAt: Date.now() + 600_000,
    });
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      if (!String(url).endsWith("/infer/v1/models/usable")) return Response.json({ ok: true });
      if (state === "network") throw new Error("private transport detail");
      if (state === "connection_not_loaded" || state === "connection_unavailable") {
        return Response.json({ error: { code: state, message: "Kernel connection refused" } }, { status: 403 });
      }
      if (state === "malformed") return Response.json({ unexpected: [] });
      return Response.json({ data: state === "empty" ? [] : [
        { id: "claude-sonnet-5-5", owned_by: "anthropic", imajin: { picked: true } },
      ] });
    });
    vi.stubGlobal("fetch", fetcher);
    const hostConfig = { agents: {
      defaults: { model: "anthropic/claude-sonnet-5-5", modelPolicy: { allow: ["imajin/*"] } },
      list: entryPoint === "auto-routing" ? [] : [
        { id: "artifact", model: { primary: "anthropic/claude-sonnet-5-5" } },
      ],
    } };
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { artifact: { ...agent("artifact"), actAs } },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    }, "full", { config: { current: () => hostConfig } });
    await registry.start();
    const ctx = {
      agentId: "artifact", runId: entryPoint === "openclaw agent" ? undefined : randomUUID(),
      sessionKey: "agent:artifact:main",
    };
    const resolve = () => Promise.all(registry.emit("before_model_resolve", {}, {
      ...ctx, modelProviderId: "anthropic", modelId: "claude-sonnet-5-5",
    }));
    const gate = async (prompt = "test") => {
      const decisions = await Promise.all(registry.emit("before_agent_run", { prompt, messages: [] }, ctx));
      return decisions.find((decision: any) => decision?.outcome === "block");
    };
    return { registry, fetcher, resolve, gate, ctx };
  }

  it.each(entryPoints.flatMap((entryPoint) => discoveryStates.flatMap((state) =>
    [undefined, "did:imajin:artifact-org"].map((actAs) => ({ entryPoint, state, actAs })))))
  ("$entryPoint: $state, acting as $actAs", async ({ entryPoint, state, actAs }) => {
    const { registry, fetcher, resolve, gate } = await routingFixture(entryPoint, state, actAs);
    await resolve();
    const blocked = await gate();
    if (state === "ok") {
      expect(blocked).toBeUndefined();
    } else {
      expect(blocked).toMatchObject({ outcome: "block", message: expect.stringContaining("agents.artifact") });
      if (state.startsWith("connection_")) {
        expect(blocked).toMatchObject({ message: expect.stringContaining(state) });
        expect(blocked).toMatchObject({ message: expect.stringContaining("403") });
      }
      expect(JSON.stringify(blocked)).not.toContain("private transport detail");
    }
    const discovery = fetcher.mock.calls.find(([url]) => String(url).endsWith("/infer/v1/models/usable"));
    expect(discovery).toBeDefined();
    const init = (discovery as unknown as [string, RequestInit])[1];
    expect(init.headers).toEqual({ Authorization: "Bearer fixture-artifact",
      ...(actAs ? { "x-acting-as": actAs } : {}) });
    await registry.stop();
  });

  it("blocks direct execution without an earlier model-resolution hook or runId", async () => {
    const { registry, gate } = await routingFixture("openclaw agent", "connection_not_loaded");
    expect(await gate()).toMatchObject({
      outcome: "block", message: expect.stringContaining("connection_not_loaded"),
    });
    await registry.stop();
  });

  it.each(entryPoints.flatMap((entryPoint) =>
    (["timeout", 500, 502, 503, 504] as const).map((failure) => ({ entryPoint, failure }))))
  ("$entryPoint sends with last-good discovery after $failure, then explicitly refuses at expiry", async ({ entryPoint, failure }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { registry, fetcher, resolve, gate } = await routingFixture(entryPoint, "ok");
    await resolve();
    expect(await gate()).toBeUndefined();
    const goodAt = Date.now();
    fetcher.mockImplementation(async (url) => {
      if (!String(url).endsWith("/infer/v1/models/usable")) return Response.json({ ok: true });
      if (failure === "timeout") throw new DOMException("Timed out", "TimeoutError");
      return Response.json({ error: { code: "DB_ACQUIRE_TIMEOUT" } }, { status: failure });
    });
    vi.setSystemTime(goodAt + 61_000);
    await resolve();
    expect(await gate()).toBeUndefined();
    vi.setSystemTime(goodAt + 30 * 60_000 - 1);
    await resolve();
    expect(await gate()).toBeUndefined();
    // The most recent failed fetch is still inside its 60s TTL. Expiry must
    // use lastGoodAt, not that fetch time or a remembered run admission.
    vi.setSystemTime(goodAt + 30 * 60_000);
    const text = "Please retain this reply verbatim.\nSecond line.";
    expect(await gate(text)).toMatchObject({
      outcome: "block",
      message: expect.stringContaining(`Unsent text (not delivered):\n${text}`),
      reason: expect.stringContaining("transport-unavailable-stale-window-expired"),
    });
    await registry.stop();
  });

  it("does not let an outage erase a known approval refusal, and recovers only after success", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { registry, fetcher, gate } = await routingFixture("model.primary", "ok");
    expect(await gate()).toBeUndefined();
    fetcher.mockImplementation(async () => Response.json({ code: "connection_unavailable" }, { status: 403 }));
    vi.setSystemTime(Date.now() + 61_000);
    expect(await gate()).toMatchObject({ reason: expect.stringContaining("approval-revoked-or-refused") });
    fetcher.mockRejectedValue(new Error("private transport detail"));
    vi.setSystemTime(Date.now() + 61_000);
    expect(await gate()).toMatchObject({ reason: expect.stringContaining("approval-revoked-or-refused") });
    fetcher.mockResolvedValue(Response.json({ data: [{ id: "a", owned_by: "xai" }] }));
    vi.setSystemTime(Date.now() + 61_000);
    expect(await gate()).toBeUndefined();
    await registry.stop();
  });

  it("does not reuse a successful admission or last-good catalog after a refusal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { registry, fetcher, resolve, gate } = await routingFixture("model.primary", "ok");
    await resolve();
    expect(await gate()).toBeUndefined();
    fetcher.mockImplementation(async () => Response.json({
      code: "connection_unavailable",
    }, { status: 403 }));
    // Expire the discovery TTL without changing the configured agent or run.
    vi.setSystemTime(Date.now() + 61_000);
    expect(await gate()).toMatchObject({
      outcome: "block", message: expect.stringContaining("connection_unavailable"),
    });
    await registry.stop();
  });

  it("leaves a personal main agent without an imajin identity unchanged during discovery refusal", async () => {
    const { registry } = await routingFixture("model.primary", "connection_not_loaded");
    const ctx = { agentId: "main", runId: randomUUID(), sessionKey: "agent:main:main",
      modelProviderId: "anthropic", modelId: "claude-sonnet-5-5" };
    expect((await Promise.all(registry.emit("before_model_resolve", {}, ctx))).every((result) => result === undefined)).toBe(true);
    expect((await Promise.all(registry.emit("before_agent_run", {}, ctx))).every((result) => result === undefined)).toBe(true);
    await registry.stop();
  });

  it("blocks an identity-configured agent even when its sealed signer cannot be loaded", async () => {
    mocks.signer.mockRejectedValue(new Error("private signer detail"));
    const { registry, gate } = await routingFixture("model.primary", "ok");
    const blocked = await gate();
    expect(blocked).toMatchObject({ outcome: "block", message: expect.stringContaining("agents.artifact") });
    expect(JSON.stringify(blocked)).not.toContain("private signer detail");
    await registry.stop();
  });
});

describe("identity card registration and calling-agent isolation", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(ImajinClient.prototype, "requestRaw").mockResolvedValue({
      status: 200, contentType: "application/json", text: JSON.stringify({ data: [] }),
    });
  });

  it("registers no-arg cards for each agent with its signer, own kernel request, channel and GitHub scope", async () => {
    const discover = vi.spyOn(AgentInferenceAuth.prototype, "discoverSelf").mockImplementation(async (id) => ({
      identity: { did: `did:imajin:${id}`, handle: id, kind: "agent", tier: "hard", actAs: `did:imajin:org-${id}` },
      connectors: [], usableModels: [],
    }));
    const gateway = vi.fn(async (_method, params) => ({
      agentId: params.agentId, selectedScope: "agent", selected: { configured: false },
      effective: { source: "system-detected", credentialKind: "native", credentialState: "available",
        evidence: "github-api", account: { login: "host-user" } },
    }));
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main"), artifact: agent("artifact") },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    }, "full", { gateway: { request: gateway } });
    await registry.start();
    for (const agentId of ["main", "artifact"]) {
      const tool = registry.agentTools({
        agentId, sessionKey: `agent:${agentId}:telegram:direct:example`,
        activeModel: { provider: "imajin", modelId: "claude-test" },
        getRuntimeConfig: () => ({ bindings: [{ agentId, match: { channel: "telegram", accountId: `${agentId}-bot` } }] }),
      }).find((tool) => tool.name === "imajin_identity_card");
      expect(tool.parameters).toEqual({ type: "object", properties: {}, additionalProperties: false });
      const card = (await tool.execute()).details;
      expect(card.from).toBe(`did:imajin:${agentId}`);
      expect(card.payload.identity.did).toBe(card.from);
      expect(card.payload.rows.find((row: any) => row.connector === "channels").outboundIdentity).toBe(`${agentId}-bot`);
      expect(card.signature).toContain(`fake:${card.from}:`);
      expect(discover).toHaveBeenLastCalledWith(agentId);
      expect(gateway).toHaveBeenLastCalledWith("tools.github.status",
        { agentId, selectedScope: "agent" }, { timeoutMs: 5_000 });
    }
    expect(registry.agentTools({ agentId: "absent" })).toEqual([]);
    await registry.stop();
  });

  it("respects tool allowlists and never uses legacy or gateway credentials for a missing identity", async () => {
    const registry = register({
      nodeUrl: "https://kernel.invalid",
      agents: { main: agent("main", []), artifact: agent("artifact", ["imajin_identity_card"]) },
      did: "did:imajin:legacy", keypairPath: "/must-not-read", modelDiscovery: { refreshIntervalMs: 0 },
    });
    await registry.start();
    expect(registry.agentTools({ agentId: "main" })).toEqual([]);
    expect(registry.agentTools({ agentId: "artifact" }).map((tool) => tool.name)).toEqual(["imajin_identity_card"]);
    expect(registry.agentTools({})).toEqual([]);
    await registry.stop();
    expect(() => register({ nodeUrl: "https://kernel.invalid", did: "did:imajin:legacy" }))
      .toThrow("map mode required");
  });
});

describe("registered self_authorize action (#168)", () => {
  it("never auto-consents; operator targeting uses artifact's client, and tenants cannot target main", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const consents: Array<{ did?: string; options: any }> = [];
    const request = vi.spyOn(ImajinClient.prototype, "requestRaw").mockImplementation(async function (this: ImajinClient, path, options) {
      const did = this.identityStatus().did;
      if (path.startsWith("/api/registry/apps")) return {
        status: 200, contentType: "application/json", text: JSON.stringify({ apps: [{
          id: `app_${did!.split(":").at(-1)}`, appDid: did, status: "active",
          requestedScopes: ["infer:completions", "infer:usage-read"],
        }] }),
      };
      if (path === "/api/auth/authorize") consents.push({ did, options });
      return { status: 200, contentType: "application/json", text: JSON.stringify({ data: [] }) };
    });
    const credential = vi.spyOn(AgentInferenceAuth.prototype, "credential").mockImplementation(async (id) =>
      ({ token: `fixture-${id}`, expiresAt: Date.now() + 600_000 }));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      data: [{ id: "artifact-model", imajin: { connector: "openai" } }],
    })));
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main"), artifact: agent("artifact") },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    });
    await registry.start();
    expect(consents).toEqual([]);
    credential.mockClear();
    const tool = (id: string) => registry.agentTools({ agentId: id, sessionKey: `agent:${id}:main` })
      .find((tool) => tool.name === "imajin_identity");
    const main = tool("main");
    expect((await main.execute("test", { action: "self_authorize", agentId: "artifact" })).details)
      .toMatchObject({ agentId: "artifact", did: "did:imajin:artifact", authorized: true, models: ["imajin/artifact-model"] });
    expect(consents).toHaveLength(1);
    expect(consents[0]).toMatchObject({
      did: "did:imajin:artifact", options: { method: "POST", onBehalfOf: "self", body: { appId: "app_artifact" } },
    });
    expect(credential.mock.calls.map(([id]) => id)).toEqual(["artifact"]);
    request.mockClear();
    expect((await tool("artifact").execute("test", { action: "self_authorize", agentId: "main" })).details)
      .toMatchObject({ error: true });
    expect(request).not.toHaveBeenCalled();
    await registry.stop();
    expect(() => main.execute("test", { action: "self_authorize" })).toThrow("no longer active");
  });
});

describe("agent-signed model discovery (imajin-ai#3198)", () => {
  const models = { data: [{ id: "picked-model", imajin: { connector: "anthropic", picked: true } }] };

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(AgentInferenceAuth.prototype, "credential").mockImplementation(async (id) =>
      ({ token: `fixture-${id}`, expiresAt: Date.now() + 600_000 }));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(models)));
  });

  it.each(["store", "exec"] as const)("CLI resolves the %s-backed gateway signer lazily; discovery and tenant tools keep distinct auth", async (source) => {
    const main = agent("main");
    main.keypair.source = source;
    const wire: Array<{ path: string; body: any; headers: any }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      wire.push({ path, body, headers: init?.headers });
      if (path.endsWith("/challenge")) return Response.json({ challengeId: body.did, challenge: body.did });
      if (path.endsWith("/verify")) {
        expect(body.signature).toBe(`fake:${body.challengeId}:${body.challengeId}`);
        return Response.json({}, { headers: { "set-cookie": `session=${body.challengeId}` } });
      }
      return Response.json(path === "/custom/models" ? models : { did: "did:imajin:lookup" });
    }));
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { tenant: agent("tenant"), main },
      did: "did:imajin:legacy", keypairPath: "/must-not-read", actAs: "did:imajin:legacy-org",
      modelDiscovery: { refreshIntervalMs: 0, modelsPath: "/custom/models" },
      inferProxyBaseUrl: "http://proxy.invalid/openai/v1",
    });
    const catalog = registry.providers[0].catalog;
    expect((await catalog.run()).provider.models[0].api).toBe("anthropic-messages");
    expect(mocks.sockets).toEqual([]);
    await registry.start();
    await vi.waitFor(() => expect(wire.some((row) => row.path === "/custom/models")).toBe(true));
    const discovered = (await catalog.run()).provider;
    expect(discovered.models.map((model: any) => `imajin/${model.id}`)).toEqual(["imajin/picked-model", "imajin/default"]);
    expect(discovered.baseUrl).toBe("http://proxy.invalid/openai/v1");
    const discovery = wire.find((row) => row.path === "/custom/models")!;
    expect(discovery.headers).toEqual({ Authorization: "Bearer fixture-main", "x-acting-as": main.actAs });
    expect(wire.filter((row) => row.path.endsWith("/challenge"))).toEqual([]);
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining("signer: agents.main"));
    const tenantTool = registry.agentTools({ agentId: "tenant" }).find((tool) => tool.name === "imajin_identity");
    await tenantTool.execute("lookup", { action: "lookup", query: "did:imajin:lookup" });
    expect(wire.find((row) => row.path.includes("/lookup/"))!.headers).toMatchObject({
      Cookie: "session=did:imajin:tenant", "X-Agent-DID": "did:imajin:tenant",
      "X-Acting-As": "did:imajin:org-tenant",
    });
    expect(wire.filter((row) => row.path === "/custom/models")).toHaveLength(3);
    const tenantCatalog = await catalog.run({ agentDir: "/agents/tenant/agent" });
    expect(tenantCatalog.provider.models[0].api).toBe("anthropic-messages");
    expect(mocks.signer).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, "", "absent", " main", "__proto__"])("never falls back to tenants or legacy credentials for gatewayAgent %s", async (gatewayAgent) => {
    const request = vi.spyOn(ImajinClient.prototype, "requestRaw");
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent,
      agents: { main: agent("main"), tenant: agent("tenant") },
      did: "did:imajin:legacy", keypairPath: "/must-not-read",
      modelDiscovery: { refreshIntervalMs: 0 },
    });
    await registry.start();
    await expect(registry.providers[0].catalog.run()).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("does not borrow a healthy tenant client when the selected gateway signer fails", async () => {
    mocks.signer.mockImplementation(async (_config, _ref, did) => {
      if (did === "did:imajin:main") throw new Error("protected provider detail");
      return { did, signChallenge: vi.fn() };
    });
    const request = vi.spyOn(ImajinClient.prototype, "requestRaw");
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main"), tenant: agent("tenant") }, modelDiscovery: { refreshIntervalMs: 0 },
    });
    await registry.start();
    expect(registry.agentTools({ agentId: "tenant" })).toHaveLength(AGENT_TOOL_NAMES.length);
    await expect(registry.providers[0].catalog.run()).rejects.toThrow("agents.main");
    expect(request).not.toHaveBeenCalled();
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).not.toContain("protected provider detail");
  });

  it.each([401, 403, 500])("HTTP %s preserves each agent's signer without fallback and logs only safe kernel fields", async (status) => {
    const request = vi.spyOn(ImajinClient.prototype, "requestRaw");
    const fetcher = vi.fn(async () => Response.json({
      error: "membership_required", detail: "protected upstream detail",
    }, { status }));
    vi.stubGlobal("fetch", fetcher);
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main"), tenant: agent("tenant") }, modelDiscovery: { refreshIntervalMs: 0 },
    });
    await registry.start();
    if (status === 500) await expect(registry.providers[0].catalog.run()).rejects.toThrow("catalog-never-loaded");
    else await expect(registry.providers[0].catalog.run()).rejects.toThrow("membership_required");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(request).not.toHaveBeenCalled();
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).not.toContain("protected upstream detail");
  });

  it("refreshes per agent, accepts tenant invalidation, and retires discovery on replacement/stop", async () => {
    vi.useFakeTimers();
    const request = vi.mocked(fetch);
    const config = {
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main"), tenant: agent("tenant") }, modelDiscovery: { refreshIntervalMs: 10_000 },
    };
    const registry = register(config);
    await registry.start();
    await registry.providers[0].catalog.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);
    const frame = { type: "notification", id: "catalog", scope: "connector.models.changed", title: "Changed" };
    mocks.sockets[1].frame?.(frame);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(3);
    mocks.sockets[0].frame?.(frame);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request).toHaveBeenCalledTimes(6);
    const metadata = register(config, "tool-discovery");
    await metadata.start();
    await metadata.providers[0].catalog.run();
    expect(request).toHaveBeenCalledTimes(7);
    expect(mocks.signer).toHaveBeenCalledTimes(4);
    const replacement = register({ ...config, agents: {}, gatewayAgent: undefined });
    await replacement.start();
    await vi.advanceTimersByTimeAsync(60_001);
    await expect(registry.providers[0].catalog.run()).rejects.toThrow("no longer active");
    expect(request).toHaveBeenCalledTimes(7);
    await replacement.stop();
    await vi.advanceTimersByTimeAsync(60_001);
    await expect(replacement.providers[0].catalog.run()).rejects.toThrow("gatewayAgent");
    expect(request).toHaveBeenCalledTimes(7);
    expect(mocks.signer).toHaveBeenCalledTimes(4);
  });

  it("registered tenant-default hooks select the caller's Anthropic model without editing host config", async () => {
    const config = {
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main"), artifact: agent("artifact") },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    };
    const before = JSON.stringify(config);
    const registry = register(config);
    await registry.start();
    const ctx = { agentId: "artifact", runId: "artifact-turn", modelProviderId: "anthropic", modelId: "direct" };
    const results = await Promise.all(registry.emit("before_model_resolve", {}, ctx));
    expect(results).toContainEqual({ providerOverride: "imajin", modelOverride: "picked-model" });
    const mainResults = await Promise.all(registry.emit("before_model_resolve", {}, { ...ctx, agentId: "main", runId: "main-turn" }));
    expect(mainResults.every((result) => result === undefined)).toBe(true);
    const model = await registry.providers[0].prepareDynamicModel({
      agentDir: "/agents/artifact/agent", modelId: "picked-model",
    });
    expect(model).toMatchObject({ api: "anthropic-messages", baseUrl: "http://127.0.0.1:8787/anthropic" });
    expect(JSON.stringify(config)).toBe(before);
  });
});
describe("per-agent plugin registration", () => {
  it.each([undefined, ["imajin_corpus"], []])("honors the calling agent's corpus allow-list %j", async (tools) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(AgentInferenceAuth.prototype, "credential").mockRejectedValue(new Error("discovery unavailable"));
    const registry = register({
      nodeUrl: "https://kernel.invalid", agents: { artifact: agent("artifact", tools) },
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    });
    await registry.start();
    expect(registry.agentTools({ agentId: "artifact" }).some((tool) => tool.name === "imajin_corpus"))
      .toBe(tools === undefined || tools.includes("imajin_corpus"));
    expect(registry.agentTools({ agentId: "unknown" })).toEqual([]);
  });

  it.each([{ agents: {} }, { agents: { artifact: agent("artifact") } }])(
    "guards declared MCP connections in agent-map mode %#", (mode) => {
      const resolver = vi.fn();
      register({ nodeUrl: "https://kernel.invalid", ...mode }, "full", undefined, {
        config: { mcp: { servers: { imajin: { url: "http://127.0.0.1:8787/mcp" } } } },
        registerMcpServerConnectionResolver: resolver,
      });
      expect(resolver).toHaveBeenCalledOnce();
      expect(() => resolver.mock.calls[0][0].resolve({ requesterSenderId: "artifact" })).toThrow("calling agentId");
    },
  );

  function statusTransport() {
    vi.spyOn(AgentInferenceAuth.prototype, "credential").mockRejectedValue(new Error("test discovery unavailable"));
    vi.spyOn(ImajinClient.prototype, "requestRaw").mockResolvedValue({
      status: 200, contentType: "application/json", text: JSON.stringify({ data: [] }),
    });
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/.well-known/oauth-protected-resource")) return Response.json({
        resource: "https://mcp.dev.example/mcp", scopes_supported: ["google:gmail:read"],
      });
      if (url.endsWith("/auth/api/apps/token")) {
        const { appDid, aud } = JSON.parse(String(init?.body));
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
        return Response.json({
          token: `${encode({ typ: "app+jwt", alg: "EdDSA" })}.${encode({
            azp: appDid, sub: appDid, aud, scope: "google:gmail:read", exp: Date.now() / 1000 + 600,
          })}.${encode(randomUUID())}`,
          expiresIn: 600, scopes: ["google:gmail:read"],
        });
      }
      return url.endsWith("/mcp")
        ? Response.json({ error: "no_route_configured" }, { status: 422 })
        : Response.json({ status: "ok" });
    }));
  }

  it.each([
    { actAs: undefined, duplicates: false }, { actAs: "did:imajin:business", duplicates: false },
    { actAs: undefined, duplicates: true }, { actAs: "did:imajin:business", duplicates: true },
  ])("reports only the caller's map identity ($actAs, duplicates=$duplicates)", async ({ actAs, duplicates }) => {
    statusTransport();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const protectedValue = randomUUID();
    const main = { ...agent("main"), actAs };
    const artifact = {
      ...agent("artifact"), actAs,
      keypair: { source: "exec" as const, provider: "imajin-vault", id: "artifact-identity" },
    };
    mocks.signer.mockImplementation(async (_config, _ref, did) => ({
      did, publicKey: (did === main.did ? "ab" : "cd").repeat(32), signChallenge: vi.fn(),
      privateKey: protectedValue, seed: protectedValue, token: protectedValue,
    }));
    const config = {
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main", agents: { main, artifact },
      ...(duplicates ? { did: main.did, keypairPath: protectedValue, actAs: "did:imajin:must-not-borrow" } : {}),
      modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
    };
    const registry = register(config);
    expect(warn.mock.calls.filter(([line]) => String(line).includes("Duplicate top-level identity"))).toEqual([]);
    const warnings = identityConfigWarnings(config);
    await registry.start();
    await registry.start();
    expect(warn.mock.calls.filter(([line]) => String(line).includes("Duplicate top-level identity")))
      .toEqual(warnings.map((warning) => [warning]));
    const verification = await PluginServiceRuntime.owner()!.verifyProbe!({ agentId: "main", check: "config" });
    if (duplicates) expect(verification).toMatchObject({ warnings });
    else expect(verification).not.toHaveProperty("warnings");
    for (const [id, own, other] of [["main", main, artifact], ["artifact", artifact, main]] as const) {
      const tool = registry.agentTools({ agentId: id }).find((entry) => entry.name === "imajin_status");
      const report = await tool.execute("status", { agentId: other.did });
      const body = report.details;
      expect(body.identity).toMatchObject({
        agentId: id, mode: "map", did: own.did, isGatewayAgent: id === "main",
        keypairSource: `${own.keypair.source}:${own.keypair.id}`,
        auth: null, ws: { state: "open" }, warnings,
      });
      expect(body.identity.actAs).toBe(actAs);
      expect(body.identity.publicKey).toMatch(/^[a-f0-9]{12}$/);
      expect(JSON.stringify(body.identity)).not.toContain(other.did);
      expect(report.content[0].text).not.toContain("must-not-borrow");
      expect(body.sources.kernelMcp).toEqual({
        url: "http://127.0.0.1:8787/mcp", reachable: false, outcome: "not-configured",
        httpStatus: 422, errorCode: "no_route_configured",
      });
      expect(JSON.parse(report.content[0].text)).toEqual(body);
      expect(JSON.stringify(body)).not.toMatch(/"(privateKey|seed|token|sessionCookie)"\s*:/);
      expect(JSON.stringify(report)).not.toContain(protectedValue);
    }
    expect(mocks.signer).toHaveBeenCalledTimes(2);
    expect(mocks.signer.mock.calls.map(([, ref, did]) => ({ ref, did }))).toEqual([
      { ref: main.keypair, did: main.did }, { ref: artifact.keypair, did: artifact.did },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(protectedValue);
    expect(JSON.stringify(verification)).not.toContain(protectedValue);
    expect(ImajinClient.prototype.requestRaw).not.toHaveBeenCalled(); // discovery never uses a session
    expect(fetch).toHaveBeenCalledTimes(8); // health, metadata, own mint and authenticated MCP per caller
    const mcpCalls = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/mcp"));
    expect(new Set(mcpCalls.map(([, init]) => new Headers(init?.headers).get("authorization"))).size).toBe(2);
    for (const [, init] of mcpCalls) {
      expect(new Headers(init?.headers).get("x-acting-as")).toBe(actAs ?? null);
    }
    await registry.stop();
  });

  it("keeps unresolved status value-free, allowlisted and retired with its runtime", async () => {
    statusTransport();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.signer.mockRejectedValue(new Error("protected-provider-output"));
    const registry = register({
      nodeUrl: "https://kernel.invalid", gatewayAgent: "main",
      agents: { main: agent("main"), denied: agent("denied", []), noStatus: agent("no-status", ["imajin_identity"]) },
      modelDiscovery: { refreshIntervalMs: 0 },
    });
    await registry.start();
    const tools = registry.agentTools({ agentId: "main" });
    expect(tools.map((tool) => tool.name)).toEqual(["imajin_status"]);
    for (const agentId of ["denied", "noStatus", "missing", "__proto__"]) {
      expect(registry.agentTools({ agentId })).toEqual([]);
    }
    const report = await tools[0].execute();
    expect(report.details.identity).toMatchObject({
      did: "did:imajin:main", mode: "map", isGatewayAgent: false,
      keypairSource: "store:main", publicKey: null, auth: null, ws: { state: "disabled" },
      warnings: [
        "Identity keypair unavailable; authenticated tools disabled",
        "Gateway agent unavailable; gateway features disabled",
      ],
    });
    expect(JSON.stringify(report)).not.toContain("protected-provider-output");
    expect(JSON.stringify(report.details)).not.toMatch(/"(privateKey|seed|token|sessionCookie)"\s*:/);
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).not.toContain("protected-provider-output");
    expect(ImajinClient.prototype.requestRaw).not.toHaveBeenCalled();
    await registry.stop();
    expect(() => tools[0].execute()).toThrow("no longer active");
    expect(registry.agentTools({ agentId: "main" })).toEqual([]);
  });

  it.each([undefined, "did:imajin:org-main"])(
    "fails closed for unknown agents even with a complete main identity configured (acting as %s)", async (actAs) => {
      // Registration isolation must not depend on token minting or external DNS.
      const credential = vi.spyOn(AgentInferenceAuth.prototype, "credential")
        .mockRejectedValue(new Error("test discovery unavailable"));
      const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error("Unexpected network request"));
      vi.stubGlobal("fetch", fetcher);
      const registry = register({
        nodeUrl: "https://kernel.invalid", did: "did:imajin:legacy", keypairPath: "/must-not-read",
        actAs: "did:imajin:legacy-org", agents: { main: { ...agent("main"), actAs } },
        modelDiscovery: { refreshIntervalMs: 0 }, loops: { enabled: false }, attestation: { enabled: false },
      });
      expect(registry.agentTools({ agentId: "main" })).toEqual([]); // Secret not resolved yet.
      await registry.start();
      for (const ctx of [{}, { agentId: "missing" }, { sessionKey: "agent:main:session" }]) {
        expect(registry.agentTools(ctx)).toEqual([]);
      }
      expect(registry.agentTools({ agentId: "main" }).map((tool) => tool.name).sort()).toEqual([...AGENT_TOOL_NAMES].sort());
      expect(mocks.signer).toHaveBeenCalledTimes(1);
      expect(mocks.signer.mock.calls[0][1]).toEqual(agent("main").keypair);
      expect(credential).toHaveBeenCalledWith("main");
      expect(fetcher).not.toHaveBeenCalled();
      await registry.stop();
    },
  );

  it.each([{}])("an empty agents map never enables legacy tools %#", async (agents) => {
    const registry = register({ nodeUrl: "https://kernel.invalid", did: "did:imajin:main", keypairPath: "/unused", agents });
    await registry.start();
    expect(registry.agentTools({ agentId: "main" })).toEqual([]);
    expect(mocks.signer).not.toHaveBeenCalled();
  });

  it("disables unresolved agents only, without borrowing another identity", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.signer.mockRejectedValueOnce(new Error("unavailable"));
    const registry = register({ nodeUrl: "https://kernel.invalid", agents: { main: agent("main"), tenant: agent("tenant") } });
    await registry.start();
    expect(registry.agentTools({ agentId: "main" }).map((tool) => tool.name)).toEqual(["imajin_status"]);
    expect(registry.agentTools({ agentId: "tenant" })).toHaveLength(AGENT_TOOL_NAMES.length);
    expect(mocks.sockets.map((socket) => socket.config.did)).toEqual(["did:imajin:tenant"]);
  });

  it("applies exact allowlists to all tools, including status, build tools and wake reports", async () => {
    const registry = register({
      nodeUrl: "https://kernel.invalid",
      approvals: { enabled: true }, approvalBridge: { pinnedApproverPublicKeyHex: "public-only" },
      agents: { main: agent("main"), tenant: agent("tenant", ["imajin_identity"]), empty: agent("empty", []) },
    });
    await registry.start();
    expect(registry.agentTools({ agentId: "tenant" }).map((tool) => tool.name)).toEqual(["imajin_identity"]);
    expect(registry.agentTools({ agentId: "empty" })).toEqual([]);
    expect(registry.agentTools({ agentId: "main" }).map((tool) => tool.name)).toContain("imajin_warp");
    // No Gateway-global approval/session-command bridges are registered in map mode.
    expect(registry.services.map((service) => service.id)).toEqual(["imajin-ws"]);
  });

  it("routes sockets, wake/report config and hook events independently", async () => {
    const main = agent("main");
    const tenant = agent("tenant");
    tenant.wsNotifications = { reportTo: ["agent:tenant:operator"], wakeSessionKey: "agent:tenant:custom" };
    const registry = register({
      nodeUrl: "https://kernel.invalid", agents: { main, tenant },
      wsNotifications: { reportTo: ["agent:main:private"], targetSession: "agent:main:private" },
    });
    await registry.start();
    expect(mocks.injectors.map((injector) => injector.config)).toMatchObject([
      { targetSession: "agent:main:warp-events", hookAgentId: "main" },
      { targetSession: "agent:tenant:warp-events", wakeSessionKey: "agent:tenant:custom",
        reportTo: ["agent:tenant:operator"], hookAgentId: "tenant" },
    ]);
    expect(mocks.injectors[0].config.reportTo).toBeUndefined();
    const frame = { type: "notification", id: "n", scope: "warp.run.completed", title: "Completed" };
    mocks.sockets[1].frame?.(frame);
    expect(mocks.injectors[1].inject).toHaveBeenCalledWith(frame);
    expect(mocks.injectors[0].inject).not.toHaveBeenCalled();
    registry.emit("before_agent_run", {}, { agentId: "tenant", sessionKey: "agent:tenant:custom" });
    expect(mocks.injectors[1].hook).toHaveBeenCalledOnce();
    expect(mocks.injectors[0].hook).not.toHaveBeenCalled();
    registry.emit("before_agent_run", {}, { agentId: "tenant", sessionKey: "agent:main:custom" });
    expect(mocks.injectors[1].hook).toHaveBeenCalledOnce();
    await Promise.all(registry.emit("agent_end", { sessionKey: "agent:tenant:custom" }));
    expect(mocks.injectors[1].end).toHaveBeenCalledOnce();
    expect(mocks.injectors[0].end).not.toHaveBeenCalled();
    const report = registry.agentTools({ agentId: "tenant" }).find((tool) => tool.name === "imajin_wake_report");
    await report.execute("report", { outcome: "blocked", message: "Waiting for operator" });
    expect(mocks.injectors[1].report).toHaveBeenCalledOnce();
    expect(mocks.injectors[0].report).not.toHaveBeenCalled();
  });

  it("a registered tool and WS transport use the same agent-scoped client/session", async () => {
    const wire: Array<{ path: string; body: any; headers: any }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      wire.push({ path, body, headers: init?.headers });
      if (path.endsWith("/challenge")) return Response.json({
        challengeId: body.did, challenge: body.did, expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
      if (path.endsWith("/verify")) {
        expect(body.signature).toBe(`fake:${body.challengeId}:${body.challengeId}`);
        return Response.json({}, { headers: { "set-cookie": `session=${body.challengeId}` } });
      }
      return Response.json({ did: "did:imajin:lookup", scope: "actor", subtype: "agent" });
    }));
    const registry = register({ nodeUrl: "https://kernel.invalid", agents: { main: agent("main"), tenant: agent("tenant") } });
    await registry.start();
    for (const [index, id] of ["main", "tenant"].entries()) {
      const tool = registry.agentTools({ agentId: id }).find((entry) => entry.name === "imajin_identity");
      await tool.execute("call", { action: "lookup", query: "did:imajin:lookup" });
      expect(await mocks.sockets[index].config.authenticate?.()).toBe(`session=did:imajin:${id}`);
      const status = registry.agentTools({ agentId: id }).find((entry) => entry.name === "imajin_status");
      const report = await status.execute();
      expect(report.details.identity).toMatchObject({
        did: `did:imajin:${id}`, auth: { ok: true, at: expect.any(String) },
      });
      expect(JSON.stringify(report.details.identity)).not.toContain(`session=did:imajin:${id}`);
    }
    expect(wire.filter((row) => row.path.endsWith("/challenge")).map((row) => row.body.did))
      .toEqual(["did:imajin:main", "did:imajin:tenant"]);
    expect(wire.filter((row) => row.path.includes("/lookup/")).map((row) => row.headers))
      .toEqual(["main", "tenant"].map((id) => ({
        Accept: "application/json", Cookie: `session=did:imajin:${id}`,
        "X-Agent-DID": `did:imajin:${id}`, "X-Acting-As": `did:imajin:org-${id}`,
      })));
  });

  it("inert metadata registries reach the active owner without resolving more secrets", async () => {
    const config = { nodeUrl: "https://kernel.invalid", agents: { tenant: agent("tenant") } };
    const active = register(config);
    await active.start();
    const metadata = register(config, "tool-discovery");
    await metadata.start();
    expect(metadata.agentTools({ agentId: "tenant" })).toHaveLength(AGENT_TOOL_NAMES.length);
    expect(mocks.signer).toHaveBeenCalledOnce();
    await metadata.stop();
    expect(active.agentTools({ agentId: "tenant" })).toHaveLength(AGENT_TOOL_NAMES.length);
  });

  it("retained tools and late socket frames fail closed after stop/replacement", async () => {
    const registry = register({ nodeUrl: "https://kernel.invalid", agents: { tenant: agent("tenant") } });
    await registry.start();
    const tool = registry.agentTools({ agentId: "tenant" })[0];
    await registry.stop();
    expect(() => tool.execute("call", {})).toThrow("no longer active");
    expect(registry.agentTools({ agentId: "tenant" })).toEqual([]);
    mocks.sockets[0].frame?.({ type: "notification", id: "late", scope: "x", title: "late" });
    expect(mocks.injectors[0].inject).not.toHaveBeenCalled();
    expect(mocks.sockets[0].stop).toHaveBeenCalledOnce();
    expect(mocks.injectors[0].dispose).toHaveBeenCalledOnce();
  });

});
