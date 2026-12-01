import { generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentMcpAuth, MCP_CALLER_BLOCKER, registerMcpCallerGuard } from "./mcp-auth.js";
import { ImajinClient } from "./client.js";
import type { AgentIdentity } from "./agent-identities.js";
import { probeKernelMcp } from "./kernel-mcp.js";
import { createImajinStatusTool } from "./tools.js";
import { ImajinCatalogCache } from "./imajin-provider.js";

const MCP_URL = "http://127.0.0.1:8787/mcp";
const RESOURCE = "https://mcp.dev.example/mcp";
const SCOPE = "google:gmail:read";
const kernel = generateKeyPairSync("ed25519");
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function fixture() {
  const identities = new Map<string, AgentIdentity>();
  const publicKeys = new Map<string, ReturnType<typeof generateKeyPairSync>["publicKey"]>();
  for (const [id, actAs] of [["personal", undefined], ["artifact", "did:imajin:org"]] as const) {
    const pair = generateKeyPairSync("ed25519");
    const did = `did:imajin:${id}`;
    publicKeys.set(did, pair.publicKey);
    identities.set(id, {
      config: { did, actAs, keypair: { source: "store", provider: "sealed", id } },
      signer: { did, signChallenge: async (challenge) => sign(null, Buffer.from(challenge), pair.privateKey).toString("hex") },
      client: new ImajinClient({ nodeUrl: "https://kernel.invalid" }),
    });
  }
  let now = Date.now();
  const mints: Record<string, string>[] = [];
  const calls: Array<{ headers: Headers; body: any; init?: RequestInit }> = [];
  const statuses: Array<{ status: number; error: string }> = [];
  const state = {
    metadata: { resource: RESOURCE, scopes_supported: [SCOPE] } as unknown,
    mintStatus: 200,
    claims: {} as Record<string, unknown>,
    header: {} as Record<string, unknown>,
    scopes: [SCOPE] as unknown,
    expiresIn: 600 as unknown,
    mintHook: undefined as (() => void) | undefined,
  };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.redirect).toBe("error");
    expect(init?.credentials).toBe("omit");
    if (String(url).endsWith("/.well-known/oauth-protected-resource")) return Response.json(state.metadata);
    if (String(url).endsWith("/auth/api/apps/token")) {
      const body = JSON.parse(String(init?.body));
      mints.push(body);
      expect(verify(null, Buffer.from(`${body.appDid}:${body.principalDid}:${body.nonce}:${body.timestamp}`),
        publicKeys.get(body.appDid)!, Buffer.from(body.signature, "hex"))).toBe(true);
      expect(body.principalDid).toBe(body.appDid);
      expect(body.aud).toBe(RESOURCE);
      expect(body).not.toHaveProperty("scope");
      expect(body).not.toHaveProperty("actAs");
      expect(new Headers(init?.headers).get("x-acting-as")).toBeNull();
      const data = `${encode({ typ: "app+jwt", alg: "EdDSA", ...state.header })}.${encode({
        azp: body.appDid, sub: body.appDid, aud: RESOURCE, exp: now / 1000 + 600,
        scope: SCOPE, jti: randomUUID(), ...state.claims,
      })}`;
      const token = `${data}.${sign(null, Buffer.from(data), kernel.privateKey).toString("base64url")}`;
      state.mintHook?.();
      return state.mintStatus === 200
        ? Response.json({ token, expiresIn: state.expiresIn, scopes: state.scopes })
        : Response.json({ error: randomUUID() }, { status: state.mintStatus });
    }
    expect(String(url)).toBe(MCP_URL);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body));
    calls.push({ headers, body, init });
    const status = statuses.shift();
    if (status) return Response.json({ error: status.error }, { status: status.status });
    const token = headers.get("authorization")!.slice(7);
    const [head, claims, signature] = token.split(".");
    expect(verify(null, Buffer.from(`${head}.${claims}`), kernel.publicKey, Buffer.from(signature, "base64url"))).toBe(true);
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: body.method === "initialize"
      ? { serverInfo: { name: "kernel" } }
      : { tools: [{ name: "google_gmail_list_threads" }] } });
  });
  const auth = new AgentMcpAuth("https://kernel.invalid", (id) => identities.get(id), fetcher, () => now);
  const probe = (id?: string) => probeKernelMcp(MCP_URL, { fetchImpl: auth.probeFetch(id, MCP_URL) });
  return { auth, probe, identities, fetcher, mints, calls, statuses, state, advance: (ms: number) => { now += ms; } };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("caller-bound MCP probe", () => {
  it("two agents use distinct signed app tokens, self subjects, MCP audience and only configured selectors", async () => {
    const f = fixture();
    expect((await f.probe("personal")).ok).toBe(true);
    expect((await f.probe("artifact")).ok).toBe(true);
    expect(f.mints).toHaveLength(2);
    const tokens = new Set(f.calls.map(({ headers }) => headers.get("authorization")));
    expect(tokens.size).toBe(2);
    for (const { headers } of f.calls) {
      const claims = JSON.parse(Buffer.from(headers.get("authorization")!.split(".")[1], "base64url").toString());
      expect(claims.sub).toBe(claims.azp);
      expect(claims.aud).toBe(RESOURCE);
      expect(claims.scope).toBe(SCOPE);
      expect(headers.get("x-acting-as")).toBe(claims.azp === "did:imajin:artifact" ? "did:imajin:org" : null);
      for (const name of ["cookie", "x-api-key", "x-acting-for", "x-imajin-app-did"]) expect(headers.has(name)).toBe(false);
    }
  });

  it.each([undefined, "", "__proto__", "absent"])("missing/invalid caller %# fails before any network request", async (id) => {
    const f = fixture();
    expect(await f.probe(id)).toMatchObject({ ok: false, outcome: "auth-error", error: expect.stringContaining("agents.<id>") });
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("the default probe has no credential-free fallback", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect(await probeKernelMcp(MCP_URL)).toMatchObject({ outcome: "auth-error" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["signer", "sealed-ref", "act-as"])("invalid %s fails before network access", async (kind) => {
    const f = fixture();
    const identity = f.identities.get("artifact")!;
    if (kind === "signer") identity.signer.did = "did:imajin:other";
    if (kind === "sealed-ref") identity.config.keypair = { source: "env", provider: "plain", id: "key" } as any;
    if (kind === "act-as") identity.config.actAs = "invalid";
    expect(await f.probe("artifact")).toMatchObject({ outcome: "auth-error" });
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("missing kernel URL cannot mint or fall back to a host credential", async () => {
    const f = fixture();
    const auth = new AgentMcpAuth(undefined, (id) => f.identities.get(id), f.fetcher);
    expect(await probeKernelMcp(MCP_URL, { fetchImpl: auth.probeFetch("artifact", MCP_URL) }))
      .toMatchObject({ outcome: "auth-error" });
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("refreshes one agent after a credential 401 without disturbing the other agent", async () => {
    const f = fixture();
    await Promise.all([f.probe("personal"), f.probe("artifact")]);
    const personal = f.calls[0].headers.get("authorization");
    f.statuses.push({ status: 401, error: "invalid_agent_credential" });
    expect((await f.probe("artifact")).ok).toBe(true);
    expect((await f.probe("personal")).ok).toBe(true);
    expect(f.mints.map((mint) => mint.appDid)).toEqual([
      "did:imajin:personal", "did:imajin:artifact", "did:imajin:artifact",
    ]);
    expect(f.calls.at(-1)!.headers.get("authorization")).toBe(personal);
  });

  it.each([401, 403, 429, 500])("does not refresh or retry non-credential refusal %s", async (status) => {
    const f = fixture();
    f.statuses.push({ status, error: "permission_denied" });
    expect((await f.probe("artifact")).ok).toBe(false);
    expect(f.mints).toHaveLength(1);
    expect(f.calls).toHaveLength(1);
  });

  it("bounds credential rejection to one refresh", async () => {
    const f = fixture();
    f.statuses.push(...Array.from({ length: 2 }, () => ({ status: 401, error: "invalid_agent_credential" })));
    expect(await f.probe("artifact")).toMatchObject({ outcome: "auth-error", httpStatus: 401 });
    expect(f.mints).toHaveLength(2);
    expect(f.calls).toHaveLength(2);
  });

  it("does not swallow authentication failure on initialized notification", async () => {
    const f = fixture();
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url) === MCP_URL && JSON.parse(String(init?.body)).method === "notifications/initialized") {
        return Response.json({ error: "insufficient_scope" }, { status: 403 });
      }
      return f.fetcher(url, init);
    };
    const auth = new AgentMcpAuth("https://kernel.invalid", (id) => f.identities.get(id), fetcher);
    expect(await probeKernelMcp(MCP_URL, { fetchImpl: auth.probeFetch("artifact", MCP_URL) }))
      .toMatchObject({ outcome: "auth-error", httpStatus: 403 });
    expect(f.calls.map((call) => call.body.method)).toEqual(["initialize"]);
  });

  it("coalesces concurrent minting, expires early and evicts credentials on clear", async () => {
    const f = fixture();
    await Promise.all([f.probe("artifact"), f.probe("artifact")]);
    expect(f.mints).toHaveLength(1);
    f.advance(550_000);
    await f.probe("artifact");
    expect(f.mints).toHaveLength(2);
    f.auth.clear();
    await f.probe("artifact");
    expect(f.mints).toHaveLength(3);
  });

  it.each(["retire", "rotate", "selector", "clear"])("refuses a credential minted during %s", async (change) => {
    const f = fixture();
    f.state.mintHook = () => {
      const identity = f.identities.get("artifact")!;
      if (change === "retire") f.identities.delete("artifact");
      if (change === "rotate") f.identities.set("artifact", { ...identity });
      if (change === "selector") identity.config.actAs = "did:imajin:other-org";
      if (change === "clear") f.auth.clear();
    };
    expect(await f.probe("artifact")).toMatchObject({ outcome: "auth-error" });
    expect(f.calls).toHaveLength(0);
  });

  it.each([
    { aud: "imajin:apps" }, { azp: "did:imajin:other" }, { sub: "did:imajin:org" },
    { exp: 0 }, { exp: "later" }, { scope: "infer:completions" }, { scope: undefined },
  ])("rejects invalid minted claims %#", async (claims) => {
    const f = fixture();
    f.state.claims = claims;
    expect(await f.probe("artifact")).toMatchObject({ outcome: "auth-error" });
    expect(f.calls).toHaveLength(0);
  });

  it.each([{ typ: "JWT" }, { alg: "none" }])("rejects invalid token header %#", async (header) => {
    const f = fixture();
    f.state.header = header;
    expect(await f.probe("artifact")).toMatchObject({ outcome: "auth-error" });
    expect(f.calls).toHaveLength(0);
  });

  it.each([[], ["infer:completions"], [1], null].map((scopes) => ({ scopes })))(
    "rejects missing or non-MCP approved scopes %#", async ({ scopes }) => {
      const f = fixture();
      f.state.scopes = scopes;
      expect(await f.probe("artifact")).toMatchObject({ outcome: "auth-error" });
      expect(f.calls).toHaveLength(0);
    },
  );

  it("accepts the kernel-approved scope set without adding or narrowing scopes", async () => {
    const f = fixture();
    f.state.scopes = [SCOPE, "infer:completions"];
    f.state.claims.scope = `${SCOPE} infer:completions`;
    expect((await f.probe("artifact")).ok).toBe(true);
    expect(f.mints[0]).not.toHaveProperty("scope");
  });

  it.each([0, -1, "600", null])("rejects invalid expiry %#", async (expiresIn) => {
    const f = fixture();
    f.state.expiresIn = expiresIn;
    expect(await f.probe("artifact")).toMatchObject({ outcome: "auth-error" });
    expect(f.calls).toHaveLength(0);
  });

  it.each([
    {}, { resource: "imajin:apps", scopes_supported: [SCOPE] },
    { resource: "https://mcp.dev.example/other", scopes_supported: [SCOPE] },
    { resource: RESOURCE, scopes_supported: [] }, { resource: RESOURCE, scopes_supported: [1] },
    { resource: "http://remote.invalid/mcp", scopes_supported: [SCOPE] },
  ])("rejects malformed protected-resource metadata %# before mint", async (metadata) => {
    const f = fixture();
    f.state.metadata = metadata;
    expect(await f.probe("artifact")).toMatchObject({ outcome: "auth-error" });
    expect(f.mints).toHaveLength(0);
  });

  it.each([401, 403, 500])("mint refusal %s is status-only, with no fallback", async (mintStatus) => {
    const f = fixture();
    f.state.mintStatus = mintStatus;
    expect(await f.probe("artifact")).toMatchObject({ outcome: "auth-error", httpStatus: mintStatus });
    expect(f.calls).toHaveLength(0);
    expect(f.mints).toHaveLength(1);
  });

  it.each(["http://remote.invalid/mcp", "https://user:pass@example.invalid/mcp", `${MCP_URL}?token=x`])(
    "refuses unsafe target %# before mint", async (url) => {
      const f = fixture();
      const result = await probeKernelMcp(url, { fetchImpl: f.auth.probeFetch("artifact", url) });
      expect(result.outcome).toBe("auth-error");
      expect(f.fetcher).not.toHaveBeenCalled();
    },
  );

  it("bound transport rejects other targets and mutating RPCs and strips injected identity headers", async () => {
    const f = fixture();
    const bound = f.auth.probeFetch("artifact", MCP_URL);
    const init = { method: "POST", body: JSON.stringify({ method: "tools/list" }) };
    await expect(bound("https://other.invalid/mcp", init)).rejects.toThrow("MCP");
    await expect(bound(MCP_URL, { ...init, body: JSON.stringify({ method: "tools/call" }) })).rejects.toThrow("MCP");
    expect(f.fetcher).not.toHaveBeenCalled();
    await bound(MCP_URL, { ...init, headers: {
      Authorization: randomUUID(), "x-acting-as": "did:imajin:attacker", "x-api-key": randomUUID(), Cookie: randomUUID(),
    } });
    expect(f.calls[0].headers.get("x-acting-as")).toBe("did:imajin:org");
    expect(f.calls[0].headers.has("x-api-key")).toBe(false);
    expect(f.calls[0].headers.has("cookie")).toBe(false);
  });

  it.each(["metadata", "mint", "transport"])("contains secret-bearing errors at %s", async (stage) => {
    const f = fixture();
    const marker = randomUUID();
    const fetcher: typeof fetch = async (url, init) => {
      if ((stage === "metadata" && String(url).includes(".well-known"))
        || (stage === "mint" && String(url).includes("/token"))
        || (stage === "transport" && String(url) === MCP_URL)) throw new Error(marker);
      return f.fetcher(url, init);
    };
    const auth = new AgentMcpAuth("https://kernel.invalid", (id) => f.identities.get(id), fetcher);
    const result = await probeKernelMcp(MCP_URL, { fetchImpl: auth.probeFetch("artifact", MCP_URL) });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it.each(["http", "rpc"])("does not echo credential-bearing upstream %s errors", async (kind) => {
    const f = fixture();
    const marker = randomUUID();
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url) !== MCP_URL) return f.fetcher(url, init);
      return kind === "http" ? Response.json({ error: marker, message: marker }, { status: 403 })
        : Response.json({ error: { code: -32000, message: marker } });
    };
    const auth = new AgentMcpAuth("https://kernel.invalid", (id) => f.identities.get(id), fetcher);
    const result = await probeKernelMcp(MCP_URL, { fetchImpl: auth.probeFetch("artifact", MCP_URL) });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it.each(["metadata", "mint"])("refuses malformed JSON from %s without forwarding", async (stage) => {
    const f = fixture();
    const fetcher: typeof fetch = async (url, init) => {
      if ((stage === "metadata" && String(url).includes(".well-known"))
        || (stage === "mint" && String(url).includes("/token"))) return new Response("{");
      return f.fetcher(url, init);
    };
    const auth = new AgentMcpAuth("https://kernel.invalid", (id) => f.identities.get(id), fetcher);
    expect(await probeKernelMcp(MCP_URL, { fetchImpl: auth.probeFetch("artifact", MCP_URL) }))
      .toMatchObject({ outcome: "auth-error" });
    expect(f.calls).toHaveLength(0);
  });

  it("a late credential 401 reuses a newer token rather than evicting it", async () => {
    const f = fixture();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    let isLate = true;
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url) === MCP_URL && isLate) {
        isLate = false;
        await waiting;
        return Response.json({ error: "invalid_agent_credential" }, { status: 401 });
      }
      return f.fetcher(url, init);
    };
    const auth = new AgentMcpAuth("https://kernel.invalid", (id) => f.identities.get(id), fetcher);
    const call = () => probeKernelMcp(MCP_URL, { fetchImpl: auth.probeFetch("artifact", MCP_URL) });
    const late = call();
    await vi.waitFor(() => expect(isLate).toBe(false));
    f.statuses.push({ status: 401, error: "invalid_agent_credential" });
    expect((await call()).ok).toBe(true);
    const mintCount = f.mints.length;
    release();
    expect((await late).ok).toBe(true);
    expect(f.mints).toHaveLength(mintCount);
  });

  it("retirement during an RPC does not report probe success or send subsequent RPCs", async () => {
    const f = fixture();
    const fetcher: typeof fetch = async (url, init) => {
      const response = await f.fetcher(url, init);
      if (String(url) === MCP_URL) f.identities.delete("artifact");
      return response;
    };
    const auth = new AgentMcpAuth("https://kernel.invalid", (id) => f.identities.get(id), fetcher);
    expect(await probeKernelMcp(MCP_URL, { fetchImpl: auth.probeFetch("artifact", MCP_URL) }))
      .toMatchObject({ outcome: "auth-error" });
    expect(f.calls).toHaveLength(1);
  });

  it.each(["personal", "artifact"])("status tool uses authenticated actual probe for %s without persisting JWTs", async (id) => {
    const f = fixture();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true })));
    const cache = new ImajinCatalogCache(async () => ({ data: [] }));
    const config = { mcp: { servers: { imajin: { url: MCP_URL, transport: "streamable-http" } } } };
    const before = JSON.stringify(config);
    const tool = createImajinStatusTool({
      baseUrl: "http://127.0.0.1:8787/openai/v1", cache, mcpUrl: MCP_URL,
      mcpFetch: f.auth.probeFetch(id, MCP_URL), getConfig: () => config,
    });
    const result = await tool.execute();
    const status = JSON.parse(result.content[0].text);
    expect(status.mcp).toMatchObject({ reachable: true, toolCount: 1, agentModeReady: false });
    expect(status.mcp.identityNote).toContain("not ready");
    expect(f.calls).toHaveLength(3);
    expect(JSON.stringify(config)).toBe(before);
    expect(JSON.stringify(result)).not.toContain(f.calls[0].headers.get("authorization")!.slice(7));
  });
});

