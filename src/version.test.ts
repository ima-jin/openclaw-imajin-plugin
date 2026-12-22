import { afterEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("node:fs", () => ({ readFileSync: mocks.read }));
afterEach(() => { vi.resetModules(); mocks.read.mockReset(); });
describe("build-time runtime version", () => {
  it("freezes build metadata and formats startup version, SHA and description", async () => {
    mocks.read.mockReturnValue(JSON.stringify({ version: "0.2.0", sha: "abcdef1", commit: "abcdef1234567",
      describe: "v0.2.0", clean: true }));
    const { pluginVersion, pluginStartupLine } = await import("./version.js");
    mocks.read.mockReturnValue('{"version":"9.9.9"}');
    expect(pluginVersion.version).toBe("0.2.0");
    expect(Object.isFrozen(pluginVersion)).toBe(true);
    expect(pluginStartupLine()).toBe("[imajin-plugin] loaded v0.2.0 (abcdef1; v0.2.0)");
    expect(mocks.read).toHaveBeenCalledOnce();
  });
  it("keeps source package version without inventing git provenance", async () => {
    mocks.read.mockImplementationOnce(() => { throw new Error("no build"); }).mockReturnValue('{"version":"0.1.0"}');
    const { pluginVersion } = await import("./version.js");
    expect(pluginVersion).toEqual({ version: "0.1.0", sha: null, commit: null, describe: null, clean: false });
  });
  it("does not prevent diagnostics when all metadata is missing", async () => {
    mocks.read.mockImplementation(() => { throw new Error("no metadata"); });
    const { pluginStartupLine } = await import("./version.js");
    expect(pluginStartupLine()).toContain("vunknown (unknown sha; no git description)");
  });
});
