import { randomUUID, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtemp, mkdir, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentInferenceAuth } from "./inference-auth.js";
import { ImajinClient } from "./client.js";
import type { AgentIdentity } from "./agent-identities.js";
import { buildImajinMemorySearchConfig, createMemoryEmbeddingAdapter, createMemorySearchFallback, registerImajinMemory } from "./memory-embeddings.js";
import { searchWorkspaceKeywords } from "./memory-keywords.js";

const kernel = generateKeyPairSync("ed25519");
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const choice = { connector: "openai", model: "text-embedding-3-small" };

export async function memoryHarness(actAs?: string) {
  let now = Date.now();
  const key = generateKeyPairSync("ed25519");
  let identity: AgentIdentity | undefined = {
    config: { did: "did:imajin:agent", actAs, keypair: { source: "store", provider: "sealed", id: "agent" } },
    client: new ImajinClient({ nodeUrl: "https://kernel.invalid" }),
    signer: {
      did: "did:imajin:agent",
      signChallenge: async (challenge) => sign(null, Buffer.from(challenge), key.privateKey).toString("hex"),
    },
  };
  const workspace = await mkdtemp(join(tmpdir(), "imajin-memory-"));
  await mkdir(join(workspace, "memory"));
  await writeFile(join(workspace, "MEMORY.md"), "Orchard team remembers the pear harvest.\n");
  let status = 200;
  let mintStatus = 200;
  let unreachable = false;
  let vectors: unknown;
  const tokens: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith("/auth/api/apps/token")) {
      const mint = JSON.parse(String(init?.body));
      expect(mint.appDid).toBe("did:imajin:agent");
      expect(mint.principalDid).toBe(mint.appDid);
      expect(mint.scope).toBe("infer:completions");
      expect(verify(null, Buffer.from(`${mint.appDid}:${mint.principalDid}:${mint.nonce}:${mint.timestamp}`),
        key.publicKey, Buffer.from(mint.signature, "hex"))).toBe(true);
      if (mintStatus !== 200) return new Response("refused", { status: mintStatus });
      const unsigned = `${encode({ typ: "app+jwt", alg: "EdDSA" })}.${encode({
        azp: mint.appDid, sub: mint.appDid, aud: "imajin:apps", exp: now / 1000 + 600, jti: randomUUID(),
      })}`;
      const token = `${unsigned}.${sign(null, Buffer.from(unsigned), kernel.privateKey).toString("base64url")}`;
      tokens.push(token);
      return Response.json({ token, expiresIn: 600, scopes: ["infer:completions"] });
    }
    if (unreachable) throw new TypeError("unreachable");
    expect(String(url)).toBe("http://127.0.0.1:8787/openai/v1/embeddings");
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${tokens.at(-1)}`);
    expect(headers.get("x-acting-as")).toBe(actAs ?? null);
    expect(headers.has("cookie")).toBe(false);
    expect(init?.redirect).toBe("error");
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe(choice.model);
    return status === 200 ? Response.json(vectors ?? {
      data: body.input.map((text: string, index: number) => ({
        index, embedding: text.includes("orchard") || text.includes("harvest") ? [1, 0] : [0, 1],
      })),
    }) : new Response("refused", { status });
  });
  const auth = new AgentInferenceAuth("https://kernel.invalid", (id) => id === "agent" ? identity : undefined, fetcher, () => now);
  const config = { memoryEmbeddings: { agent: choice } };
  const search = buildImajinMemorySearchConfig(config, choice);
  const hostConfig = { memory: { search }, agents: { entries: { agent: {} } } };
  let active = true;
  const deps = {
    auth, prepareIdentities: async () => {}, isActive: () => active,
    resolveAgentDir: (_: unknown, id: string) => `/agents/${id}`,
    resolveWorkspace: () => workspace, fetcher,
  };
  const adapter = createMemoryEmbeddingAdapter(config, deps);
  const options = { config: hostConfig, agentDir: "/agents/agent", ...search };
  const created = await adapter.create(options);
  const fallback = createMemorySearchFallback(config, deps, () => hostConfig);
  const ctx = { agentId: "agent", sessionKey: "agent:agent:main" };
  const event = { toolName: "memory_search", args: { query: "pear" }, result: { details: { unavailable: true } } };
  return {
    auth, config, search, hostConfig, deps, adapter, options, created, fallback, ctx, event, workspace, fetcher, tokens,
    setStatus: (value: number) => { status = value; },
    setMintStatus: (value: number) => { mintStatus = value; },
    setVectors: (value: unknown) => { vectors = value; },
    disconnect: () => { unreachable = true; },
    advance: () => { now += 550_000; },
    retire: () => { active = false; },
    removeIdentity: () => { identity = undefined; },
    changePrincipal: () => { identity = { ...identity!, config: { ...identity!.config, actAs: "did:imajin:other" } }; },
  };
}

describe.each([undefined, "did:imajin:org"])("memory handoff acting as %s", (actAs) => {
  it("uses own signed app token, caches it, refreshes before expiry, and never persists it", async () => {
    const h = await memoryHarness(actAs);
    const before = JSON.stringify(h.hostConfig);
    expect(await h.created.provider.embed("orchard")).toEqual([1, 0]);
    await h.created.provider.embedBatch(["pear", "harvest"]);
    expect(h.tokens).toHaveLength(1);
    h.advance();
    await h.created.provider.embed("orchard");
    expect(h.tokens).toHaveLength(2);
    expect(JSON.stringify(h.hostConfig)).toBe(before);
    for (const token of h.tokens) {
      expect(JSON.stringify(h.created)).not.toContain(token);
      expect(JSON.stringify(h.hostConfig)).not.toContain(token);
    }
    expect(h.created.runtime.cacheKeyData).toMatchObject({ did: "did:imajin:agent", actAs: actAs ?? null });
  });

  it.each(["404", "unreachable", "revoked", "denied"] as const)("%s degrades to usable keyword-only without another credential", async (failure) => {
    const h = await memoryHarness(actAs);
    if (failure === "404") h.setStatus(404);
    if (failure === "unreachable") h.disconnect();
    if (failure === "revoked") h.setMintStatus(403);
    if (failure === "denied") h.setStatus(403);
    await expect(h.created.provider.embed("pear")).rejects.toThrow("keyword-only");
    const output = await h.fallback(h.event, h.ctx);
    expect(output?.result.details).toMatchObject({ mode: "keyword-only", results: [{ path: "MEMORY.md", source: "memory" }] });
    expect(output?.result.details.warning).toContain("Keyword-only");
    expect(output?.result).not.toHaveProperty("isError");
    expect(h.fetcher.mock.calls.filter(([url]) => String(url).includes("/apps/token"))).toHaveLength(1);
  });

  it("invalidates rejected credentials but never retries or changes principal", async () => {
    const h = await memoryHarness(actAs);
    await h.created.provider.embed("pear");
    h.setStatus(401);
    await expect(h.created.provider.embed("pear")).rejects.toMatchObject({ status: 401 });
    h.setMintStatus(403);
    await expect(h.created.provider.embed("pear")).rejects.toMatchObject({ status: 403 });
    expect(h.tokens).toHaveLength(1);
  });
});

// Execute shipped host code, not a reimplementation. CI extracts this exact npm
// version without installing or starting OpenClaw. Storage/vector IO are doubles.
describe.skipIf(!process.env.OPENCLAW_PINNED_DIST)("OpenClaw 2026.12.13 distribution contract", () => {
  const dist = process.env.OPENCLAW_PINNED_DIST!;
  const readDist = (name: string) => readFileSync(join(dist, name), "utf8");
  it("declares the real provider creation and middleware surfaces and top-level memory keys", () => {
    const types = readDist("config-contracts-Do6OQ8g6.d.ts");
    expect(types).toContain("registerEmbeddingProvider:");
    expect(types).toContain("registerAgentToolResultMiddleware:");
    expect(types).toContain("agentDir?: string;");
    const reference = readFileSync(join(dist, "../docs/reference/memory-config.md"), "utf8");
    expect(reference).toContain("Explicit non-local providers do not fall back to FTS-only recall.");
    expect(reference).toContain("memory.search");
  });
  it("the shipped remote resolver rejects missing credentials but admits only the synthetic placeholder", async () => {
    const source = readDist("memory-core-host-engine-embeddings-CcmDhEOp.mjs");
    const start = source.indexOf("function resolveOpenClawAttributionHeaders()");
    const end = source.indexOf("//!packages/memory-host-sdk/src/host/batch-upload.ts");
    const resolve = runInNewContext(`${source.slice(start, end)};resolveRemoteEmbeddingBearerClient`, {
      URL, normalizeOptionalString: (value: unknown) => typeof value === "string" ? value.trim() : undefined,
      resolveMemorySecretInputString: ({ value }: any) => value,
      resolveApiKeyForProvider: async () => undefined,
      resolveProviderRequestPolicyConfig: () => ({}), resolveProviderTransportSsrFPolicy: () => ({}),
    });
    const options = { config: {}, model: choice.model, remote: { baseUrl: "http://127.0.0.1:8787/openai/v1" } };
    await expect(resolve({ provider: "imajin-memory", options, defaultBaseUrl: "https://unconfigured.invalid" }))
      .rejects.toThrow("embedding credentials are not configured");
    const h = await memoryHarness();
    const client = await resolve({ provider: "imajin-memory", options: { ...options, remote: h.search.remote },
      defaultBaseUrl: "https://unconfigured.invalid" });
    expect(client.headers.Authorization).toBe("Bearer imajin-local-proxy");
    // This resolved header is never sent: the plugin provider replaces the entire transport.
    await h.created.provider.embed("pear");
    expect(h.fetcher.mock.calls.at(-1)?.[1]?.headers).not.toEqual(client.headers);
  });

  async function pinnedSearch(h: Awaited<ReturnType<typeof memoryHarness>>) {
    const source = readDist("extensions/memory-core/manager-runtime.js");
    const start = source.indexOf("async searchCandidates(e,t)");
    const end = source.indexOf("async activateSearchFallback(e)", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const searchCandidates = runInNewContext(`({${source.slice(start, end)}}).searchCandidates`, {
      SEARCH_CANDIDATE_UNIVERSE: 200, EMBEDDING_DEADLINE_CONTROL: Symbol("deadline"),
      uniqueValues: (values: unknown[]) => [...new Set(values)],
      acquireMemoryIndexReadGeneration: async () => async () => {},
      prepareActiveProjectKeys: () => [], applyRetrievalRanking: (values: unknown[]) => values,
      applyTemporalDecayToHybridResults: async ({ results }: any) => results,
      createSubsystemLogger: () => ({ warn: () => {} }), log$1: { warn: () => {} },
      isMemoryEmbeddingOperationError: () => true,
    });
    const documentVectors = [[1, 0], [0, 1]];
    const documents = ["The harvest is in autumn.", "A train leaves at noon."];
    const manager: any = {
      settings: { query: { maxResults: 6, minScore: 0, hybrid: { enabled: false, candidateMultiplier: 1 } },
        searchSources: ["memory"], store: { databasePath: "unused" } },
      sources: new Set(["memory"]), providerRequirement: { mode: "required" },
      provider: h.created.provider, providerRuntime: h.created.runtime, providerInitialized: true,
      providerLifecycle: { mode: "active" }, fts: { enabled: true, available: true },
      publishedDatabase: { isOpen: true, readOnly: true }, purpose: "default",
      ensureProviderInitialized: async () => {}, assertRequiredProviderAvailable: () => {},
      readRetrievalIndexState: async () => ({ meta: { vectorDims: 2 }, hasIndexedChunks: true }),
      hasIndexedContent: () => true, ensureEmbeddingProviderForSearch: async () => false,
      refreshIndexIdentityDirty: () => ({ status: "valid" }), acquireProviderUse: () => () => {},
      resolveProviderIndexIdentities: () => [], withManagerOperation: (run: () => unknown) => run(),
      embedQueryWithRetry: (text: string) => h.created.provider.embed(text),
      searchVector: async (vector: number[]) => ({
        results: documents.map((snippet, index) => ({ path: `memory/${index}.md`, startLine: 1, endLine: 1,
          snippet, source: "memory", score: vector[0] * documentVectors[index][0] + vector[1] * documentVectors[index][1] })),
      }),
      loadSourceMtimes: () => new Map(), markEmbeddingProviderFailure: () => {},
      activateSearchFallback: async () => false,
    };
    return { search: (query: string) => searchCandidates.call(manager, query, { maxResults: 1, minScore: 0.5 }) };
  }
  describe.each([undefined, "did:imajin:org"])("pinned host personal/org context %s", (actAs) => {
    it("uses semantic vector recall on success, leaving successful memory_search untouched", async () => {
      const h = await memoryHarness(actAs);
      const host = await pinnedSearch(h);
      // No lexical overlap: the host's vector branch finds harvest for orchard.
      const results = await host.search("orchard");
      expect(results).toHaveLength(1);
      expect(results[0].snippet).toBe("The harvest is in autumn.");
      expect(await h.fallback({ ...h.event, result: { details: { results } } }, h.ctx)).toBeUndefined();
    });
    it.each(["404", "unreachable", "revoked", "denied"] as const)("repairs the shipped host's unavailable result after %s", async (failure) => {
      const h = await memoryHarness(actAs);
      const host = await pinnedSearch(h);
      if (failure === "404") h.setStatus(404);
      if (failure === "unreachable") h.disconnect();
      if (failure === "revoked") h.setMintStatus(403);
      if (failure === "denied") h.setStatus(403);
      let error: unknown;
      try { await host.search("pear"); } catch (caught) { error = caught; }
      expect(error).toBeDefined();
      const tools = readDist("tools-BqkXZaTO.mjs");
      const start = tools.indexOf("function buildMemorySearchUnavailableResult(");
      const end = tools.indexOf("//!extensions/memory-core/src/memory-search-tool-query.ts", start);
      const unavailable = runInNewContext(`${tools.slice(start, end)};buildMemorySearchUnavailableResult`, {
        normalizeLowercaseStringOrEmpty: (value: string) => value.toLowerCase(),
        SESSION_CANONICAL_KEY_MIGRATION_REQUIRED: "SESSION_CANONICAL_KEY_MIGRATION_REQUIRED",
      })(String(error));
      expect(unavailable).toMatchObject({ unavailable: true, disabled: true });
      const output = await h.fallback({ ...h.event, result: { details: unavailable } }, h.ctx);
      expect(output?.result.details.mode).toBe("keyword-only");
      expect(output?.result.details.results[0].snippet).toContain("pear");
    });
  });
});

describe("memory fail-closed boundaries", () => {
  it.each([
    { connector: "unknown", model: "embedding" }, { connector: "anthropic", model: "embedding" },
    { connector: "openai", model: "" }, { connector: "openai", model: "default" },
    { connector: "openai", model: "auto" }, { connector: "openai", model: "bad model" },
  ])("rejects unsupported vendor/model choice %#", (value) => {
    expect(() => buildImajinMemorySearchConfig({}, value)).toThrow("explicit");
  });
  it.each(["missing-dir", "other-dir", "model", "fallback", "baseUrl", "apiKey", "headers"] as const)("rejects %s overrides", async (failure) => {
    const h = await memoryHarness();
    const options = structuredClone(h.options);
    if (failure === "missing-dir") options.agentDir = undefined as any;
    if (failure === "other-dir") options.agentDir = "/agents/other";
    if (failure === "model") options.model = "chat-model";
    if (failure === "fallback") options.fallback = "openai";
    if (failure === "baseUrl") options.remote.baseUrl = "https://untrusted.invalid";
    if (failure === "apiKey") options.remote.apiKey = "not-the-placeholder";
    if (failure === "headers") Object.assign(options.remote, { headers: { Authorization: "not-allowed" } });
    await expect(h.adapter.create(options)).rejects.toThrow();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each(["", " ", "x".repeat(1_000_001)])("rejects invalid text input %# before mint/egress", async (input) => {
    const h = await memoryHarness();
    await expect(h.created.provider.embed(input)).rejects.toThrow("embeddings unavailable");
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("rejects oversized batches and accepts empty batches without minting", async () => {
    const h = await memoryHarness();
    expect(await h.created.provider.embedBatch([])).toEqual([]);
    await expect(h.created.provider.embedBatch(Array.from({ length: 2049 }, () => "pear"))).rejects.toThrow();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each(["ftp://example.invalid", "https://user@example.invalid", "https://example.invalid?query=x",
    "https://example.invalid#fragment"])("rejects credential-bearing or malformed proxy configuration %#", async (inferProxyBaseUrl) => {
    const h = await memoryHarness();
    const config = { ...h.config, inferProxyBaseUrl };
    const search = buildImajinMemorySearchConfig(config, choice);
    await expect(createMemoryEmbeddingAdapter(config, h.deps).create({ ...h.options, ...search })).rejects.toThrow();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("requires unambiguous agent directory ownership", async () => {
    const h = await memoryHarness();
    const adapter = createMemoryEmbeddingAdapter({ memoryEmbeddings: { agent: choice, other: choice } },
      { ...h.deps, resolveAgentDir: () => "/agents/agent" });
    await expect(adapter.create(h.options)).rejects.toThrow("unambiguous");
  });
  it("preserves unavailable status when identity is missing or the runtime retires", async () => {
    const h = await memoryHarness();
    h.removeIdentity();
    expect(await h.fallback(h.event, h.ctx)).toBeUndefined();
    const retired = await memoryHarness();
    retired.retire();
    expect(await retired.fallback(retired.event, retired.ctx)).toBeUndefined();
  });
  it("does not use workspace fallback for a session-only configured corpus", async () => {
    const h = await memoryHarness();
    Object.assign(h.hostConfig.memory.search, { sources: ["sessions"] });
    expect(await h.fallback(h.event, h.ctx)).toBeUndefined();
  });
  it.each([{}, { data: [] }, { data: [{ index: 1, embedding: [1] }] }, { data: [{ index: 0, embedding: [] }] },
    { data: [{ index: 0, embedding: ["bad"] }] }])("rejects malformed upstream vectors %#", async (body) => {
    const h = await memoryHarness();
    h.setVectors(body);
    await expect(h.created.provider.embed("pear")).rejects.toThrow("embeddings unavailable");
  });
  it.each(["retired", "missing", "changed"] as const)("fences %s identities before egress", async (failure) => {
    const h = await memoryHarness();
    if (failure === "retired") h.retire();
    if (failure === "missing") h.removeIdentity();
    if (failure === "changed") h.changePrincipal();
    await expect(h.created.provider.embed("pear")).rejects.toThrow();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("does not override semantic success, policy errors, disabled search, or another agent/corpus", async () => {
    const h = await memoryHarness();
    expect(await h.fallback({ ...h.event, result: { details: { results: [] } } }, h.ctx)).toBeUndefined();
    expect(await h.fallback({ ...h.event, isError: true }, h.ctx)).toBeUndefined();
    expect(await h.fallback(h.event, { ...h.ctx, agentId: "other" })).toBeUndefined();
    expect(await h.fallback(h.event, { ...h.ctx, sessionKey: "agent:other:main" })).toBeUndefined();
    for (const corpus of ["sessions", "wiki"]) {
      expect(await h.fallback({ ...h.event, args: { query: "pear", corpus } }, h.ctx)).toBeUndefined();
    }
    Object.assign(h.hostConfig.memory.search, { enabled: false });
    expect(await h.fallback(h.event, h.ctx)).toBeUndefined();
  });
  it("registers only when opted in and requires pinned host APIs", () => {
    const options = { getIdentity: () => undefined, prepareIdentities: async () => {}, isActive: () => true };
    expect(() => registerImajinMemory({}, {}, options)).not.toThrow();
    expect(() => registerImajinMemory({}, { memoryEmbeddings: { agent: choice } }, options)).toThrow("2026.12.1");
  });
});

describe("workspace-only keyword recall", () => {
  let workspace: string;
  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "keyword-memory-"));
    await mkdir(join(workspace, "memory"));
    await writeFile(join(workspace, "MEMORY.md"), "pear harvest");
  });
  it("excludes symlinks, sessions, extra files and oversized documents", async () => {
    const outside = await mkdtemp(join(tmpdir(), "outside-memory-"));
    await writeFile(join(outside, "outside.md"), "pear hidden");
    await symlink(join(outside, "outside.md"), join(workspace, "memory", "link.md"));
    await writeFile(join(workspace, "session.jsonl"), "pear session");
    await writeFile(join(workspace, "memory", "large.md"), "pear".repeat(100_000));
    const results = await searchWorkspaceKeywords(workspace, { query: "pear" });
    expect(results).toHaveLength(1);
    expect(results[0].path).toBe("MEMORY.md");
  });
  it.each([{ query: "" }, { query: "!" }, { query: "a".repeat(4097) },
    { query: Array.from({ length: 129 }, (_, i) => `word${i}`).join(" ") },
    { query: "pear", maxResults: 0 }, { query: "pear", maxResults: 201 },
    { query: "pear", maxResults: 1.5 }, { query: "pear", minScore: -1 },
    { query: "pear", minScore: 2 }, { query: "pear", minScore: Number.NaN }])("rejects invalid keyword parameters %#", async (args) => {
    await expect(searchWorkspaceKeywords(workspace, args)).rejects.toThrow();
  });
});
