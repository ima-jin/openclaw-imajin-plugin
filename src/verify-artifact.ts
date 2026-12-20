import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fail, pass } from "./verify.js";

export interface LoadedArtifact {
  entry: string;
  root: string;
  version: string;
  commit: string | null;
  clean: boolean;
  loadedAt: number;
  entryMtime: number;
}
/** Snapshot at entry-module evaluation, never infer a loaded revision at verify time. */
export function captureLoadedArtifact(entryUrl: string): LoadedArtifact {
  const entry = fileURLToPath(entryUrl);
  const root = dirname(entry).endsWith("/dist") ? dirname(dirname(entry)) : dirname(entry);
  let commit: string | null = null;
  let clean = false;
  try {
    commit = execFileSync("/usr/bin/git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    clean = !execFileSync("/usr/bin/git", ["-C", root, "status", "--porcelain", "--untracked-files=normal"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { /* Non-git installs must match an explicit package version instead. */ }
  return { entry, root, commit, clean, loadedAt: Date.now(),
    entryMtime: statSync(entry).mtimeMs, version: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version };
}

function newestSource(root: string): number {
  const walk = (directory: string): number[] => readdirSync(directory, { withFileTypes: true }).flatMap((item) => {
    const path = join(directory, item.name);
    if (item.isDirectory()) return walk(path);
    return item.name.endsWith(".ts") && !item.name.endsWith(".test.ts") ? [statSync(path).mtimeMs] : [];
  });
  return Math.max(statSync(join(root, "index.ts")).mtimeMs, ...walk(join(root, "src")));
}

export function verifyArtifact(loaded: LoadedArtifact, expected: unknown, install: any) {
  const evidence = { loadedEntry: loaded.entry, loadedCommit: loaded.commit,
    loadedVersion: loaded.version, loadedAt: new Date(loaded.loadedAt).toISOString() };
  if (typeof expected !== "string" || !expected.trim()) return fail("--expect <sha|version> is required", evidence);
  if (!install || typeof install !== "object" || !["path", "npm", "archive", "git", "clawhub"].includes(install.source)
    || typeof install.installPath !== "string" || resolve(install.installPath) !== resolve(loaded.root)) {
    return fail("Plugin has no matching install record", evidence);
  }
  const sha = /^[a-f0-9]{7,40}$/i.test(expected);
  const matches = sha ? loaded.clean && loaded.commit?.startsWith(expected.toLowerCase())
    : expected.replace(/^v/, "") === loaded.version;
  if (!matches) return fail("Loaded plugin differs from expected commit or version (or worktree was dirty)", evidence);
  if (!loaded.entry.endsWith("/dist/index.js")) return fail("Loaded entry is not dist/index.js; build then reloadAndResume", evidence);
  try {
    if (statSync(loaded.entry).mtimeMs !== loaded.entryMtime || loaded.entryMtime < newestSource(loaded.root)) {
      return fail("Loaded dist is changed or older than source; npm run build then plugins reloadAndResume", evidence);
    }
  } catch { return fail("not automatable: source/build freshness unavailable", evidence); }
  return pass("Loaded artifact matches expectation, install record and source freshness", evidence);
}
