import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentityCardTool } from "./identity-card.js";
import { channelRows, githubRow, inferenceRow, publicText } from "./identity-card-facts.js";
import { ImajinClient } from "./client.js";
import { publicKeyDid, type AgentIdentity } from "./agent-identities.js";
import { verifyMessage } from "./approval-bridge.js";
import { AgentInferenceAuth, InferenceAuthError } from "./inference-auth.js";
import { delegatedConnectorFixture, delegatedUnavailableFixture } from "./test-fixtures/delegated-connectors.js";
import type { RemoteMcpConnection } from "./remote-mcp.js";
import type { RemoteMcpSnapshot } from "./identity-card-remote-mcp.js";

const proxy = "http://127.0.0.1:8787/openai/v1";
function agent(actAs?: string): AgentIdentity {
  const keys = generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const did = publicKeyDid(publicKey);
  return {
    config: { did, actAs, keypair: { source: "store", provider: "sealed", id: randomUUID() } },
    signer: { did, publicKey, signChallenge: async (value) => sign(null, Buffer.from(value), keys.privateKey).toString("hex") },
    client: new ImajinClient({ nodeUrl: "https://unused.invalid" }),
  };
}

function discovery(identity: AgentIdentity) {
  return {
    identity: { did: identity.config.did, handle: "artifact-jin", kind: "agent", tier: "established",
      actAs: identity.config.actAs ?? null },
    usableModels: [{ id: "claude-test", connector: "anthropic", credentialDid: identity.config.actAs ?? identity.config.did, picked: true }],
    connectors: [{
      provider: "anthropic", family: "anthropic", configured: true, authority: identity.config.actAs ? "org-held" : "own-key",
      billedPrincipal: { did: identity.config.actAs ?? identity.config.did, handle: "artifact" },
      grantStatus: "not-required", selectedModels: ["claude-test"], usableModels: ["claude-test"], usable: true,
    }, {
      provider: "warp", family: "http", configured: true, ownerDid: identity.config.did,
      authority: null, grantStatus: "not-evaluated", usable: null, usableModels: [],
    }],
  };
}

function setup(identity = agent("did:imajin:artifact-org")) {
  const config = {
    agents: { entries: { artifact: { model: { primary: "imajin/default" } } } },
    models: { providers: { imajin: { baseUrl: proxy } } },
    mcp: { servers: { imajin: { url: "http://127.0.0.1:8787/mcp", enabled: true } } },
    bindings: [
      { agentId: "artifact", match: { channel: "telegram", accountId: "artifact-bot" } },
      { agentId: "other", match: { channel: "discord", accountId: "other-account" } },
    ],
  };
  const options = {
    context: { agentId: "artifact", sessionKey: "agent:artifact:telegram:direct:example",
      activeModel: { provider: "imajin", modelId: "default" } },
    getIdentity: vi.fn((): AgentIdentity | undefined => identity),
    discoverSelf: vi.fn(async (): Promise<unknown> => discovery(identity)),
    getConfig: () => config,
    proxyBaseUrl: proxy,
    githubStatus: vi.fn(async (): Promise<unknown> => undefined),
  };
  const call = async (params?: unknown): Promise<any> => (await createIdentityCardTool(options).execute("call", params)).details;
  return { identity, config, options, call };
}

