import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { trustedTool } from './trusted-tool.mjs';

let commit = null;
let describe = null;
let clean = false;
try {
  const executable = trustedTool('git');
  const git = (...args) => execFileSync(executable, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  commit = git('rev-parse', 'HEAD');
  clean = !git('status', '--porcelain', '--untracked-files=normal');
  try { describe = git('describe', '--tags', '--match', 'v[0-9]*', '--always', '--dirty'); }
  catch { /* Commit SHA remains useful when tags are unavailable. */ }
} catch { /* Archive builds retain a version without claiming a git revision. */ }
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
writeFileSync(new URL('../dist/build-info.json', import.meta.url),
  `${JSON.stringify({ version, commit, sha: commit?.slice(0, 7) ?? null, describe, clean }, null, 2)}\n`);
