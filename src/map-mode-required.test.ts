import { afterEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";

vi.mock("openclaw/plugin-sdk/plugin-entry", () => ({ definePluginEntry: (entry: unknown) => entry }));
const registerMap = vi.hoisted(() => vi.fn());
vi.mock("./agent-plugin.js", () => ({ registerAgentPlugin: registerMap }));
import plugin from "../index.js";

afterEach(() => vi.clearAllMocks());

describe("required agent map retirement boundary", () => {
  it.each([
    undefined, null, {}, { did: "did:imajin:old", keypairPath: "/must-not-read" },
    { agents: undefined }, { agents: null }, { agents: [] }, { agents: "invalid" }, { agents: 1 },
  ])(
    "refuses no-agents configuration before registering authority %#", (pluginConfig) => {
      const api = { pluginConfig, registerTool: vi.fn(), registerProvider: vi.fn(), registerService: vi.fn() };
      const before = JSON.stringify(pluginConfig);
      expect(() => plugin.register(api)).toThrow(
        /map mode required: configure plugins\.entries\.imajin\.config\.agents\.<agentId>.*sealed keypair SecretRef/,
      );
      expect(registerMap).not.toHaveBeenCalled();
      for (const method of [api.registerTool, api.registerProvider, api.registerService]) {
        expect(method).not.toHaveBeenCalled();
      }
      expect(JSON.stringify(pluginConfig)).toBe(before);
    },
  );

  it("requires an own agents property, not an inherited authority switch", () => {
    expect(() => plugin.register({ pluginConfig: Object.create({ agents: {} }) })).toThrow("map mode required");
    expect(registerMap).not.toHaveBeenCalled();
  });

  it("passes map config unchanged without inspecting retired top-level identity", () => {
    const config = { agents: {} };
    for (const name of ["did", "keypairPath", "actAs", "warp", "wsNotifications"]) {
      Object.defineProperty(config, name, { get() { throw new Error("Retired key was read"); } });
    }
    Object.freeze(config);
    const api = { pluginConfig: config };
    plugin.register(api);
    expect(registerMap.mock.calls[0][0]).toBe(api);
    expect(registerMap.mock.calls[0][1]).toBe(config);
  });

  it("documents the boot error and does not retain any legacy entry runtime", async () => {
    const entry = await readFile(new URL("../index.ts", import.meta.url), "utf8");
    expect(entry).not.toMatch(/new ImajinClient|createImajinDefaultRouter|registerImajinProvider|mode: "legacy"/);
    expect(entry).toContain("map mode required");
  });
});