describe("host MCP SDK caller blocker", () => {
  it("registers a denying resolver for each matching server without changing config", () => {
    const register = vi.fn();
    const config = { mcp: { servers: {
      imajin: { url: `${MCP_URL}/` }, alias: { url: MCP_URL }, query: { url: `${MCP_URL}?mode=agent#fragment` },
      unrelated: { url: "https://other.invalid/mcp" },
    } } };
    const before = JSON.stringify(config);
    registerMcpCallerGuard({ config, registerMcpServerConnectionResolver: register }, MCP_URL);
    expect(register.mock.calls.map(([resolver]) => resolver.serverName)).toEqual(["imajin", "alias", "query"]);
    for (const [resolver] of register.mock.calls) {
      for (const ctx of [{}, { requesterSenderId: "artifact", agentAccountId: "artifact", agentId: "artifact" }]) {
        expect(() => resolver.resolve(ctx)).toThrow(MCP_CALLER_BLOCKER);
      }
    }
    expect(JSON.stringify(config)).toBe(before);
  });

  it("fails plugin registration on older SDKs rather than allowing a static connection", () => {
    expect(() => registerMcpCallerGuard({ config: { mcp: { servers: { imajin: { url: MCP_URL } } } } }, MCP_URL))
      .toThrow(MCP_CALLER_BLOCKER);
    expect(() => registerMcpCallerGuard({ config: {} }, MCP_URL)).not.toThrow();
  });
});
