import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Exercise published core, not a copied resolver or a mocked synthetic hook.
// #209 tracks the published-core restricted-path synthetic-auth behavior.
const core = resolve(process.env.IMAJIN_OPENCLAW_ROOT ?? "");
assert.equal(JSON.parse(await readFile(join(core, "package.json"), "utf8")).version, "2026.12.13");
const root = await mkdtemp(join(tmpdir(), "imajin-provider-auth-"));
process.env.OPENCLAW_STATE_DIR = join(root, "state");
const fixture = join(root, "plugin");
await mkdir(fixture);
await writeFile(join(fixture, "package.json"), JSON.stringify({
  name: "imajin-provider-auth-fixture", version: "0.0.0", type: "module",
  openclaw: { extensions: ["./index.ts"] },
}));
await writeFile(join(fixture, "openclaw.plugin.json"), JSON.stringify({
  id: "imajin", providers: ["imajin"],
  configSchema: { type: "object", properties: {}, additionalProperties: false },
}));
const providerSource = fileURLToPath(new URL("../src/imajin-provider.ts", import.meta.url));
await writeFile(join(fixture, "index.ts"), `
import { registerImajinProvider } from ${JSON.stringify(providerSource)};
export default { id: "imajin", register(api) {
  registerImajinProvider(api, undefined, {
    fetcher: async () => ({ data: [{ id: "claude-sonnet-5-5", owned_by: "anthropic" }] }),
    logger: { info() {}, warn() {} },
  });
} };
`);
const { loadOpenClawPlugins } = await import(pathToFileURL(join(core, "dist/plugins/loader.js")).href);
// Hashed module/export belongs to this exact published version, asserted above.
const { r: getApiKeyForModelCore } = await import(
  pathToFileURL(join(core, "dist/model-auth-B1uUnPUJ.mjs")).href
);
const cfg = {
  agents: { list: [
    { id: "main", default: true },
    { id: "artifact", model: { primary: "imajin/claude-sonnet-5-5", fallbacks: [] } },
  ] },
  plugins: {
    allow: ["imajin"], load: { paths: [fixture] },
    entries: { imajin: { enabled: true } }, slots: { memory: "none" },
  },
};
const registry = loadOpenClawPlugins({
  config: cfg, workspaceDir: root, onlyPluginIds: ["imajin"], cache: false,
  logger: { info() {}, warn() {}, error() {}, debug() {} },
});
assert.deepEqual(registry.providers.map(({ provider }) => provider.id), ["imajin"],
  JSON.stringify(registry.diagnostics));
const provider = registry.providers.find(({ provider }) => provider.id === "imajin").provider;
assert.equal((await provider.catalog.run()).provider.models[0].id, "claude-sonnet-5-5");
const marker = provider.resolveSyntheticAuth().apiKey;
await Promise.all(["main", "artifact"].map(async (agentId) => {
  const agentDir = join(root, "state", "agents", agentId, "agent");
  await mkdir(agentDir, { recursive: true });
  const store = { version: 1, profiles: {} };
  const params = {
    model: { id: "claude-sonnet-5-5", provider: "imajin", api: "anthropic-messages",
      baseUrl: "http://127.0.0.1:8787/anthropic" },
    cfg, store, agentDir, workspaceDir: root,
  };
  const auth = await getApiKeyForModelCore(params);
  assert.equal(auth.apiKey, marker);
  assert.equal(auth.mode, "api-key");
  assert.match(auth.source, /imajin calling-agent signing/);
  // #172's latest ruling: do not disguise the remaining restricted-path core
  // gap with seeded profiles, a provider-config projection or a marker change.
  await assert.rejects(
    getApiKeyForModelCore({ ...params, allowAuthProfileFallback: false }),
    (error) => error.code === "missing-provider-auth",
  );
  assert.deepEqual(store.profiles, {});
}));
assert.equal(cfg.models, undefined, "No manual catalog-to-config projection");
console.log("2026.12.13: main + artifact empty-store synthetic auth passed; restricted-path core gap reproduced");
