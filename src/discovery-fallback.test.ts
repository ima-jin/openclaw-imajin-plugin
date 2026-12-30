import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { AgentCatalogs } from "./agent-catalogs.js";
import type { AgentIdentity } from "./agent-identities.js";
import { ImajinClient } from "./client.js";
import { AgentInferenceAuth } from "./inference-auth.js";
import { createAgentModelsFetcher } from "./inference-discovery.js";
import { createImajinDefaultRouter } from "./imajin-default-routing.js";
import { ImajinCatalogCache, ImajinDiscoveryError, registerImajinProvider } from "./imajin-provider.js";

const list = { data: [{ id: "a", imajin: { connector: "xai", picked: true } }] };
const logger = { info: vi.fn(), warn: vi.fn() };
const outage = new ImajinDiscoveryError("unreachable", "timeout");
function identity(id: string): AgentIdentity {
  return {
    config: { did: `did:imajin:${id}`, keypair: { source: "store", provider: "sealed", id } },
    signer: { did: `did:imajin:${id}`, signChallenge: async () => "unused" },
    client: new ImajinClient({ nodeUrl: "https://kernel.invalid" }),
  };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("bounded discovery fallback boundaries (#273)", () => {
  it.each([401, 403, 404, 429])("does not downgrade HTTP %s to transport when its body is unreadable", async (status) => {
    const main = identity("main");
    const auth = new AgentInferenceAuth("https://kernel.invalid", () => main);
    vi.spyOn(auth, "credential").mockResolvedValue({ token: "fixture-token", expiresAt: Date.now() + 60_000 });
    const wire = vi.fn().mockResolvedValue(Response.json(list));
    const cache = new ImajinCatalogCache(
      createAgentModelsFetcher(auth, "main", "https://kernel.invalid", "/models", wire),
      60_000, Date.now, logger);
    await cache.refresh();
    const refused = Response.json({}, { status });
    vi.spyOn(refused, "text").mockRejectedValue(new Error("private body failure"));
    wire.mockResolvedValue(refused);
    await cache.refresh();
    expect(cache.admissionFailure()).toContain(status === 401 || status === 403
      ? "approval-revoked-or-refused" : "route-error");
    expect(cache.admissionFailure()).toContain(`HTTP ${status}`);
    expect(cache.admissionFailure()).not.toContain("private body failure");
    wire.mockRejectedValue(new Error("timeout"));
    await cache.refresh();
    expect(cache.admissionFailure()).toContain(`HTTP ${status}`);
  });

  it.each(["other-agent", "signer-generation", "act-as", "cleared"] as const)(
    "does not borrow a last-good catalog across %s", async (boundary) => {
      const fetcher = vi.fn().mockResolvedValue(list);
      let current = identity("main");
      const other = identity("other");
      const auth = new AgentInferenceAuth("https://kernel.invalid", (id) => id === "main" ? current : other);
      const catalogs = new AgentCatalogs(auth, "https://kernel.invalid", "/models", { fetcher, logger });
      const old = await catalogs.forAgent("main");
      await old.get();
      fetcher.mockRejectedValue(outage);
      if (boundary === "signer-generation") current = identity("main");
      if (boundary === "act-as") current.config.actAs = "did:imajin:new-principal";
      if (boundary === "cleared") catalogs.clear();
      const next = await catalogs.forAgent(boundary === "other-agent" ? "other" : "main");
      await next.get();
      expect(next.admissionFailure()).toContain("catalog-never-loaded");
      if (boundary !== "other-agent") expect(() => old.admissionFailure()).toThrow();
    });

  it("wires configured staleness through agent caches and both provider catalog entry points", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const main = identity("main");
    const definitions: any[] = [];
    const fetcher = vi.fn().mockResolvedValue(list);
    const provider = registerImajinProvider({ registerProvider: (definition) => definitions.push(definition) },
      { modelDiscovery: { maxStaleMs: 1234 } }, {
        nodeUrl: "https://kernel.invalid", gatewayAgent: "main", agentIds: ["main"],
        getIdentity: () => main, fetcher, logger,
      });
    const cache = await provider.cacheForAgent("main");
    await cache.refresh();
    fetcher.mockRejectedValue(outage);
    await cache.refresh();
    expect((await definitions[0].catalog.run()).provider.models[0].id).toBe("a");
    expect(await definitions[0].prepareDynamicModel({ modelId: "a" })).toMatchObject({ id: "a" });
    vi.setSystemTime(Date.now() + 1234);
    await expect(definitions[0].catalog.run()).rejects.toThrow("transport-unavailable-stale-window-expired");
    await expect(definitions[0].prepareDynamicModel({ modelId: "a" }))
      .rejects.toThrow("transport-unavailable-stale-window-expired");
    // Diagnostic status still retains the same last-good model.
    expect(provider.cache.peek()?.models[0].id).toBe("a");
  });

  it("does not let a pre-unseal in-flight response clear a newer revocation", async () => {
    const fetcher = vi.fn().mockResolvedValue(list);
    const cache = new ImajinCatalogCache(fetcher, 60_000, Date.now, logger);
    await cache.refresh();
    let finish!: (value: unknown) => void;
    fetcher.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = cache.refresh();
    cache.invalidate(true);
    expect(cache.admissionFailure()).toContain("approval-revoked-or-refused");
    finish(list);
    await pending;
    expect(cache.admissionFailure()).toContain("approval-revoked-or-refused");
    fetcher.mockRejectedValue(outage);
    await cache.get();
    expect(cache.admissionFailure()).toContain("approval-revoked-or-refused");
    fetcher.mockResolvedValue(list);
    await cache.refresh();
    expect(cache.admissionFailure()).toBeUndefined();
  });

  it("denies a revoked live policy even after routing admitted a transport fallback", async () => {
    const fetcher = vi.fn().mockResolvedValue(list);
    const cache = new ImajinCatalogCache(fetcher, 60_000, Date.now, logger);
    await cache.refresh();
    fetcher.mockRejectedValue(outage);
    await cache.refresh();
    const config = { agents: { defaults: { modelPolicy: { allow: ["imajin/a"] } } } };
    const router = createImajinDefaultRouter({
      cache, cacheForAgent: async () => cache, hasIdentity: () => true,
      baseUrl: "http://proxy.invalid", getConfig: () => config, probe: async () => ({ ok: true }),
    });
    const ctx = { agentId: "main", runId: "run", modelProviderId: "imajin", modelId: "default" };
    expect(await router.beforeModelResolve({}, ctx)).toMatchObject({ modelOverride: "a" });
    expect(await router.beforeAgentRun({}, ctx)).toBeUndefined();
    config.agents.defaults.modelPolicy.allow = ["imajin/b"];
    const prompt = "keep the original\nmessage intact";
    expect(await router.beforeAgentRun({ prompt }, ctx)).toMatchObject({
      outcome: "block", message: expect.stringContaining(`Unsent text (not delivered):\n${prompt}`),
    });
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining(prompt));
  });

  it("fails closed on a backwards clock during an outage", async () => {
    let now = 100;
    const fetcher = vi.fn().mockResolvedValue(list);
    const cache = new ImajinCatalogCache(fetcher, 60_000, () => now, logger);
    await cache.refresh();
    fetcher.mockRejectedValue(outage);
    now = 99;
    await cache.refresh();
    expect(cache.admissionFailure()).toContain("stale-window-expired");
  });

  it("publishes the staleness validation and default in the discovery manifest", () => {
    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    expect(manifest.configSchema.properties.modelDiscovery.properties.maxStaleMs).toMatchObject({
      type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 1_800_000,
    });
    expect(manifest.configSchema.properties.sessionCommands.properties.maxStaleMs).toBeUndefined();
  });
});
