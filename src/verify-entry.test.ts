import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ capture: vi.fn(), register: vi.fn() }));
vi.mock("openclaw/plugin-sdk/plugin-entry", () => ({ definePluginEntry: (entry: unknown) => entry }));
vi.mock("./verify-artifact.js", () => ({ captureLoadedArtifact: mocks.capture }));
vi.mock("./agent-plugin.js", () => ({ registerAgentPlugin: mocks.register }));

beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); });
describe("lazy entry evidence", () => {
  it("does no capture at import, then shares one asynchronous registration snapshot", async () => {
    const snapshot = Promise.resolve(undefined);
    mocks.capture.mockReturnValue(snapshot);
    const { default: plugin } = await import("../index.js");
    expect(mocks.capture).not.toHaveBeenCalled();
    const api = { pluginConfig: { agents: {} } };
    plugin.register(api);
    plugin.register(api);
    expect(mocks.capture).toHaveBeenCalledOnce();
    expect(mocks.register).toHaveBeenCalledTimes(2);
    expect(mocks.register.mock.calls[0][2]).toBeInstanceOf(Promise);
    expect(mocks.register.mock.calls[1][2]).toBe(mocks.register.mock.calls[0][2]);
  });
  it("does not capture invalid config and does not leak asynchronous evidence failures", async () => {
    mocks.capture.mockRejectedValue(new Error("private diagnostic"));
    const { default: plugin } = await import("../index.js");
    expect(() => plugin.register({ pluginConfig: {} })).toThrow("map mode required");
    expect(mocks.capture).not.toHaveBeenCalled();
    plugin.register({ pluginConfig: { agents: {} } });
    await expect(mocks.register.mock.calls[0][2]).resolves.toBeUndefined();
  });
});
