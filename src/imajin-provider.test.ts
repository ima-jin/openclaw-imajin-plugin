import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import {
  IMAJIN_CATALOG_INVALIDATION_SCOPES,
  IMAJIN_PROVIDER_ID,
  IMAJIN_PROVIDER_IDS,
  IMAJIN_SYNTHETIC_API_KEY,
  ImajinCatalogCache,
  buildImajinProviderConfig,
  buildImajinStatusSnapshot,
  isImajinCatalogInvalidationScope,
  projectImajinCatalogRows,
  registerImajinProvider,
  resolveImajinHealthzUrl,
  resolveImajinInferProxyBaseUrl,
  type ImajinModelsListResponse,
} from "./imajin-provider.js";

// Kernel `/models` shape from ima-jin/imajin-ai#2201 with opaque fixture ids.
const TWO_ROW_KERNEL_RESPONSE: ImajinModelsListResponse = {
  object: "list",
  data: [
    {
      id: "grok-model",
      object: "model",
      owned_by: "xai",
      created: 1_700_000_000,
      imajin: { connector: "xai", credentialDid: "did:imajin:example-user", servable: true },
    },
    {
      id: "gpt-model",
      object: "model",
      owned_by: "openai",
      created: 1_700_000_100,
      imajin: { connector: "openai", credentialDid: "did:imajin:example-user", servable: true },
    },
  ],
};

