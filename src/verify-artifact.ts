import { execFile } from "node:child_process";
import { constants, readdirSync, statSync } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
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
  describe?: string | null;
}
const execute = promisify(execFile);
const GIT_PATHS = ["/usr/bin/git", "/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"] as const;
async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    const info = await stat(path);
    return info.isFile() && (info.mode & 0o022) === 0;
  } catch { return false; }
}
/** Never search an inherited PATH or execute a relative/missing candidate. */
export async function resolveArtifactGit(available = executable): Promise<string | undefined> {
  for (const path of GIT_PATHS) {
    if (await available(path)) return path;
  }
}

/** Snapshot at first registration, never infer a loaded revision at verify time. */
export async function captureLoadedArtifact(
  entryUrl: string, findGit = resolveArtifactGit,
): Promise<LoadedArtifact> {
  const loadedAt = Date.now();
  const entry = fileURLToPath(entryUrl);
  const root = dirname(entry).endsWith("/dist") ? dirname(dirname(entry)) : dirname(entry);
  const [info, manifest] = await Promise.all([stat(entry), readFile(join(root, "package.json"), "utf8")]);
  let build: { version: string; commit: string | null; clean: boolean; describe: string | null } | undefined;
  try { build = JSON.parse(await readFile(join(dirname(entry), "build-info.json"), "utf8")); }
  catch { /* Older/source-based installations have no embedded build evidence. */ }
  let commit: string | null = null;
  let clean = false;
  try {
    const git = await findGit();
    if (git) {
      const options = { encoding: "utf8" as const, timeout: 5_000, maxBuffer: 1024 * 1024 };
      const head = await execute(git, ["-C", root, "rev-parse", "HEAD"], options);
      const status = await execute(git, ["-C", root, "status", "--porcelain", "--untracked-files=normal"], options);
      const after = await execute(git, ["-C", root, "rev-parse", "HEAD"], options);
      if (head.stdout.trim() === after.stdout.trim()) {
        commit = head.stdout.trim();
        clean = !status.stdout.trim();
      }
    }
  } catch { /* Missing git or failed evidence never authorizes a SHA match. */ }
  return { entry, root, commit: build ? build.commit : commit,
    clean: build ? build.clean && clean && build.commit === commit : clean, loadedAt,
    describe: build?.describe ?? null,
    entryMtime: info.mtimeMs, version: build?.version ?? JSON.parse(manifest).version };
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
    loadedVersion: loaded.version, loadedDescribe: loaded.describe ?? null,
    loadedAt: new Date(loaded.loadedAt).toISOString() };
  if (typeof expected !== "string" || !expected.trim()) return fail("--expect <sha|version> is required", evidence);
  if (!install || typeof install !== "object" || !["path", "npm", "archive", "git", "clawhub"].includes(install.source)
    || typeof install.installPath !== "string" || resolve(install.installPath) !== resolve(loaded.root)) {
    return fail("Plugin has no matching install record; plugins.load.paths alone does not record an install. Recorded local-checkout migration is tracked in #266", evidence);
  }
  const sha = /^[a-f0-9]{7,40}$/i.test(expected);
  if (!sha && !/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(expected)) {
    return fail("--expect must be a 7–40 character SHA or vX.Y.Z version", evidence);
  }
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