describe("imajin_identity_card", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["connected", "none", "refused", "hung"] as const)("renders remote MCP %s without inventing grants", async state => {
    vi.useFakeTimers();
    const { identity, options } = setup();
    const connections: RemoteMcpConnection[] = [1, 2].map(index => ({
      id: String(index).repeat(48), url: `https://mcp${index}.example.test/mcp`,
      agentDid: identity.config.did, phase: "approved", scopes: ["read"], readScope: "read",
      tools: [{ name: "read_record", readOnlyHint: true }],
    }));
    const remoteMcp = vi.fn(async () => {
      if (state === "refused") throw new Error("fake-private-marker");
      if (state === "hung") return new Promise<never>(() => {});
      return { connections: state === "connected" ? connections : [] };
    });
    const pending = createIdentityCardTool({ ...options, remoteMcp }).execute();
    await vi.advanceTimersByTimeAsync(state === "hung" ? 5_000 : 0);
    const signed = (await pending).details as any;
    const rows = signed.payload.rows.filter((entry: any) => entry.details?.kind === "remote-mcp");
    expect(rows).toHaveLength(state === "connected" ? 2 : 1);
    if (state === "connected") {
      expect(rows.map((entry: any) => entry.details.id)).toEqual(connections.map(entry => entry.id));
      expect(rows[0].details).toMatchObject({ server: connections[0].url, approvedToolCount: 1 });
    } else expect(rows[0].details.status).toBe(state === "none" ? "none" : "unavailable");
    expect(rows[0].details).toMatchObject({ grantStatus: "unavailable", grants: null });
    expect(await verifyMessage(signed, identity.signer.publicKey!)).toBe(true);
    expect(JSON.stringify(signed)).not.toContain("fake-private-marker");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("observes remote grants and refreshes revocation on the next card", async () => {
    const { identity, options } = setup();
    const body: NonNullable<RemoteMcpSnapshot["grants"]> = {
      agentDid: identity.config.did, grants: [{
        grantId: "fake-grant", agentDid: identity.config.did, delegatorDid: "did:imajin:owner",
        onBehalfOf: ["did:imajin:owner"], capabilities: ["remote-mcp:read", "remote-mcp:write", "github:read"],
        audience: { type: "dids", values: ["did:imajin:owner"] }, status: "active", revokedAt: null,
        issuedAt: "2026-01-01T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z", renewable: false,
      }, {
        grantId: "unrelated", agentDid: identity.config.did, delegatorDid: "did:imajin:other",
        onBehalfOf: [], capabilities: ["github:read"], audience: { type: "all" }, status: "active",
        revokedAt: null, issuedAt: "2026-01-01T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z", renewable: false,
      }],
    };
    const remoteMcpGrants = vi.fn(async () => body);
    const tool = createIdentityCardTool({ ...options, remoteMcpGrants });
    for (const status of ["active", "expired", "revoked"] as const) {
      body.grants[0].status = status;
      body.grants[0].revokedAt = status === "revoked" ? "2026-12-25T00:00:00Z" : null;
      const signed = (await tool.execute()).details as any;
      const rows = signed.payload.rows.filter((entry: any) => entry.details?.kind === "remote-mcp");
      expect(rows).toHaveLength(1);
      expect(rows[0].details).toMatchObject({ status: "unavailable", grantStatus: "observed", grants: [{
        grantId: "fake-grant", status, capabilities: ["remote-mcp:read", "remote-mcp:write"],
      }] });
      expect(rows[0].details.grants).toHaveLength(1);
      expect(rows[0].owner).toBeNull();
      expect(await verifyMessage(signed, identity.signer.publicKey!)).toBe(true);
    }
    expect(remoteMcpGrants).toHaveBeenCalledTimes(3);
  });

  it.each(["empty", "refused", "hung"] as const)("handles %s remote grant introspection without losing the card", async state => {
    vi.useFakeTimers();
    const { identity, options } = setup();
    const remoteMcpGrants = async (): Promise<NonNullable<RemoteMcpSnapshot["grants"]>> => {
      if (state === "refused") throw new Error("fake-private-marker");
      if (state === "hung") return new Promise<never>(() => {});
      return { agentDid: identity.config.did, grants: [] };
    };
    const pending = createIdentityCardTool({ ...options, remoteMcpGrants }).execute();
    await vi.advanceTimersByTimeAsync(state === "hung" ? 5_000 : 0);
    const signed = (await pending).details as any;
    const rows = signed.payload.rows.filter((entry: any) => entry.details?.kind === "remote-mcp");
    expect(rows).toHaveLength(1);
    expect(rows[0].details).toMatchObject({
      grantStatus: state === "empty" ? "observed" : "unavailable", grants: state === "empty" ? [] : null,
    });
    expect(JSON.stringify(signed)).not.toContain("fake-private-marker");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, "did:imajin:artifact-org"])("bounds hung discovery but retains GitHub and config facts in context %s", async (actAs) => {
    vi.useFakeTimers();
    const { identity, options, call } = setup(agent(actAs));
    options.discoverSelf.mockImplementation(() => new Promise(() => {}));
    options.githubStatus.mockResolvedValue(githubStatus());
    const pending = call();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(options.githubStatus).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const card = await pending;
    for (const name of ["Imajin kernel", "Warp", "Anthropic"]) {
      expect(card.payload.rows.find((entry: any) => entry.connector === name)).toMatchObject({
        grade: "Unverified", owner: null, outboundIdentity: null,
        reason: "Kernel self-discovery timed out after 20000ms",
      });
    }
    expect(card.payload.rows.find((entry: any) => entry.connector === "GitHub").grade).toBe("Verified when access was granted");
    expect(card.payload.rows.find((entry: any) => entry.connector === "inference").route).toBe("passthrough");
    expect(await verifyMessage(card, identity.signer.publicKey!)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("enforces the whole-tool deadline even when local work consumes part of the probe budget", async () => {
    vi.useFakeTimers();
    const { identity, options, call } = setup();
    const getConfig = options.getConfig;
    options.getConfig = () => {
      vi.advanceTimersByTime(1_000);
      return getConfig();
    };
    options.discoverSelf.mockImplementation(() => new Promise(() => {}));
    options.githubStatus.mockImplementation(() => new Promise(() => {}));
    identity.signer.signChallenge = () => new Promise(() => {});
    const started = Date.now();
    const pending = call();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(await pending).toEqual({ error: "Identity card unavailable" });
    expect(Date.now() - started).toBe(30_000);
    // The already-started signer is independently bounded, even after the outer cap wins.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, "did:imajin:artifact-org"])("bounds an SDK ignoring its timeout without losing kernel facts in context %s", async (actAs) => {
    vi.useFakeTimers();
    const { identity, options, call } = setup(agent(actAs));
    let rejectLate!: (error: Error) => void;
    options.githubStatus.mockImplementation(() => new Promise((_, reject) => { rejectLate = reject; }));
    const pending = call();
    await vi.advanceTimersByTimeAsync(5_000);
    const card = await pending;
    expect(card.payload.identity).toMatchObject({ ...discovery(identity).identity, grade: "Observed live" });
    expect(card.payload.rows.find((entry: any) => entry.connector === "GitHub")).toMatchObject({
      grade: "Unverified", outboundIdentity: null, effective: null,
      reason: expect.stringContaining("GitHub status timed out after 5000ms"),
    });
    expect(card.payload.rows.find((entry: any) => entry.connector === "anthropic").owner).toBe(actAs ?? identity.config.did);
    rejectLate(new Error("late transport failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["absent", "refused", "throws"])("degrades only the GitHub row when its probe is %s", async (kind) => {
    const { options, call } = setup();
    if (kind === "absent") Object.assign(options, { githubStatus: undefined });
    if (kind === "refused") options.githubStatus.mockRejectedValue(new Error(randomUUID()));
    if (kind === "throws") options.githubStatus.mockImplementation(() => { throw new Error(randomUUID()); });
    const card = await call();
    expect(card.payload.identity.grade).toBe("Observed live");
    expect(card.payload.rows.find((entry: any) => entry.connector === "GitHub")).toMatchObject({
      grade: "Unverified", outboundIdentity: null, reason: expect.stringContaining("unavailable"),
    });
  });

  it.each(["mint signer", "mint fetch", "mint body"])("bounds discovery including a hung app-token %s", async (stage) => {
    vi.useFakeTimers();
    const { identity, options, call } = setup();
    const signOriginal = identity.signer.signChallenge;
    if (stage === "mint signer") {
      vi.spyOn(identity.signer, "signChallenge").mockImplementationOnce(() => new Promise(() => {}));
    }
    const fetcher = vi.fn<typeof fetch>(() => stage === "mint body"
      ? Promise.resolve({ ok: true, json: () => new Promise(() => {}) } as unknown as Response)
      : new Promise(() => {}));
    const auth = new AgentInferenceAuth("https://kernel.invalid", () => identity, fetcher);
    options.discoverSelf.mockImplementation(() => auth.discoverSelf("artifact"));
    const pending = call();
    await vi.advanceTimersByTimeAsync(20_000);
    const card = await pending;
    expect(card.payload.identity).toMatchObject({
      grade: "Unverified", reason: "Kernel self-discovery timed out after 20000ms",
    });
    expect(card.payload.rows.find((entry: any) => entry.connector === "inference").grade).toBe("From config");
    expect(await verifyMessage(card, identity.signer.publicKey!)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    identity.signer.signChallenge = signOriginal;
  });

  it("caps a hung card signer at five seconds with the existing unavailable shape", async () => {
    vi.useFakeTimers();
    const { identity, call } = setup();
    identity.signer.signChallenge = () => new Promise(() => {});
    const pending = call();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toEqual({ error: "Identity card unavailable" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("returns within 30 seconds on a channel-less box, including hung signing: %s", async (hungSigning) => {
    vi.useFakeTimers();
    const { identity, config, options, call } = setup();
    config.bindings = [];
    options.context.sessionKey = "agent:artifact:main";
    options.discoverSelf.mockImplementation(() => new Promise(() => {}));
    options.githubStatus.mockImplementation(() => new Promise(() => {}));
    if (hungSigning) identity.signer.signChallenge = () => new Promise(() => {});
    let settled = false;
    const pending = call().then((card) => { settled = true; return card; });
    await vi.advanceTimersByTimeAsync(24_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(hungSigning ? 5_001 : 1);
    const card = await pending;
    if (hungSigning) {
      expect(card).toEqual({ error: "Identity card unavailable" });
    } else {
      expect(card.payload.rows.find((entry: any) => entry.connector === "channels")).toMatchObject({
        configured: false, grade: "Unverified",
      });
      expect(card.payload.rows.find((entry: any) => entry.connector === "GitHub").reason).toContain("timed out");
      expect(await verifyMessage(card, identity.signer.publicKey!)).toBe(true);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears every deadline timer after a healthy card", async () => {
    vi.useFakeTimers();
    const { call } = setup();
    expect((await call()).payload.identity.grade).toBe("Observed live");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, "did:imajin:artifact-org"])("is a no-args agent-signed card in personal/org context %s", async (actAs) => {
    const { identity, options, call } = setup(agent(actAs));
    const card = await call();
    expect(options.discoverSelf).toHaveBeenCalledWith("artifact");
    expect(card).toMatchObject({ from: identity.config.did, type: "agent", payload: {
      kind: "imajin.identity-card", agentId: "artifact",
      identity: { ...discovery(identity).identity, grade: "Observed live" },
    } });
    expect(publicKeyDid(identity.signer.publicKey!)).toBe(card.from);
    expect(await verifyMessage(card, identity.signer.publicKey!)).toBe(true);
    card.payload.identity.handle = "tampered";
    expect(await verifyMessage(card, identity.signer.publicKey!)).toBe(false);
  });

  it("merges every connector and exposes authority, model, route, binding and conservative grades", async () => {
    const { identity, call } = setup();
    const { rows } = (await call()).payload;
    expect(rows.map((entry: any) => entry.connector.toLowerCase())).toEqual([
      "imajin kernel", "inference", "mcp", "github", "channels", "anthropic", "warp", "remote mcp",
    ]);
    for (const entry of rows) {
      for (const field of ["configured", "configScope", "owner", "outboundIdentity", "selectedScope", "effective", "provider", "route", "grade", "reason"]) {
        expect(entry).toHaveProperty(field);
      }
    }
    expect(rows.find((entry: any) => entry.connector === "Imajin kernel")).toMatchObject({
      outboundIdentity: identity.config.did, owner: identity.config.actAs, flagged: false, grade: "Observed live",
    });
    expect(rows.find((entry: any) => entry.connector === "anthropic")).toMatchObject({
      configured: true, configScope: "org", owner: identity.config.actAs, outboundIdentity: null,
      provider: "imajin", route: "passthrough", grade: "Unverified",
      details: { authority: "org-held", grantStatus: "not-required", usableModels: ["claude-test"] },
    });
    expect(rows.find((entry: any) => entry.connector === "inference")).toMatchObject({
      provider: "imajin", route: "passthrough", grade: "From config",
      details: { model: "default", kernelPick: { model: "claude-test", connector: "anthropic", owner: identity.config.actAs } },
    });
    expect(rows.find((entry: any) => entry.connector === "GitHub")).toMatchObject({
      configScope: "host fallback", flagged: true, grade: "Unverified",
      reason: expect.stringContaining("host fallback — not own identity"),
    });
    expect(rows.find((entry: any) => entry.connector === "channels")).toMatchObject({
      outboundIdentity: "artifact-bot", flagged: true, grade: "From config",
    });
    expect(JSON.stringify(rows)).not.toContain("other-account");
    expect(rows.find((entry: any) => entry.connector === "warp")).toMatchObject({
      grade: "Unverified", owner: identity.config.did, details: { usable: null },
    });
  });

  it.each([401, 403, 404, 429, 503])("retains signed gateway rows when kernel returns HTTP %s", async (status) => {
    const { identity, options, call } = setup();
    options.discoverSelf.mockRejectedValue(new InferenceAuthError("artifact", randomUUID(), status));
    const card = await call();
    expect(card.payload.identity).toMatchObject({ did: null, grade: "Unverified" });
    for (const name of ["Imajin kernel", "Warp", "Anthropic"]) {
      expect(card.payload.rows.find((entry: any) => entry.connector === name)).toMatchObject({
        grade: "Unverified", reason: expect.stringContaining(`HTTP ${status}`), details: { status },
      });
    }
    expect(card.payload.rows.find((entry: any) => entry.connector === "channels").configured).toBe(true);
    expect(card.payload.rows.find((entry: any) => entry.connector === "inference").route).toBe("passthrough");
    expect(await verifyMessage(card, identity.signer.publicKey!)).toBe(true);
  });

  it.each([null, [], {}, { identity: {}, connectors: [], usableModels: [] }])("degrades malformed kernel response %# without raw exceptions", async (body) => {
    const { options, call } = setup();
    options.discoverSelf.mockResolvedValue(body);
    const card = await call();
    expect(card.payload.identity.grade).toBe("Unverified");
    expect(card.payload.identity.did).toBeNull();
  });

  it.each(["did", "actAs"])("rejects another agent's kernel %s even under a signed request", async (field) => {
    const { identity, options, call } = setup();
    const body = discovery(identity);
    body.identity = { ...body.identity, [field]: "did:imajin:other" };
    options.discoverSelf.mockResolvedValue(body);
    const card = await call();
    expect(card.payload.identity.grade).toBe("Unverified");
    expect(JSON.stringify(card)).not.toContain("did:imajin:other");
  });

  it.each([null, [], "bad", { agentId: "other" }, { onBehalfOf: "did:imajin:other" }])("rejects arguments %# before auth or reads", async (params) => {
    const { call, options } = setup();
    expect(await call(params)).toEqual({ error: "This tool accepts no arguments" });
    expect(options.discoverSelf).not.toHaveBeenCalled();
  });

  it("rejects missing/wrong signer, absent caller, and a cross-agent session without requests", async () => {
    for (const kind of ["missing", "wrong", "caller", "session"]) {
      const { identity, options, call } = setup();
      if (kind === "missing") options.getIdentity.mockReturnValue(undefined);
      if (kind === "wrong") identity.signer.did = "did:imajin:other";
      if (kind === "caller") options.context.agentId = "";
      if (kind === "session") options.context.sessionKey = "agent:other:main";
      expect(await call()).toEqual({ error: "Calling-agent signing identity unavailable" });
      expect(options.discoverSelf).not.toHaveBeenCalled();
    }
  });

  it("fences a replaced identity and safely contains signer/config/SDK/transport failures", async () => {
    const { options, call } = setup();
    options.getIdentity.mockReturnValueOnce(options.getIdentity()).mockReturnValue(undefined);
    expect(await call()).toEqual({ error: "Calling-agent signing identity changed" });
    const secret = randomUUID();
    for (const failure of ["config", "sign", "sdk", "transport"]) {
      const test = setup();
      if (failure === "config") test.options.getConfig = () => { throw new Error(secret); };
      if (failure === "sign") test.identity.signer.signChallenge = async () => { throw new Error(secret); };
      if (failure === "sdk") test.options.githubStatus.mockRejectedValue(new Error(secret));
      if (failure === "transport") test.options.discoverSelf.mockRejectedValue(new Error(secret));
      expect(JSON.stringify(await test.call())).not.toContain(secret);
    }
  });

  it("never serializes secret values or credential paths from config, kernel, errors or GitHub RPC", async () => {
    const { identity, config, options, call } = setup();
    const secret = randomUUID();
    const path = `/private/${randomUUID()}/credentials.json`;
    Object.assign(config, { token: secret, keypairPath: path, authorization: secret });
    Object.assign(config.models.providers.imajin, { apiKey: secret, headers: { Authorization: secret } });
    Object.assign(config.mcp.servers.imajin, { headers: { Authorization: secret }, credentialPath: path });
    const body = discovery(identity);
    Object.assign(body, { privateKey: secret, token: secret, credentialPath: path });
    Object.assign(body.connectors[0], { token: secret, credential: { path }, headers: { Authorization: secret } });
    options.discoverSelf.mockResolvedValue(body);
    options.githubStatus.mockResolvedValue({
      ...githubStatus(), token: secret, credentialPath: path,
      effective: { ...githubStatus().effective, token: secret, credentialPath: path, verifiedAtMs: secret,
        account: { login: "org-bot", token: secret } },
    });
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}));
    try {
      for (const sdkFails of [false, true]) {
        if (sdkFails) options.githubStatus.mockRejectedValue(new Error(secret));
        const text = JSON.stringify(await call());
        expect(text).not.toContain(secret);
        expect(text).not.toContain(path);
        expect(text).not.toContain("Authorization");
      }
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });

  it.each([undefined, "did:imajin:artifact-org"])("signs grant-time GitHub evidence without forwarding session context %s", async (actAs) => {
    const { identity, options, call } = setup(agent(actAs));
    const status = githubStatus();
    Object.assign(status.effective, { source: "agent-override", verifiedAtMs: 1_790_000_000_000 });
    options.githubStatus.mockResolvedValue(status);
    const card = await call();
    expect(card.payload.rows.find((entry: any) => entry.connector === "GitHub")).toMatchObject({
      owner: "host-user", outboundIdentity: "host-user", configScope: "agent", flagged: true,
      grade: "Verified when access was granted", verifiedAtMs: 1_790_000_000_000,
      reason: expect.stringContaining("not in this call"),
    });
    expect(options.githubStatus.mock.calls).toEqual([["artifact"]]);
    expect(options.discoverSelf.mock.calls).toEqual([["artifact"]]);
    expect(JSON.stringify(card)).not.toContain(options.context.sessionKey);
    expect(await verifyMessage(card, identity.signer.publicKey!)).toBe(true);
    expect(createIdentityCardTool(options).description).toContain("Verified when access was granted");
  });

  it("keeps unrelated direct inference separate from org-held kernel connector mapping", async () => {
    const test = setup();
    test.options.context.activeModel = { provider: "direct", modelId: "external-model" };
    Object.assign(test.config.models.providers, { direct: { baseUrl: "https://provider.invalid" } });
    const { rows } = (await test.call()).payload;
    expect(rows.find((entry: any) => entry.connector === "inference")).toMatchObject({
      provider: "direct", route: "direct", grade: "From config",
    });
    expect(rows.find((entry: any) => entry.connector === "anthropic")).toMatchObject({
      provider: "imajin", route: "passthrough", grade: "Unverified", configScope: "org",
    });
  });

  it("merges known connector metadata without duplicating gateway rows and retains extra connectors", async () => {
    const { identity, options, call } = setup();
    const body = discovery(identity);
    const metadata = body.connectors[1];
    options.discoverSelf.mockResolvedValue({ ...body, connectors: [
      ...body.connectors, { ...metadata, provider: "github" }, { ...metadata, provider: "mcp" },
      { ...metadata, provider: "custom", configured: false },
    ] });
    const { rows } = (await call()).payload;
    for (const name of ["GitHub", "MCP"]) {
      expect(rows.filter((entry: any) => entry.connector.toLowerCase() === name.toLowerCase())).toHaveLength(1);
      expect(rows.find((entry: any) => entry.connector === name).details.kernel).toMatchObject({ configured: true });
    }
    expect(rows.find((entry: any) => entry.connector === "custom")).toMatchObject({ configured: false, grade: "Unverified" });
  });

  it("contains a revoked invocation and replacement during signing without returning a stale card", async () => {
    const test = setup();
    const options = { ...test.options, assertCurrent: vi.fn(() => { throw new Error(randomUUID()); }) };
    expect((await createIdentityCardTool(options).execute()).details).toEqual({ error: "Identity card unavailable" });
    expect(test.options.discoverSelf).not.toHaveBeenCalled();
    const late = setup();
    const signOriginal = late.identity.signer.signChallenge;
    late.identity.signer.signChallenge = async (message) => {
      const signature = await signOriginal(message);
      late.options.getIdentity.mockReturnValue(undefined);
      return signature;
    };
    expect(await late.call()).toEqual({ error: "Calling-agent signing identity changed" });
  });

  it("preserves multiple cards for the same inference provider with distinct authority and owners", async () => {
    const { identity, options, call } = setup();
    const body = discovery(identity);
    options.discoverSelf.mockResolvedValue({ ...body, connectors: [
      ...body.connectors,
      { ...body.connectors[0], authority: "member-grant", billedPrincipal: { did: "did:imajin:second-org" } },
      { ...body.connectors[0], authority: "delegated", billedPrincipal: { did: "did:imajin:personal-owner" } },
    ] });
    const rows = (await call()).payload.rows.filter((entry: any) => entry.connector === "anthropic");
    expect(rows).toHaveLength(3);
    expect(rows.map((entry: any) => [entry.configScope, entry.owner])).toEqual([
      ["org", identity.config.actAs], ["org", "did:imajin:second-org"], ["user", "did:imajin:personal-owner"],
    ]);
  });
});

describe("delegated connector discovery", () => {
  it.each([undefined, "did:imajin:artifact-org"])("appends grants from two grantors without changing own rows in context %s", async (actAs) => {
    const { identity, options, call } = setup(agent(actAs));
    const body = discovery(identity);
    body.connectors.push({ ...body.connectors[1], provider: "github" });
    options.discoverSelf.mockResolvedValue(body);
    const own = (await call()).payload;
    const grants = [
      delegatedConnectorFixture(),
      delegatedConnectorFixture({ grantId: "grant-org-github", grantorDid: "did:imajin:other-org",
        ownerDid: "did:imajin:other-org", slot: "primary", label: "Org GitHub", accountEmail: null }),
    ];
    options.discoverSelf.mockResolvedValue({ ...body, delegatedConnectors: grants,
      delegatedConnectorsStatus: { status: "available" } });
    const card = await call();
    expect(card.payload.delegatedConnectorsStatus).toEqual({ status: "available" });
    expect(card.payload.rows.slice(0, own.rows.length)).toEqual(own.rows);
    expect(card.payload.identity).toEqual(own.identity);
    expect(card.payload.rows.filter((entry: any) => entry.connector.toLowerCase() === "github")).toHaveLength(3);
    const delegated = card.payload.rows.slice(own.rows.length);
    expect(delegated).toHaveLength(2);
    grants.forEach((grant, index) => {
      expect(delegated[index]).toMatchObject({
        connector: "github", provider: "github", owner: grant.ownerDid,
        outboundIdentity: null, effective: null, selectedScope: null, configScope: null, route: null,
        grade: "Unverified", flagged: false,
        details: {
          kind: "delegated", grantId: grant.grantId, grantorDid: grant.grantorDid, ownerDid: grant.ownerDid,
          slot: grant.slot, family: "http", grantedScopes: ["github:read", "github:write"],
          authorizedScopes: ["github:read"], grantStatus: "granted", usable: true, status: "usable",
          configurationStatus: "configured", credentialStatus: "not-probed",
          label: grant.label, accountEmail: grant.accountEmail,
          evidence: { kernel: "Observed live", outboundIdentity: "Unverified" },
        },
      });
    });
    expect(options.discoverSelf).toHaveBeenLastCalledWith("artifact");
    expect(await verifyMessage(card, identity.signer.publicKey!)).toBe(true);
  });

  it.each(["connection_pin_unavailable", "connection_suspended", "connection_pin_conflict",
    "grant_audience_required", "tool_scope_required", "future_unknown_reason"])(
    "preserves denied pinned metadata for %s without a primary fallback", async (code) => {
      const { identity, options, call } = setup();
      const reason = { code, message: "Pinned connection is removed/suspended." };
      const fix = { control: "Members → External connections → Resume service/connection",
        href: "/auth/connectors?provider=github#grants", actingDid: "did:imajin:ryan" };
      options.discoverSelf.mockResolvedValue({ ...discovery(identity),
        delegatedConnectors: [delegatedConnectorFixture({ usable: false, configured: false,
          grantStatus: "denied", configurationStatus: "not-disclosed", authorizedScopes: [], reason, fix })],
        delegatedConnectorsStatus: { status: "available" },
      });
      const delegated = (await call()).payload.rows.filter((entry: any) => entry.details?.kind === "delegated");
      expect(delegated).toHaveLength(1);
      expect(delegated[0]).toMatchObject({
        owner: "did:imajin:ryan", flagged: true, grade: "Unverified", outboundIdentity: null,
        effective: null, reason: reason.message,
        details: { usable: false, status: "denied", slot: "artifact", authorizedScopes: [], reason, fix },
      });
      expect(JSON.stringify(delegated)).not.toContain("primary");
    },
  );

  it.each([undefined, "did:imajin:artifact-org"])("distinguishes unavailable from an empty successful grant list in context %s", async (actAs) => {
    const { identity, options, call } = setup(agent(actAs));
    const body = discovery(identity);
    const own = (await call()).payload.rows;
    for (const status of [{ status: "available" }, delegatedUnavailableFixture]) {
      options.discoverSelf.mockResolvedValue({ ...body, delegatedConnectors: [], delegatedConnectorsStatus: status });
      const card = await call();
      expect(card.payload.delegatedConnectorsStatus).toEqual(status);
      expect(card.payload.rows).toEqual(own);
      expect(card.payload.identity.grade).toBe("Observed live");
      expect(await verifyMessage(card, identity.signer.publicKey!)).toBe(true);
    }
  });

  it("does not retain a grant removed by the kernel on the next card", async () => {
    const { identity, options, call } = setup();
    const body = { ...discovery(identity), delegatedConnectorsStatus: { status: "available" } };
    options.discoverSelf.mockResolvedValue({ ...body, delegatedConnectors: [delegatedConnectorFixture()] });
    expect((await call()).payload.rows.some((entry: any) => entry.details?.grantId === "grant-ryan-github")).toBe(true);
    options.discoverSelf.mockResolvedValue({ ...body, delegatedConnectors: [] });
    const card = await call();
    expect(card.payload.delegatedConnectorsStatus).toEqual({ status: "available" });
    expect(JSON.stringify(card)).not.toContain("grant-ryan-github");
    expect(card.payload.rows.find((entry: any) => entry.connector === "GitHub")).toBeDefined();
  });

  it.each(["did", "actAs"])("discards delegated metadata on a kernel %s context mismatch", async (field) => {
    const { identity, options, call } = setup();
    const body = discovery(identity);
    options.discoverSelf.mockResolvedValue({ ...body, identity: { ...body.identity, [field]: "did:imajin:other" },
      delegatedConnectors: [delegatedConnectorFixture()], delegatedConnectorsStatus: { status: "available" } });
    const card = await call();
    expect(card.payload.identity.grade).toBe("Unverified");
    expect(card.payload).not.toHaveProperty("delegatedConnectorsStatus");
    expect(JSON.stringify(card)).not.toContain("grant-ryan-github");
  });

  it.each([undefined, "did:imajin:artifact-org"])("keeps the older absent-field response unchanged in context %s", async (actAs) => {
    const { call } = setup(agent(actAs));
    const card = await call();
    expect(card.payload).not.toHaveProperty("delegatedConnectorsStatus");
    expect(card.payload.rows.every((entry: any) => entry.details?.kind !== "delegated")).toBe(true);
    expect(card.payload.rows.map((entry: any) => entry.connector)).toEqual([
      "Imajin kernel", "inference", "MCP", "GitHub", "channels", "anthropic", "warp", "remote MCP",
    ]);
  });

  it.each([
    { delegatedConnectors: null },
    { delegatedConnectors: {} },
    { delegatedConnectorsStatus: { status: "available" } },
    { delegatedConnectors: [], delegatedConnectorsStatus: null },
    { delegatedConnectors: [], delegatedConnectorsStatus: {} },
    { delegatedConnectors: [delegatedConnectorFixture()], delegatedConnectorsStatus: delegatedUnavailableFixture },
    { delegatedConnectors: [delegatedConnectorFixture()], delegatedConnectorsStatus: { status: "future-status" } },
  ])("never treats malformed or unavailable optional sections as usable %#", async (section) => {
    const { identity, options, call } = setup();
    const own = (await call()).payload.rows;
    options.discoverSelf.mockResolvedValue({ ...discovery(identity), ...section });
    const card = await call();
    expect(card.payload.delegatedConnectorsStatus.status).toBe("unavailable");
    expect(card.payload.rows).toEqual(own);
  });

  it("accepts an array-only section without inventing slots or treating truthy usability as success", async () => {
    const { identity, options, call } = setup();
    options.discoverSelf.mockResolvedValue({ ...discovery(identity), delegatedConnectors: [
      delegatedConnectorFixture({ slot: undefined, usable: "true", grantedScopes: null, authorizedScopes: [null, "github:read"] }),
      null,
    ] });
    const delegated = (await call()).payload.rows.filter((entry: any) => entry.details?.kind === "delegated");
    expect(delegated[0]).toMatchObject({ flagged: true,
      details: { slot: null, usable: null, status: "unknown", grantedScopes: [], authorizedScopes: ["github:read"] } });
    expect(delegated[1]).toMatchObject({ connector: "unknown connector", owner: null, flagged: true,
      details: { usable: null, status: "unknown" } });
  });

  it.each(["javascript:alert(1)", "//untrusted.invalid/auth", "/auth/\\bad", "/auth/\ninvalid", "x".repeat(2049), null])(
    "omits unsafe fixing links %# while retaining denied evidence", async (href) => {
      const { identity, options, call } = setup();
      options.discoverSelf.mockResolvedValue({ ...discovery(identity), delegatedConnectors: [
        delegatedConnectorFixture({ usable: false, fix: { control: "Grants", href, actingDid: "did:imajin:ryan" } }),
      ] });
      expect((await call()).payload.rows.at(-1).details.fix).toEqual({
        control: "Grants", href: null, actingDid: "did:imajin:ryan",
      });
    },
  );

  it.each([null, 42, "", "x".repeat(2049), "bad\ntext"])("omits malformed public prose %# without upgrading denied rows", async (value) => {
    const { identity, options, call } = setup();
    options.discoverSelf.mockResolvedValue({ ...discovery(identity), delegatedConnectors: [
      delegatedConnectorFixture({ usable: false, label: value, reason: { code: "unknown", message: value },
        fix: { control: value, href: "/auth/agents", actingDid: "did:imajin:ryan" } }),
    ] });
    expect((await call()).payload.rows.at(-1)).toMatchObject({
      flagged: true, details: { usable: false, status: "denied", label: null,
        reason: { code: "unknown", message: null }, fix: { control: null, href: "/auth/agents" } },
    });
  });

  it("projects only public grant fields, including nested reason/fix fields", async () => {
    const { identity, options, call } = setup();
    const privateMarker = randomUUID();
    const privatePath = `/private/${randomUUID()}/credentials.json`;
    const extra = { token: privateMarker, credentialPath: privatePath, vault: { ciphertext: privateMarker } };
    options.discoverSelf.mockResolvedValue({ ...discovery(identity), delegatedConnectors: [
      delegatedConnectorFixture({ ...extra, reason: { code: "unknown", message: "Denied", ...extra },
        fix: { control: "Grants", href: "/auth/agents", actingDid: "did:imajin:ryan", ...extra } }),
    ], delegatedConnectorsStatus: { status: "available", ...extra } });
    const text = JSON.stringify(await call());
    expect(text).not.toContain(privateMarker);
    expect(text).not.toContain(privatePath);
    expect(text).not.toContain("ciphertext");
  });

  it.each(["ownerDid", "agentDid", "actingAs", "provider", "slot"])("rejects a %s selector before discovery", async (field) => {
    const { options, call } = setup();
    expect(createIdentityCardTool(options).parameters).toEqual({ type: "object", properties: {}, additionalProperties: false });
    expect(await call({ [field]: "other" })).toEqual({ error: "This tool accepts no arguments" });
    expect(options.discoverSelf).not.toHaveBeenCalled();
  });
});

function githubStatus() {
  return { agentId: "artifact", selectedScope: "agent", selected: { scope: "agent", configured: false, identity: null },
    effective: {
      source: "system-detected", credentialKind: "native", credentialState: "available", evidence: "github-api",
      account: { login: "host-user" }, gitAuthor: { name: "Host", email: "host@example.invalid" },
      accessExpiresAtMs: null, refreshState: "not_applicable", oauthScopes: ["repo"], repositoryGrants: "unknown",
    } };
}

describe("gateway fact grades", () => {
  it.each([undefined, null, "2026-11-04T20:35:00Z", {}, Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1_790_000_000_000])(
    "projects only a valid numeric grant verification time: %s", (verifiedAtMs) => {
      const status = githubStatus();
      Object.assign(status.effective, { verifiedAtMs });
      const github = githubRow({}, { agentId: "artifact" }, status);
      expect(github.grade).toBe("Verified when access was granted");
      expect(github.verifiedAtMs).toBe(verifiedAtMs === 0 || verifiedAtMs === 1_790_000_000_000 ? verifiedAtMs : null);
    },
  );
  it("grades API evidence at grant time without treating possibly cached verification as observed live", () => {
    expect(githubRow({}, { agentId: "artifact" }, githubStatus())).toMatchObject({
      configScope: "host fallback", selectedScope: "agent", effective: "host fallback",
      outboundIdentity: "host-user", flagged: true, grade: "Verified when access was granted", verifiedAtMs: null,
      reason: expect.stringContaining("host fallback — not own identity; GitHub identity was verified when access was granted, not in this call"),
      details: { selected: { configured: false, identity: null }, effective: {
        account: { login: "host-user" }, gitAuthor: { name: "Host" }, oauthScopes: ["repo"], credentialState: "available",
      } },
    });
  });

  it.each(["stale", "no-api", "unavailable", "revoked", "unbound", "no-account", "unknown-source", "other-agent", "wrong-scope"])("never upgrades unsupported GitHub evidence: %s", (kind) => {
    const status = githubStatus();
    Object.assign(status.effective, { verifiedAtMs: 1_790_000_000_000 });
    if (kind === "stale") Object.assign(status.effective, { stale: true });
    if (kind === "no-api") status.effective.evidence = "none";
    if (kind === "unavailable") status.effective.credentialState = "unavailable";
    if (kind === "revoked") status.effective.credentialState = "revoked";
    if (kind === "unbound") status.effective.source = "none";
    if (kind === "no-account") status.effective.account.login = "";
    if (kind === "unknown-source") status.effective.source = "unknown";
    if (kind === "other-agent") status.agentId = "other";
    if (kind === "wrong-scope") status.selectedScope = "system";
    const github = githubRow({}, { agentId: "artifact" }, status);
    expect(github.grade).toBe("Unverified");
    expect(github.verifiedAtMs).toBeNull();
    expect(github.reason).toBeTruthy();
    if (kind === "other-agent" || kind === "wrong-scope") expect(github.outboundIdentity).toBeNull();
  });

  it("reports agent GitHub config without probing and recognizes a verified agent override", () => {
    const config = { agents: { entries: { artifact: { tools: { github: { profileId: randomUUID() } } } } } };
    expect(githubRow(config, { agentId: "artifact" })).toMatchObject({ configured: true, configScope: "agent", grade: "Unverified" });
    const status = githubStatus();
    status.effective.source = "agent-override";
    status.effective.credentialKind = "managed-oauth";
    expect(githubRow(config, { agentId: "artifact" }, status)).toMatchObject({
      configured: true, configScope: "agent", grade: "Verified when access was granted",
    });
  });

  it.each([
    ["http://127.0.0.1:8787/openai/v1", "passthrough"],
    ["http://127.0.0.1:8787/anthropic", "passthrough"],
    ["https://api.anthropic.com", "direct"],
    ["https://direct.invalid/openai/v1", "direct"],
    ["not a URL", null], ["file:///credentials", null],
  ])("derives %s as %s only from resolved URL", (baseUrl, route) => {
    const config = { models: { providers: { custom: { baseUrl } } } };
    const result = inferenceRow(config, { agentId: "artifact", activeModel: { provider: "custom", modelId: "test-model" } }, proxy);
    expect(result.route).toBe(route);
    expect(result.grade).toBe(route ? "From config" : "Unverified");
    expect(JSON.stringify(result)).not.toContain(baseUrl);
  });

  it("uses inherited defaults but leaves absent config and provider URLs unverified", () => {
    expect(inferenceRow({ agents: { defaults: { model: "anthropic/model" } } }, { agentId: "artifact" }, proxy))
      .toMatchObject({ provider: "anthropic", route: null, grade: "Unverified", configScope: "host fallback" });
    expect(inferenceRow(undefined, {}, proxy).grade).toBe("Unverified");
    expect(channelRows({}, { agentId: "artifact", messageChannel: "telegram" })[0])
      .toMatchObject({ configured: false, grade: "Unverified", details: { currentChannel: "telegram" } });
  });

  it("drops malformed/path public fields and masks recognized credential-shaped strings", () => {
    for (const value of [undefined, null, {}, 1, "", "x".repeat(257), "/private/key", "C:\\private\\key", "bad\nvalue"]) {
      expect(publicText(value)).toBeNull();
    }
    const marker = `ghp_${randomUUID().replaceAll("-", "")}`;
    expect(publicText(marker)).not.toContain(marker);
  });
});