describe("projectImajinCatalogRows", () => {
  it("uses the merged kernel contract's per-row limits, not names, connectors or top-level guesses", () => {
    const logger = { warn: vi.fn() };
    const models = projectImajinCatalogRows({ object: "list", data: [
      { id: "opaque-large", imajin: { connector: "anthropic", credentialDid: "did:imajin:org",
        servable: true, picked: true, contextWindow: 200_000, maxOutputTokens: 64_000, pricing: null } },
      { id: "opaque-small", imajin: { connector: "openai", servable: true, picked: false,
        contextWindow: 8_192, maxOutputTokens: 1_024 }, contextWindow: 128_000, maxOutputTokens: 8_192 },
      { id: "opaque-128k", imajin: { contextWindow: 128_000, maxOutputTokens: 4_096 } },
    ] }, logger);
    expect(models.map(({ id, contextWindow, maxTokens }) => ({ id, contextWindow, maxTokens }))).toEqual([
      { id: "opaque-large", contextWindow: 200_000, maxTokens: 64_000 },
      { id: "opaque-small", contextWindow: 8_192, maxTokens: 1_024 },
      { id: "opaque-128k", contextWindow: 128_000, maxTokens: 4_096 },
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "null", metadata: { contextWindow: null, maxOutputTokens: null } },
    { kind: "omitted", metadata: {} },
    { kind: "no-metadata", metadata: undefined },
  ])("uses conservative limits and warns once per model across refreshes for $kind", async ({ kind, metadata }) => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const response = { data: [
      { id: `fallback-${kind}-one`, imajin: metadata, contextWindow: 128_000, maxTokens: 8_192 },
      { id: `fallback-${kind}-two`, imajin: metadata },
    ] };
    const fetcher = vi.fn().mockResolvedValue(response);
    const cache = new ImajinCatalogCache(fetcher, 60_000, Date.now, logger);
    const first = await cache.get();
    expect(first.models.map(({ contextWindow, maxTokens }) => ({ contextWindow, maxTokens }))).toEqual([
      { contextWindow: 16_384, maxTokens: 2_048 }, { contextWindow: 16_384, maxTokens: 2_048 },
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenNthCalledWith(1,
      `[imajin-plugin] model "fallback-${kind}-one" has unknown/invalid kernel limits; ` +
      "using contextWindow=16384, maxTokens=2048 (conservative fallback)");
    expect(logger.warn.mock.calls[1][0]).toContain(`"fallback-${kind}-two"`);
    expect(await cache.get()).toBe(first);
    cache.invalidate();
    await cache.get();
    fetcher.mockResolvedValueOnce({ data: [] });
    await cache.refresh();
    await cache.refresh();
    // Agent caches share the process-local warning history, not their catalogs.
    await new ImajinCatalogCache(fetcher, 60_000, Date.now, logger).refresh();
    expect(logger.warn).toHaveBeenCalledTimes(2);
    fetcher.mockResolvedValue({ data: [{ id: `fallback-${kind}-one`,
      imajin: { contextWindow: 32_768, maxOutputTokens: 4_096 } }] });
    expect((await cache.refresh()).models[0]).toMatchObject({ contextWindow: 32_768, maxTokens: 4_096 });
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it.each([null, undefined, 0, -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1,
    "128000", true, {}, []])("rejects invalid limit %# independently without discarding the valid limit", (limit) => {
    for (const field of ["contextWindow", "maxOutputTokens"]) {
      const logger = { warn: vi.fn() };
      const metadata = { contextWindow: 1_024, maxOutputTokens: 512, [field]: limit };
      const [model] = projectImajinCatalogRows({ data: [
        { id: `invalid-limit-${field}-${String(limit).replace(/\s/g, "")}`, imajin: metadata },
      ] } as ImajinModelsListResponse, logger);
      expect(model).toMatchObject({
        contextWindow: field === "contextWindow" ? 16_384 : 1_024,
        maxTokens: field === "maxOutputTokens" ? 1_024 : 512,
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps the first duplicate's limits and does not warn for unservable or unsupported rows", () => {
    const logger = { warn: vi.fn() };
    const models = projectImajinCatalogRows({ data: [
      { id: "duplicate-limits", imajin: { contextWindow: 4_096, maxOutputTokens: 1_024 } },
      { id: "duplicate-limits", imajin: { contextWindow: null, maxOutputTokens: null } },
      { id: "unservable-limits", imajin: { servable: false } },
      { id: "unsupported-limits", imajin: { connector: "unsupported" } },
      { id: "*" },
    ] }, logger);
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ contextWindow: 4_096, maxTokens: 1_024 });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain("unknown inference connector");
  });

  it("copies only kernel USD-per-million rates, preserving connector routing and omitting cache prices", () => {
    const models = projectImajinCatalogRows({ data: [{
      id: "opaque-priced-model", owned_by: "openai",
      imajin: { connector: "anthropic", picked: true, pricing: { inputPer1M: 1.234, outputPer1M: 9.876 } },
      cost: { input: 999, output: 999, cacheRead: 999, cacheWrite: 999 },
    }] });
    expect(models[0]).toMatchObject({
      id: "opaque-priced-model", connector: "anthropic", picked: true, api: "anthropic-messages",
      cost: { input: 1.234, output: 9.876, cacheRead: 0, cacheWrite: 0 },
    });
  });

  it("keeps named unpriced rows at zero without borrowing connector or top-level prices", () => {
    const models = projectImajinCatalogRows({ data: [
      { id: "unknown-price-model", imajin: { connector: "openai" }, pricing: { inputPer1M: 99, outputPer1M: 99 } },
      { id: "bare-model" },
    ] });
    expect(models.map(({ id, cost }) => ({ id, cost }))).toEqual([
      { id: "unknown-price-model", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      { id: "bare-model", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ]);
  });

  it.each([undefined, null, {}, [], "invalid", 42, true])(
    "does not throw or invent rates for malformed/missing pricing %j", (pricing) => {
      const response = { data: [{ id: "unpriced", imajin: { connector: "xai", pricing } }] };
      expect(projectImajinCatalogRows(response as ImajinModelsListResponse)[0].cost)
        .toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    },
  );

  it.each([undefined, null, "1.25", "", true, {}, [], -1, NaN, Infinity, -Infinity])(
    "rejects invalid rate %j independently in both fields", (rate) => {
      for (const field of ["inputPer1M", "outputPer1M"]) {
        const pricing = { inputPer1M: 2.345, outputPer1M: 6.789, [field]: rate };
        const [model] = projectImajinCatalogRows({ data: [{ id: "partial-price", imajin: { pricing } }] });
        expect(model.cost).toEqual({
          input: field === "inputPer1M" ? 0 : 2.345,
          output: field === "outputPer1M" ? 0 : 6.789,
          cacheRead: 0, cacheWrite: 0,
        });
      }
    },
  );

  it("preserves explicit zero rates and the first duplicate row's prices", () => {
    const [model] = projectImajinCatalogRows({ data: [
      { id: "duplicate-priced", imajin: { pricing: { inputPer1M: 0, outputPer1M: 0 } } },
      { id: "duplicate-priced", imajin: { pricing: { inputPer1M: 99, outputPer1M: 99 } } },
    ] });
    expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("drops wildcard and embedded-whitespace ids so discovery cannot grant a policy wildcard", () => {
    expect(projectImajinCatalogRows({ data: [
      { id: "*" }, { id: "grok*" }, { id: "bad model" }, { id: "bad\nmodel" },
      { id: "vendor/model-1" },
    ] }).map((model) => model.id)).toEqual(["vendor/model-1"]);
  });
  it("projects the 2-row fixture (xai/grok-model, openai/gpt-model) as text models named '<id> (via <connector>)'", () => {
    const models = projectImajinCatalogRows(TWO_ROW_KERNEL_RESPONSE);

    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      id: "grok-model",
      name: "grok-model (via xai)",
      connector: "xai",
      reasoning: false,
      input: ["text"],
    });
    expect(models[1]).toMatchObject({
      id: "gpt-model",
      name: "gpt-model (via openai)",
      connector: "openai",
    });
  });

  it("projects a row with no imajin.connector metadata using the bare id as the display name", () => {
    const models = projectImajinCatalogRows({ object: "list", data: [{ id: "bare-model" }] });
    expect(models).toHaveLength(1);
    expect(models[0].id).toBe("bare-model");
    expect(models[0].name).toBe("bare-model");
    expect(models[0].connector).toBeUndefined();
  });

  it("drops rows with a missing/blank id and de-duplicates by id (keeps the first occurrence)", () => {
    const models = projectImajinCatalogRows({
      object: "list",
      data: [
        { id: "dup", imajin: { connector: "xai" } },
        { id: "  " },
        { id: "dup", imajin: { connector: "openai" } },
        {} as { id: string },
      ],
    });
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ id: "dup", connector: "xai" });
  });

  it("returns an empty catalog for a malformed/missing body instead of throwing", () => {
    expect(projectImajinCatalogRows(null)).toEqual([]);
    expect(projectImajinCatalogRows(undefined)).toEqual([]);
    expect(projectImajinCatalogRows({})).toEqual([]);
    expect(projectImajinCatalogRows({ data: "not-an-array" } as unknown as ImajinModelsListResponse)).toEqual([]);
  });
});

// Evidence for the remaining label blocker: provider registration cannot change
// this host-owned saved-profile display, even with human identity metadata.
describe.skipIf(!process.env.OPENCLAW_PINNED_DIST)("OpenClaw 2026.12.13 saved auth-profile label", () => {
  it.each(["Personal seat", "Organization seat"])("always exposes the profile id for %s", (displayName) => {
    const source = readFileSync(join(process.env.OPENCLAW_PINNED_DIST!, "auth-health-I8n3bcql.mjs"), "utf8");
    const start = source.indexOf("function resolveAuthProfileDisplayLabel(");
    const end = source.indexOf("function formatAuthProfileOAuthLabel(", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const display = runInNewContext(`${source.slice(start, end)};resolveAuthProfileDisplayLabel`, {
      resolveAuthProfileMetadata: () => ({ displayName }),
    });
    expect(display({ profileId: "imajin:manual", cfg: {}, store: { profiles: {} } }))
      .toBe(`imajin:manual (${displayName})`);
  });
});

describe("resolveImajinInferProxyBaseUrl", () => {
  it("defaults to the documented loopback proxy URL when unconfigured", () => {
    expect(resolveImajinInferProxyBaseUrl(undefined)).toBe("http://127.0.0.1:8787/openai/v1");
    expect(resolveImajinInferProxyBaseUrl({})).toBe("http://127.0.0.1:8787/openai/v1");
    expect(resolveImajinInferProxyBaseUrl({ inferProxyBaseUrl: "  " })).toBe(
      "http://127.0.0.1:8787/openai/v1",
    );
  });

  it("uses the configured base URL, trimmed and without a trailing slash", () => {
    expect(resolveImajinInferProxyBaseUrl({ inferProxyBaseUrl: "http://10.0.0.5:9000/openai/v1/" })).toBe(
      "http://10.0.0.5:9000/openai/v1",
    );
  });
});

describe("resolveImajinHealthzUrl", () => {
  it("builds healthz at the proxy root, not under /openai/v1", () => {
    expect(resolveImajinHealthzUrl("http://127.0.0.1:8787/openai/v1")).toBe(
      "http://127.0.0.1:8787/healthz",
    );
  });
});

describe("buildImajinProviderConfig", () => {
  it("builds an openai-completions provider config with the synthetic (non-secret) api key", () => {
    const models = projectImajinCatalogRows(TWO_ROW_KERNEL_RESPONSE);
    const provider = buildImajinProviderConfig({ baseUrl: "http://127.0.0.1:8787/openai/v1", models });
    expect(provider).toMatchObject({
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8787/openai/v1",
      apiKey: IMAJIN_SYNTHETIC_API_KEY,
    });
    expect(provider.models).toHaveLength(2);
  });
});

describe("ImajinCatalogCache", () => {
  it("caches a successful fetch and does not refetch within the TTL", async () => {
    const fetcher = vi.fn().mockResolvedValue(TWO_ROW_KERNEL_RESPONSE);
    const cache = new ImajinCatalogCache(fetcher, 60_000);

    const first = await cache.get();
    const second = await cache.get();

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(first.models).toHaveLength(2);
    expect(second).toBe(first);
  });

  it("refetches after invalidate() is called, even within the TTL (WS-driven refresh)", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(TWO_ROW_KERNEL_RESPONSE)
      .mockResolvedValueOnce({ object: "list", data: [{ id: "grok-model", imajin: { connector: "xai" } }] });
    const cache = new ImajinCatalogCache(fetcher, 60_000);

    const first = await cache.get();
    expect(first.models).toHaveLength(2);

    cache.invalidate();
    const second = await cache.get();

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(second.models).toHaveLength(1);
  });

  it("a kernel outage keeps the LAST GOOD catalog and records the failure (#55)", async () => {
    let now = 0;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(TWO_ROW_KERNEL_RESPONSE)
      .mockRejectedValueOnce(new Error("kernel unreachable"));
    const cache = new ImajinCatalogCache(fetcher, 1_000, () => now, logger);

    const first = await cache.get();
    expect(first.models).toHaveLength(2);
    expect(first.outcome).toBe("ok");

    // Past the TTL — forces a refetch, which fails.
    now = 2_000;
    const second = await cache.get();

    expect(second.outcome).toBe("unreachable");
    expect(second.models).toHaveLength(2);
    expect(second.error).toContain("kernel unreachable");
    expect(second.lastGoodAtMs).toBe(0);
  });

  it("peek() returns the last resolved state without forcing a fetch", async () => {
    const fetcher = vi.fn().mockResolvedValue(TWO_ROW_KERNEL_RESPONSE);
    const cache = new ImajinCatalogCache(fetcher, 60_000, Date.now, { info: vi.fn(), warn: vi.fn() });

    expect(cache.peek()).toBeNull();
    await cache.get();
    expect(cache.peek()?.models).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("concurrent get() calls in flight share one fetch", async () => {
    let resolveFetch: (value: ImajinModelsListResponse) => void = () => {};
    const fetcher = vi.fn().mockReturnValue(
      new Promise<ImajinModelsListResponse>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    const cache = new ImajinCatalogCache(fetcher, 60_000);

    const p1 = cache.get();
    const p2 = cache.get();
    resolveFetch(TWO_ROW_KERNEL_RESPONSE);
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(r1).toBe(r2);
  });
});

describe("isImajinCatalogInvalidationScope", () => {
  it("matches exactly the three kernel scopes confirmed by ima-jin/imajin-ai#2219", () => {
    expect(isImajinCatalogInvalidationScope("connector.credential.sealed")).toBe(true);
    expect(isImajinCatalogInvalidationScope("connector.credential.unsealed")).toBe(true);
    expect(isImajinCatalogInvalidationScope("connector.models.changed")).toBe(true);
  });

  it("exposes exactly those three scopes and no others", () => {
    expect(IMAJIN_CATALOG_INVALIDATION_SCOPES).toEqual([
      "connector.credential.sealed",
      "connector.credential.unsealed",
      "connector.models.changed",
    ]);
  });

  it("does not match an unrelated notification scope", () => {
    expect(isImajinCatalogInvalidationScope("warp.run.completed")).toBe(false);
    expect(isImajinCatalogInvalidationScope("")).toBe(false);
  });

  it("no longer matches the retired pre-#2219 speculative scope names", () => {
    expect(isImajinCatalogInvalidationScope("imajin.connector.sealed")).toBe(false);
    expect(isImajinCatalogInvalidationScope("imajin.connector.unsealed")).toBe(false);
    expect(isImajinCatalogInvalidationScope("imajin.connector.model_changed")).toBe(false);
    expect(isImajinCatalogInvalidationScope("imajin.connector.model-changed")).toBe(false);
    expect(isImajinCatalogInvalidationScope("connector.sealed")).toBe(false);
    expect(isImajinCatalogInvalidationScope("connector.unsealed")).toBe(false);
    expect(isImajinCatalogInvalidationScope("connector.model_changed")).toBe(false);
  });
});

describe("registerImajinProvider", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = vi.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("registers a provider with the expected id/label/auth/catalog shape", () => {
    const registerProvider = vi.fn();
    const api = { registerProvider };

    const registered = registerImajinProvider(api, undefined);

    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    expect(IMAJIN_PROVIDER_IDS).toEqual(["imajin"]);
    expect(manifest.providers).toEqual(["imajin"]);
    expect(registerProvider.mock.calls.map(([provider]) => provider.id)).toEqual(["imajin"]);
    const definition = registerProvider.mock.calls[0][0] as Record<string, unknown>;
    expect(definition.id).toBe(IMAJIN_PROVIDER_ID);
    expect(definition.label).toBe("Imajin (kernel seat)");
    // No user-entered credential: `auth` is an empty array (never prompts).
    expect(definition.auth).toEqual([]);
    expect(typeof definition.resolveSyntheticAuth).toBe("function");
    expect(typeof (definition.catalog as { run: unknown }).run).toBe("function");
    expect(typeof (definition.staticCatalog as { run: unknown }).run).toBe("function");
    expect(registered.baseUrl).toBe("http://127.0.0.1:8787/openai/v1");
  });

  it("resolveSyntheticAuth returns the non-secret placeholder marker, never a real credential", () => {
    const registerProvider = vi.fn();
    registerImajinProvider({ registerProvider }, undefined);
    const definition = registerProvider.mock.calls[0][0] as {
      resolveSyntheticAuth: () => { apiKey: string; mode: string };
    };
    const auth = definition.resolveSyntheticAuth();
    expect(auth.apiKey).toBe(IMAJIN_SYNTHETIC_API_KEY);
    expect(auth.mode).toBe("api-key");
  });

  it("prepares a model only from connector metadata, never guessing a protocol from its name", async () => {
    const registerProvider = vi.fn();
    registerImajinProvider({ registerProvider }, undefined, {
      fetcher: async () => ({ data: [{ id: "org-only-sonnet", owned_by: "anthropic" }] }),
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    const definition = registerProvider.mock.calls[0][0] as {
      prepareDynamicModel: (ctx: { modelId: string }) => Promise<unknown>;
    };
    expect(await definition.prepareDynamicModel({ modelId: "org-only-sonnet" })).toMatchObject({
      id: "org-only-sonnet", provider: "imajin", api: "anthropic-messages",
      baseUrl: "http://127.0.0.1:8787/anthropic",
    });
    expect(await definition.prepareDynamicModel({ modelId: "invalid model" })).toBeUndefined();
    expect(await definition.prepareDynamicModel({ modelId: "" })).toBeUndefined();
  });

  it("static catalog seed is empty (never a stale/wrong fallback list)", async () => {
    const registerProvider = vi.fn();
    registerImajinProvider({ registerProvider }, undefined);
    const definition = registerProvider.mock.calls[0][0] as {
      staticCatalog: { run: () => Promise<{ provider: { models: unknown[] } }> };
    };
    const result = await definition.staticCatalog.run();
    expect(result.provider.models).toEqual([]);
  });

  it("catalog.run resolves models from the live cache", async () => {
    const registerProvider = vi.fn();
    registerImajinProvider(
      { registerProvider },
      undefined,
      { fetcher: async () => TWO_ROW_KERNEL_RESPONSE, logger: { info: vi.fn(), warn: vi.fn() } },
    );
    const definition = registerProvider.mock.calls[0][0] as {
      catalog: { run: () => Promise<{ provider: { models: unknown[] } }> };
    };

    const result = await definition.catalog.run();
    expect(result.provider.models).toHaveLength(2);
  });

  it("retains prices and limits through config, dynamic preparation, normalization, default alias and refresh", async () => {
    const registerProvider = vi.fn();
    const fetcher = vi.fn().mockResolvedValue({ data: [{
      id: "priced-runtime", imajin: { connector: "anthropic", picked: true,
        contextWindow: 200_000, maxOutputTokens: 64_000,
        pricing: { inputPer1M: 1.234, outputPer1M: 9.876 } },
    }] });
    const registered = registerImajinProvider({ registerProvider }, undefined, {
      fetcher, logger: { info: vi.fn(), warn: vi.fn() },
    });
    const provider = registerProvider.mock.calls[0][0];
    const { models } = (await provider.catalog.run()).provider;
    expect(models.map((model: { id: string }) => model.id)).toEqual(["priced-runtime", "default"]);
    for (const model of [
      ...models,
      await provider.prepareDynamicModel({ modelId: "priced-runtime" }),
      provider.normalizeResolvedModel({ model: models[0] }),
    ]) {
      expect(model.cost).toEqual({ input: 1.234, output: 9.876, cacheRead: 0, cacheWrite: 0 });
      expect(model.connector).toBe("anthropic");
      expect(model).toMatchObject({ contextWindow: 200_000, maxTokens: 64_000 });
    }
    fetcher.mockResolvedValue({ data: [{ id: "priced-runtime", imajin: { connector: "anthropic" } }] });
    await registered.cache.refresh();
    expect((await provider.prepareDynamicModel({ modelId: "priced-runtime" })).cost)
      .toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(await provider.prepareDynamicModel({ modelId: "priced-runtime" }))
      .toMatchObject({ contextWindow: 16_384, maxTokens: 2_048 });
    expect(await provider.prepareDynamicModel({ modelId: "not-offered" })).toBeUndefined();
  });
});

describe("buildImajinStatusSnapshot", () => {
  it("reports catalog, last discovery, and healthz from the given state", () => {
    const cacheState = {
      models: projectImajinCatalogRows(TWO_ROW_KERNEL_RESPONSE),
      fetchedAtMs: 1_700_000_000_000,
      outcome: "ok" as const,
      lastGoodAtMs: 1_700_000_000_000,
    };
    const snapshot = buildImajinStatusSnapshot({
      baseUrl: "http://127.0.0.1:8787/openai/v1",
      cacheState,
      healthz: { ok: true, status: 200, body: { status: "ok" } },
    });

    expect(snapshot.catalog).toEqual([
      { ref: "imajin/grok-model", id: "grok-model", name: "grok-model (via xai)", connector: "xai" },
      {
        ref: "imajin/gpt-model",
        id: "gpt-model",
        name: "gpt-model (via openai)",
        connector: "openai",
      },
    ]);
    expect(snapshot.lastDiscovery).toMatchObject({ outcome: "ok", modelCount: 2 });
    expect(snapshot.healthz).toEqual({ ok: true, status: 200, body: { status: "ok" } });
  });

  it("reports outcome 'never' and an empty catalog before any discovery has run", () => {
    const snapshot = buildImajinStatusSnapshot({
      baseUrl: "http://127.0.0.1:8787/openai/v1",
      cacheState: null,
      healthz: { ok: false, error: "connect refused" },
    });

    expect(snapshot.catalog).toEqual([]);
    expect(snapshot.lastDiscovery).toMatchObject({ outcome: "never", fetchedAt: null, modelCount: 0 });
    expect(snapshot.healthz.ok).toBe(false);
  });
});
