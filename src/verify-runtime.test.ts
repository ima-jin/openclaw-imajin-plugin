import { afterEach, describe, expect, it, vi } from "vitest";
import { createVerifyRuntime, registerVerifyGateway, verifyConfiguration, type VerifyRuntimeDeps } from "./verify-runtime.js";
import { AGENT_TOOL_NAMES, type AgentIdentity } from "./agent-identities.js";
import { createImajinDefaultRouter } from "./imajin-default-routing.js";
import { ImajinCatalogCache } from "./imajin-provider.js";
import { PluginServiceRuntime } from "./plugin-service-runtime.js";
import { createChannelSpeakerResolver } from "./channel-speaker.js";
import { createChannelLinkHandler } from "./channel-link.js";
import { identityConfigWarnings } from "./identity-config-warnings.js";

function fixture(actAs?: string) {
  const identity = { config: {
    did: "did:imajin:agent", actAs, autoAcceptOwnerConnections: true,
    keypair: { source: "store", provider: "sealed", id: "agent" },
    wsNotifications: { directSend: { target: "12345" }, hookToken: "inert-test-only" },
  }, client: { invalidateAuthentication: vi.fn(), authenticatedCookie: vi.fn(async () => "unused") } } as unknown as AgentIdentity;
  const host: any = {
    plugins: { entries: { imajin: { config: { approvals: { operatorDid: "did:imajin:owner" } } } } },
    channels: { telegram: { dmPolicy: "allowlist", allowFrom: ["12345"] } },
    hooks: { enabled: true, allowRequestSessionKey: true, allowedSessionKeyPrefixes: ["agent:main:warp-events:"] },
    agents: { defaults: { model: { primary: "imajin/default" }, modelPolicy: { allow: ["imajin/*"] } } },
  };
  const cache = new ImajinCatalogCache(async () => ({ data: [{ id: "picked", imajin: { picked: true } }] }),
    60_000, Date.now, { info: vi.fn(), warn: vi.fn() });
  const router = createImajinDefaultRouter({ cache, cacheForAgent: async () => cache, hasIdentity: () => true,
    gatewayAgent: "main", getConfig: () => host, baseUrl: "http://127.0.0.1:8787", probe: vi.fn(async () => ({ ok: true })) });
  const deps: VerifyRuntimeDeps = {
    api: { runtime: { config: { current: () => host } } }, getConfig: () => host,
    getIdentity: vi.fn((id) => id === "main" ? identity : undefined),
    socket: vi.fn(() => ({ state: "open", ...(actAs ? { actAs: { did: actAs, state: "registered" as const } } : {}) })),
    tools: vi.fn(() => AGENT_TOOL_NAMES.map((name) => ({ name }))), router,
    catalog: vi.fn(async () => ({ data: [{ id: "picked", imajin: { contextWindow: 200_000, maxOutputTokens: 8192 } }] })),
    resolveSpeaker: vi.fn(async (_id, account) => ({ account, status: "resolved" as const, did: "did:imajin:owner", admitted: true, reason: null })),
  };
  return { deps, identity, host, probe: createVerifyRuntime(deps) };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("gateway runtime probes", () => {
  it.each([true, false])("keeps the duplicate warning advisory on passing and failing config checks (%s)", async (valid) => {
    const f = fixture();
    const warnings = identityConfigWarnings({ agents: { main: f.identity.config }, did: f.identity.config.did });
    f.deps.configWarnings = warnings;
    if (!valid) f.identity.config.autoAcceptOwnerConnections = false;
    expect(await f.probe({ agentId: "main", check: "config" })).toMatchObject({
      status: valid ? "PASS" : "FAIL", warnings,
    });
  });
  it("adds no config warnings for a map-only runtime", async () => {
    const f = fixture();
    f.deps.configWarnings = identityConfigWarnings({ agents: { main: f.identity.config } });
    expect(await f.probe({ agentId: "main", check: "config" })).not.toHaveProperty("warnings");
  });
  it("still reports duplication when the selected identity is unresolved, without fallback", async () => {
    const f = fixture();
    const warnings = identityConfigWarnings({ agents: {}, did: "ignored" });
    f.deps.configWarnings = warnings;
    vi.mocked(f.deps.getIdentity).mockReturnValue(undefined);
    expect(await f.probe({ agentId: "main", check: "config" })).toMatchObject({
      status: "FAIL", reason: "Selected agent identity unresolved; no fallback identity", warnings,
    });
    expect(f.identity.client.authenticatedCookie).not.toHaveBeenCalled();
  });
  it.each([undefined, "did:imajin:org"])("ignores legacy top-level auto-accept in context %s", (actAs) => {
    const f = fixture(actAs);
    f.host.plugins.entries.imajin.config.autoAcceptOwnerConnections = false;
    expect(verifyConfiguration(f.host, f.identity, "main").status).toBe("PASS");
    f.identity.config.autoAcceptOwnerConnections = false;
    f.host.plugins.entries.imajin.config.autoAcceptOwnerConnections = true;
    expect(verifyConfiguration(f.host, f.identity, "main").status).toBe("FAIL");
  });
  it("uses accounts.default and rejects ambiguous bindings rather than borrowing another agent's account", () => {
    const f = fixture();
    f.host.channels.telegram = { accounts: {
      default: { dmPolicy: "allowlist", allowFrom: [12345] }, other: { dmPolicy: "open" },
    } };
    f.host.bindings = [{ agentId: "other-agent", match: { channel: "telegram", accountId: "other" } }];
    expect(verifyConfiguration(f.host, f.identity, "main").status).toBe("PASS");
    f.host.bindings = ["default", "other"].map((accountId) => ({ agentId: "main", match: { channel: "telegram", accountId } }));
    expect(verifyConfiguration(f.host, f.identity, "main")).toMatchObject({
      status: "FAIL", reason: expect.stringContaining("Telegram account ambiguous"),
    });
  });
  it.each([false, null, "true", 1])("rejects non-true per-agent auto-accept %j", (value) => {
    const f = fixture();
    f.identity.config.autoAcceptOwnerConnections = value as any;
    expect(verifyConfiguration(f.host, f.identity, "main").status).toBe("FAIL");
  });
  it.each(["single", "default", "binding"])("reads the selected Telegram account allowlist (%s)", (selection) => {
    const f = fixture();
    f.host.channels.telegram = { accounts: { jin: { dmPolicy: "allowlist", allowFrom: [" tg:12345 "] } } };
    if (selection !== "single") f.host.channels.telegram.accounts.other = { dmPolicy: "disabled" };
    if (selection === "default") f.host.channels.telegram.defaultAccount = "jin";
    if (selection === "binding") f.host.bindings = [{ agentId: "main", match: { channel: "telegram", accountId: "jin" } }];
    expect(verifyConfiguration(f.host, f.identity, "main").status).toBe("PASS");
    f.host.channels.telegram.accounts.jin.allowFrom = [];
    expect(verifyConfiguration(f.host, f.identity, "main").status).toBe("FAIL");
  });
  it.each([
    { accounts: { a: {}, b: {} } },
    { defaultAccount: "absent", accounts: { a: {} } },
    { enabled: false, accounts: { a: { enabled: true, dmPolicy: "allowlist", allowFrom: ["12345"] } } },
    { dmPolicy: "allowlist", allowFrom: ["12345"], accounts: { a: { enabled: false } } },
    { dmPolicy: "allowlist", allowFrom: ["12345"], accounts: { a: { dmPolicy: "open" } } },
    { dmPolicy: "allowlist", allowFrom: ["12345"], accounts: { a: { allowFrom: [] } } },
  ])("does not borrow admission from another account or override denial %j", (telegram) => {
    const f = fixture();
    f.host.channels.telegram = telegram;
    expect(verifyConfiguration(f.host, f.identity, "main").status).toBe("FAIL");
  });
  it("matches host root allowlist preservation instead of accepting a wildcard", () => {
    const f = fixture();
    f.host.channels.telegram.accounts = { jin: { allowFrom: ["*"] } };
    expect(verifyConfiguration(f.host, f.identity, "main").status).toBe("PASS");
    f.host.channels.telegram.allowFrom = ["67890"];
    expect(verifyConfiguration(f.host, f.identity, "main").status).toBe("FAIL");
  });
  it.each([undefined, "did:imajin:org"])("config uses the effective principal in personal/org context %s", async (actAs) => {
    const { host, identity } = fixture(actAs);
    expect(verifyConfiguration(host, identity, "main")).toMatchObject({
      status: "PASS", evidence: { principal: actAs ?? "did:imajin:agent", ownerDid: "did:imajin:owner" },
    });
  });
  it.each([
    (f: ReturnType<typeof fixture>) => { f.identity.config.autoAcceptOwnerConnections = false; },
    (f: ReturnType<typeof fixture>) => { f.host.plugins.entries.imajin.config.approvals.operatorDid = ""; },
    (f: ReturnType<typeof fixture>) => { f.identity.config.wsNotifications!.directSend!.target = "-100-group"; },
    (f: ReturnType<typeof fixture>) => { f.host.channels.telegram.allowFrom = []; },
    (f: ReturnType<typeof fixture>) => { f.host.channels.telegram.dmPolicy = "open"; },
    (f: ReturnType<typeof fixture>) => { f.host.hooks.allowRequestSessionKey = false; },
    (f: ReturnType<typeof fixture>) => { f.host.hooks.allowedSessionKeyPrefixes = ["agent:other:warp-events:"]; },
  ])("rejects invalid owner/auto-accept/Telegram/admission configuration", (mutate) => {
    const f = fixture(); mutate(f);
    expect(verifyConfiguration(f.host, f.identity, "main").status).toBe("FAIL");
  });
  it("honors the actual supported auto-accept default", () => {
    const f = fixture();
    delete f.identity.config.autoAcceptOwnerConnections;
    expect(verifyConfiguration(f.host, f.identity, "main").status).toBe("PASS");
  });
  it.each(["", "other", "../main", "__proto__", undefined])("never borrows an identity for %s", async (agentId) => {
    const f = fixture();
    expect((await f.probe({ agentId, check: "channel" })).status).toBe("FAIL");
    expect(f.identity.client.authenticatedCookie).not.toHaveBeenCalled();
  });
  it("performs a fresh challenge-response, not merely a cached auth/status read", async () => {
    const f = fixture();
    expect((await f.probe({ agentId: "main", check: "channel" })).status).toBe("PASS");
    expect(f.identity.client.invalidateAuthentication).toHaveBeenCalledOnce();
    expect(f.identity.client.authenticatedCookie).toHaveBeenCalledOnce();
  });
  it("refuses disconnected channels and refused acting registration", async () => {
    const f = fixture("did:imajin:org");
    vi.mocked(f.deps.socket).mockReturnValue({ state: "open", actAs: { did: "did:imajin:org", state: "refused" } });
    expect((await f.probe({ agentId: "main", check: "channel" })).status).toBe("FAIL");
    vi.mocked(f.deps.socket).mockReturnValue({ state: "closed" });
    expect((await f.probe({ agentId: "main", check: "channel" })).status).toBe("FAIL");
  });
  it("gets tools from the started identity-scoped factory", async () => {
    const f = fixture();
    expect((await f.probe({ agentId: "main", check: "tools" })).status).toBe("PASS");
    vi.mocked(f.deps.tools).mockReturnValue([{ name: "imajin_status" }]);
    expect((await f.probe({ agentId: "main", check: "tools" })).status).toBe("FAIL");
  });
  it("exercises the REAL follows-default resolution and admission, including live policy denial", async () => {
    const f = fixture();
    const resolve = vi.spyOn(f.deps.router, "beforeModelResolve");
    const gate = vi.spyOn(f.deps.router, "beforeAgentRun");
    const end = vi.spyOn(f.deps.router, "onAgentEnd");
    expect((await f.probe({ agentId: "main", check: "default-admission" })).status).toBe("PASS");
    expect(resolve).toHaveBeenCalledWith({}, expect.objectContaining({ modelProviderId: "imajin", modelId: "default", agentId: "main" }));
    expect(gate).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledOnce();
    f.host.agents.defaults.modelPolicy.allow = ["imajin/other"];
    expect(await f.probe({ agentId: "main", check: "default-admission" })).toMatchObject({ status: "FAIL", reason: expect.stringContaining("denied by live policy") });
  });
  it.each([undefined, 0, -1, "200000", 1.5, NaN])("never calls a conservative fallback a real kernel limit (%s)", async (contextWindow) => {
    const f = fixture();
    vi.mocked(f.deps.catalog).mockResolvedValue({ data: [{ id: "picked", imajin: { contextWindow, maxOutputTokens: 8192 } }] });
    expect((await f.probe({ agentId: "main", check: "limits", model: "picked" })).status).toBe("FAIL");
  });
  it("accepts only real positive kernel context/output limits", async () => {
    const f = fixture();
    expect((await f.probe({ agentId: "main", check: "limits", model: "picked" })).status).toBe("PASS");
    expect((await f.probe({ agentId: "main", check: "limits", model: "missing" })).status).toBe("FAIL");
  });
  it("posts a REAL hook request with a derived session and does not deliver a Telegram message", async () => {
    const f = fixture();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ runId: "wake-run" })));
    vi.stubGlobal("fetch", fetcher);
    const result = await f.probe({ agentId: "main", check: "wake" });
    expect(result.status).toBe("PASS");
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:18789/hooks/agent");
    expect(JSON.parse(init.body as string)).toMatchObject({
      agentId: "main", sessionKey: expect.stringMatching(/^agent:main:warp-events:[a-f0-9]{24}$/), deliver: false,
    });
    expect(JSON.stringify(result)).not.toContain("inert-test-only");
  });
  it.each([403, 503])("refused or queued wake is not a pass (HTTP %i)", async (status) => {
    const f = fixture();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ runId: "queued" }), { status })));
    expect((await f.probe({ agentId: "main", check: "wake" })).status).toBe("FAIL");
  });
  it.each([undefined, "did:imajin:org"])("checks the exact owner's channelUid under personal/org context %s", async (actAs) => {
    const f = fixture(actAs);
    expect((await f.probe({ agentId: "main", check: "owner-telegram" })).status).toBe("PASS");
    expect(f.deps.resolveSpeaker).toHaveBeenCalledWith("main", { channel: "telegram", channelUid: "12345" });
  });
  it.each([
    { status: "resolved", did: "did:imajin:owner", admitted: false, reason: "not_member" },
    { status: "resolved", did: "did:imajin:other", admitted: true, reason: null },
    { status: "unresolved", did: null, admitted: false, reason: "forbidden" },
  ])("owner Telegram does not pass a denied, unknown or different owner %j", async (resolution) => {
    const f = fixture();
    vi.mocked(f.deps.resolveSpeaker).mockResolvedValue(resolution as any);
    expect(await f.probe({ agentId: "main", check: "owner-telegram" })).toMatchObject({
      status: "FAIL", reason: expect.stringContaining("/imajin_link"),
    });
  });
  it("verifies personal-owner admission after /imajin_link approval and refuses again on revocation", async () => {
    const f = fixture("did:imajin:owner");
    const now = Date.now();
    let approved = false;
    const auth = { identity: () => f.identity, credential: vi.fn(async () => ({ token: "inert-bot-session", expiresAt: now + 600_000 })) };
    const fetcher = vi.fn(async (url: any) => String(url).endsWith("/agent")
      ? Response.json({ url: `https://kernel.invalid/auth/channel-link/${"a".repeat(32)}`,
        expiresAt: new Date(now + 900_000).toISOString() }, { status: 201 })
      : Response.json(approved ? { did: "did:imajin:owner", admitted: true, reason: null }
        : { did: null, admitted: false, reason: "unknown_sender" }));
    f.deps.resolveSpeaker = createChannelSpeakerResolver("https://kernel.invalid", auth, fetcher);
    const verify = () => createVerifyRuntime(f.deps)({ agentId: "main", check: "owner-telegram" });
    expect(await verify()).toMatchObject({ status: "FAIL", reason: expect.stringContaining("/imajin_link") });
    const link = createChannelLinkHandler("https://kernel.invalid", {
      auth, fetcher, prepareIdentities: async () => {}, isActive: () => true, now: () => now,
    });
    const reply = await link({ channel: "telegram", senderId: "12345", from: "telegram:12345",
      agentId: "main", sessionKey: "agent:main:telegram:direct:12345",
      isAuthorizedSender: true, senderIsOwner: true, assertOwnerCurrent: () => {} });
    expect(reply.channelData?.telegram?.buttons).toHaveLength(1);
    expect((await verify()).status).toBe("FAIL"); // Minting is not approval.
    approved = true;
    expect((await verify()).status).toBe("PASS");
    approved = false;
    expect((await verify()).status).toBe("FAIL");
    expect(fetcher).toHaveBeenCalledWith("https://kernel.invalid/auth/api/channel-link/speaker",
      expect.objectContaining({ body: JSON.stringify({ channel: "telegram", channelUid: "12345" }),
        headers: expect.objectContaining({ "x-acting-as": "did:imajin:owner" }) }));
  });
  it("protects the RPC with operator.admin and sanitizes failures", async () => {
    const api = { registerGatewayMethod: vi.fn() };
    registerVerifyGateway(api);
    expect(api.registerGatewayMethod).toHaveBeenCalledWith("imajin.verify", expect.any(Function), { scope: "operator.admin" });
    vi.spyOn(PluginServiceRuntime, "owner").mockReturnValue({ verifyProbe: async () => { throw new Error("private"); } } as any);
    const respond = vi.fn();
    await api.registerGatewayMethod.mock.calls[0][1]({ params: {}, respond });
    expect(JSON.stringify(respond.mock.calls)).not.toContain("private");
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ status: "FAIL" }));
  });
});
