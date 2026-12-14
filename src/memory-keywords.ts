import { constants } from "node:fs";
import { lstat, readdir, open, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const MAX_FILES = 200;
const MAX_FILE_BYTES = 256_000;
const MAX_TOTAL_BYTES = 2_000_000;
interface KeywordArgs { query?: unknown; maxResults?: unknown; minScore?: unknown }
interface KeywordHit {
  path: string; startLine: number; endLine: number; score: number; snippet: string; source: string;
}

function searchParameters(args: KeywordArgs) {
  if (typeof args?.query !== "string" || !args.query.trim() || args.query.length > 4096) throw new Error("Invalid query");
  const terms = [...new Set(args.query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [])];
  if (!terms.length || terms.length > 128) throw new Error("Invalid query");
  const limit = args.maxResults === undefined ? 6 : args.maxResults;
  const minScore = args.minScore === undefined ? 0 : args.minScore;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 200
    || typeof minScore !== "number" || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) throw new Error("Invalid search bounds");
  return { terms, limit, minScore };
}

async function readBoundedFile(path: string, expected: { ino: number; dev: number }): Promise<string | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== expected.ino || stat.dev !== expected.dev || stat.size > MAX_FILE_BYTES) return;
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead > MAX_FILE_BYTES ? undefined : buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function memoryFiles(root: string): Promise<string[]> {
  const files = ["MEMORY.md", "memory.md"];
  const memory = join(root, "memory");
  const directory = await lstat(memory).catch(() => undefined);
  if (directory?.isDirectory() && !directory.isSymbolicLink()) {
    const entries = await readdir(memory, { withFileTypes: true });
    files.push(...entries.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => `memory/${entry.name}`).sort().slice(0, MAX_FILES - files.length));
  }
  return files;
}

function keywordHits(text: string, file: string, terms: string[], minScore: number): KeywordHit[] {
  const lines = text.split("\n");
  const hits: KeywordHit[] = [];
  for (let start = 0; start < lines.length; start += 12) {
    const snippet = lines.slice(start, start + 12).join("\n").slice(0, 2000);
    const lower = snippet.toLowerCase();
    const score = terms.filter((term) => lower.includes(term)).length / terms.length;
    if (score > 0 && score >= minScore) hits.push({
      path: file, startLine: start + 1, endLine: Math.min(start + 12, lines.length), score, snippet, source: "memory",
    });
  }
  return hits;
}

/** Read-only, bounded workspace-memory recall; never sessions, extraPaths, or symlinks. */
export async function searchWorkspaceKeywords(workspace: string, args: KeywordArgs) {
  const { terms, limit, minScore } = searchParameters(args);
  const root = await realpath(workspace);
  const results: KeywordHit[] = [];
  let bytes = 0;
  for (const file of await memoryFiles(root)) {
    const path = join(root, file);
    const stat = await lstat(path).catch(() => undefined);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) continue;
    const canonical = await realpath(path);
    if (relative(root, canonical).startsWith(`..${sep}`) || relative(root, canonical) === "..") continue;
    bytes += stat.size;
    if (bytes > MAX_TOTAL_BYTES) break;
    const text = await readBoundedFile(canonical, stat).catch(() => undefined);
    if (text === undefined) continue;
    results.push(...keywordHits(text, file, terms, minScore));
  }
  const ranked = [...results].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine);
  return ranked.slice(0, limit);
}
