/**
 * OpenClaw Imajin Plugin.
 * Agent-owned authority is configured only through
 * plugins.entries.imajin.config.agents.<agentId> (sealed keypair SecretRefs).
 * The plugin never migrates or writes operator configuration.
 */
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { registerAgentPlugin } from "./src/agent-plugin.js";
import { captureLoadedArtifact } from "./src/verify-artifact.js";

let loadedArtifact: Promise<Awaited<ReturnType<typeof captureLoadedArtifact>> | undefined> | undefined;

export default definePluginEntry({
  id: "imajin",
  name: "Imajin Network",
  description:
    "Connect to the Imajin sovereign identity and settlement network. " +
    "Provides tools for identity lookup, attestations, .fair attribution, " +
    "MJNx/MJN settlement, and network discovery.",

  register(api: any) {
    const config = api.pluginConfig;
    if (!config || !Object.hasOwn(config, "agents")
      || !config.agents || typeof config.agents !== "object" || Array.isArray(config.agents)) {
      throw new Error(
        "[imajin-plugin] map mode required: configure plugins.entries.imajin.config.agents.<agentId> " +
        "with did, sealed keypair SecretRef (store or exec), and optional actAs; " +
        "select gatewayAgent for gateway features. Legacy top-level identity is no longer supported. " +
        "See README.md: Required agent map and migration. Operator config is never rewritten.",
      );
    }
    loadedArtifact ??= captureLoadedArtifact(import.meta.url).catch(() => undefined);
    registerAgentPlugin(api, config, loadedArtifact);
  },
});
