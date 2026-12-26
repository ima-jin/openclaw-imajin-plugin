import { mkdtempSync, mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { captureLoadedArtifact, resolveArtifactGit, verifyArtifact, type LoadedArtifact } from "./verify-artifact.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "verify-artifact-"));
  mkdirSync(join(root, "dist")); mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
  writeFileSync(join(root, "index.ts"), "source");
  writeFileSync(join(root, "src/runtime.ts"), "source");
  writeFileSync(join(root, "dist/index.js"), "compiled");
  const time = Date.now() / 1000;
  utimesSync(join(root, "index.ts"), time - 10, time - 10);
  utimesSync(join(root, "src/runtime.ts"), time - 10, time - 10);
  const loaded: LoadedArtifact = { root, entry: join(root, "dist/index.js"), version: "1.2.3",
    commit: "abcdef1234567890", clean: true, loadedAt: Date.now(), entryMtime: statSync(join(root, "dist/index.js")).mtimeMs };
  return { root, loaded, install: { source: "path", installPath: root } };
}
describe("loaded plugin evidence", () => {
  it("captures the real entry, version and registration time asynchronously", async () => {
    const f = fixture();
    const loaded = await captureLoadedArtifact(pathToFileURL(f.loaded.entry).href);
    expect(loaded).toMatchObject({ root: f.root, entry: f.loaded.entry, version: "1.2.3" });
  });
  it("uses embedded version and SHA rather than a later checkout's manifest/HEAD", async () => {
    const f = fixture();
    writeFileSync(join(f.root, "dist/build-info.json"), JSON.stringify({
      version: "0.2.0", commit: "aaaaaaa1234567890", describe: "v0.2.0", clean: true,
    }));
    const loaded = await captureLoadedArtifact(pathToFileURL(f.loaded.entry).href, async () => undefined);
    expect(loaded).toMatchObject({ version: "0.2.0", commit: "aaaaaaa1234567890", describe: "v0.2.0", clean: false });
    expect(verifyArtifact(loaded, "v0.2.0", f.install)).toMatchObject({
      status: "PASS", evidence: { loadedVersion: "0.2.0", loadedDescribe: "v0.2.0" },
    });
    expect(verifyArtifact(loaded, "aaaaaaa", f.install).status).toBe("FAIL");
  });
  it("explains why a load-path checkout is not a recorded install and names the migration dependency", () => {
    const f = fixture();
    expect(verifyArtifact(f.loaded, "abcdef1", undefined)).toMatchObject({
      status: "FAIL", reason: expect.stringMatching(/plugins\.load\.paths.*#266/),
    });
  });
  it("selects an executable fallback only from the fixed absolute allowlist", async () => {
    const available = vi.fn(async (path: string) => path === "/usr/local/bin/git");
    expect(await resolveArtifactGit(available)).toBe("/usr/local/bin/git");
    expect(available.mock.calls.map(([path]) => path)).toEqual(["/usr/bin/git", "/bin/git", "/usr/local/bin/git"]);
  });
  it("fails SHA verification closed when no allowlisted git is available", async () => {
    expect(await resolveArtifactGit(async () => false)).toBeUndefined();
    const f = fixture();
    const loaded = await captureLoadedArtifact(pathToFileURL(f.loaded.entry).href, async () => undefined);
    expect(loaded).toMatchObject({ commit: null, clean: false });
    expect(verifyArtifact(loaded, "abcdef1", f.install).status).toBe("FAIL");
  });
  it.each(["abcdef1", "1.2.3", "v1.2.3"])("matches explicit expected commit/version %s", (expectation) => {
    const f = fixture();
    expect(verifyArtifact(f.loaded, expectation, f.install).status).toBe("PASS");
  });
  it.each([undefined, "", " ", "1234567", "1.2.4", "v01.2.3", "v1.2", "v1.2.3; id"])("fails missing/mismatched expectation %s", (expectation) => {
    const f = fixture();
    expect(verifyArtifact(f.loaded, expectation, f.install).status).toBe("FAIL");
  });
  it.each([undefined, {}, { source: "path", installPath: "/other" }])("requires a matching install record %j", (install) => {
    const f = fixture();
    expect(verifyArtifact(f.loaded, "abcdef1", install).status).toBe("FAIL");
  });
  it("does not mistake a dirty module load for expected HEAD", () => {
    const f = fixture(); f.loaded.clean = false;
    expect(verifyArtifact(f.loaded, "abcdef1", f.install).status).toBe("FAIL");
  });
  it("flags source newer than dist and reports the loaded entry", () => {
    const f = fixture();
    const future = Date.now() / 1000 + 10;
    utimesSync(join(f.root, "src/runtime.ts"), future, future);
    expect(verifyArtifact(f.loaded, "abcdef1", f.install)).toMatchObject({
      status: "FAIL", reason: expect.stringContaining("older than source"), evidence: { loadedEntry: f.loaded.entry },
    });
  });
  it("requires reload after dist changes on disk", () => {
    const f = fixture();
    const future = Date.now() / 1000 + 10;
    utimesSync(f.loaded.entry, future, future);
    expect(verifyArtifact(f.loaded, "abcdef1", f.install).status).toBe("FAIL");
  });
  it("does not claim a source entry is the deployed dist artifact", () => {
    const f = fixture(); f.loaded.entry = join(f.root, "index.ts");
    expect(verifyArtifact(f.loaded, "abcdef1", f.install).status).toBe("FAIL");
  });
});
