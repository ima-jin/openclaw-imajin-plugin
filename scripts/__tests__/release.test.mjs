import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { nextVersion, tagRelease } from '../release.mjs';

const root = resolve(import.meta.dirname, '../..');
const script = join(root, 'scripts/release.mjs');
const workflow = name => parse(readFileSync(join(root, `.github/workflows/${name}.yml`), 'utf8'));
const rawGit = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function fixtureCommit(cwd, tree, parents, message) {
  // Synthetic object data, not the runner/user's git identity. No git config,
  // --author, or author/committer environment overrides in CI.
  const object = `tree ${tree}\n${parents.map(sha => `parent ${sha}\n`).join('')}`
    + 'author Release fixture <fixture@example.invalid> 1700000000 +0000\n'
    + 'committer Release fixture <fixture@example.invalid> 1700000000 +0000\n\n'
    + `${message}\n`;
  const sha = execFileSync('git', ['hash-object', '-w', '-t', 'commit', '--stdin'], {
    cwd, input: object, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  rawGit(cwd, 'update-ref', 'HEAD', sha);
  return sha;
}
function git(cwd, ...args) {
  const [command] = args;
  if (command === 'commit') {
    const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, encoding: 'utf8' });
    const parents = head.status === 0 ? [head.stdout.trim()] : [];
    const actualParents = args.includes('--amend')
      ? rawGit(cwd, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').slice(1) : parents;
    return fixtureCommit(cwd, rawGit(cwd, 'write-tree'), actualParents, args[args.indexOf('-m') + 1]);
  }
  if (command === 'merge') {
    const other = args[args.indexOf('--no-ff') + 1];
    const parents = [rawGit(cwd, 'rev-parse', 'HEAD'), rawGit(cwd, 'rev-parse', other)];
    const sha = fixtureCommit(cwd, rawGit(cwd, 'merge-tree', '--write-tree', ...parents), parents, args[args.indexOf('-m') + 1]);
    rawGit(cwd, 'reset', '--hard', sha);
    return sha;
  }
  return rawGit(cwd, ...args);
}
const manifest = (cwd, name) => JSON.parse(readFileSync(join(cwd, name), 'utf8'));
function fixture(pluginVersion = true) {
  const cwd = mkdtempSync(join(tmpdir(), 'release264-'));
  git(cwd, 'init', '-b', 'main');
  const files = {
    'package.json': { name: 'release-fixture', version: '0.1.0' },
    'openclaw.plugin.json': pluginVersion ? { id: 'imajin', version: '0.1.0' } : { id: 'imajin' },
    'package-lock.json': { version: '0.1.0', packages: { '': { version: '0.1.0' } } },
  };
  for (const [name, data] of Object.entries(files)) writeFileSync(join(cwd, name), JSON.stringify(data));
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', 'fixture baseline');
  return cwd;
}
function run(cwd, args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '', ...env },
  });
}
function releaseBranch(cwd, bump = 'minor') {
  const base = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'switch', '-c', 'release/v0.2.0');
  expect(run(cwd, ['bump', bump]).status).toBe(0);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', `release: v${manifest(cwd, 'package.json').version}`);
  return base;
}
const authorized = { PR_AUTHOR: 'release-app[bot]', RELEASE_APP_SLUG: 'release-app', PR_BRANCH: 'release/v0.2.0' };
afterEach(() => vi.unstubAllEnvs());

describe('release workflow dry-run', () => {
  it.each([['0.1.0', 'minor', '0.2.0'], ['1.2.3', 'patch', '1.2.4']])('bumps %s %s to %s', (version, bump, expected) => {
    expect(nextVersion(version, bump)).toBe(expected);
  });
  it.each([['01.2.3', 'patch'], ['v1.2.3', 'patch'], ['1.2', 'minor'], ['1.2.3', 'major'], ['1.2.3', 'patch; id']])(
    'rejects invalid version/bump %s %s', (version, bump) => expect(() => nextVersion(version, bump)).toThrow(),
  );
  it.each([true, false])('bumps lockfile and optional plugin version=%s, only via authorized PR', pluginVersion => {
    const cwd = fixture(pluginVersion);
    const base = releaseBranch(cwd);
    expect(manifest(cwd, 'package.json').version).toBe('0.2.0');
    expect(manifest(cwd, 'package-lock.json')).toMatchObject({ version: '0.2.0', packages: { '': { version: '0.2.0' } } });
    expect(manifest(cwd, 'openclaw.plugin.json').version).toBe(pluginVersion ? '0.2.0' : undefined);
    expect(run(cwd, ['guard', base], authorized).status).toBe(0);
  });
  it.each([
    { PR_AUTHOR: 'human' }, { RELEASE_APP_SLUG: '' }, { PR_BRANCH: 'main' }, { PR_AUTHOR: 'other-app[bot]' },
  ])('rejects unauthorized version edit %j', override => {
    const cwd = fixture();
    const base = releaseBranch(cwd);
    expect(run(cwd, ['guard', base], { ...authorized, ...override }).stderr).toContain('only be bumped');
  });
  it('allows unrelated package edits but rejects lockfile-only version edits', () => {
    const cwd = fixture();
    const base = git(cwd, 'rev-parse', 'HEAD');
    const pkg = manifest(cwd, 'package.json');
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ ...pkg, scripts: { build: 'tsc' } }));
    expect(run(cwd, ['guard', base]).status).toBe(0);
    const lock = manifest(cwd, 'package-lock.json');
    lock.packages[''].version = '0.2.0';
    writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify(lock));
    expect(run(cwd, ['guard', base]).status).not.toBe(0);
  });
  it.each(['manifest', 'files', 'message', 'skip'])('rejects inconsistent release %s', mode => {
    const cwd = fixture();
    const base = releaseBranch(cwd);
    if (mode === 'manifest') writeFileSync(join(cwd, 'openclaw.plugin.json'), '{"version":"0.1.0"}');
    if (mode === 'files') writeFileSync(join(cwd, 'unrelated.txt'), 'not a version bump');
    if (mode === 'skip') writeFileSync(join(cwd, 'package.json'), '{"version":"9.0.0"}');
    if (mode === 'message') git(cwd, 'commit', '--allow-empty', '-m', 'not a release');
    else { git(cwd, 'add', '.'); git(cwd, 'commit', '-m', 'release: v0.2.0'); }
    expect(run(cwd, ['guard', base], authorized).status).not.toBe(0);
  });
  it('refuses a duplicate tag before writing any version files', () => {
    const cwd = fixture();
    git(cwd, 'tag', 'v0.2.0');
    const before = readFileSync(join(cwd, 'package.json'), 'utf8');
    expect(run(cwd, ['bump', 'minor']).stderr).toContain('already exists');
    expect(readFileSync(join(cwd, 'package.json'), 'utf8')).toBe(before);
  });
  it.each([false, true])('tags resulting main merge SHA even after main merged into release=%s', syncMain => {
    const cwd = fixture();
    releaseBranch(cwd);
    if (syncMain) {
      git(cwd, 'switch', 'main');
      writeFileSync(join(cwd, 'other.txt'), 'main advanced');
      git(cwd, 'add', '.'); git(cwd, 'commit', '-m', 'ordinary main work');
      git(cwd, 'switch', 'release/v0.2.0');
      git(cwd, 'merge', '--no-ff', 'main', '-m', 'sync main');
    }
    git(cwd, 'switch', 'main');
    git(cwd, 'merge', '--no-ff', 'release/v0.2.0', '-m', 'Merge pull request #1 from fixture/release/v0.2.0');
    const result = run(cwd, ['detect']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`tag=v0.2.0\ntarget=${git(cwd, 'rev-parse', 'HEAD')}`);
  });
  it('supports squash releases and no-ops ordinary main commits', () => {
    const cwd = fixture();
    expect(run(cwd, ['detect']).stdout).toContain('is_release=false');
    releaseBranch(cwd);
    git(cwd, 'commit', '--amend', '-m', 'release: v0.2.0 (#42)');
    expect(run(cwd, ['detect']).stdout).toContain('tag=v0.2.0');
  });
  it.each(['missing', 'malformed', 'mismatch'])('fails loudly for %s release detection', mode => {
    const cwd = fixture();
    if (mode === 'missing') git(cwd, 'commit', '--allow-empty', '-m', 'Merge pull request #1 from fixture/release/v0.2.0');
    if (mode === 'malformed') git(cwd, 'commit', '--allow-empty', '-m', 'release: v01.2.3');
    if (mode === 'mismatch') git(cwd, 'commit', '--allow-empty', '-m', 'release: v0.2.0');
    expect(run(cwd, ['detect']).status).not.toBe(0);
  });
  it('same-SHA tag retry is a no-op; a different SHA is a hard collision', () => {
    const cwd = fixture();
    const target = git(cwd, 'rev-parse', 'HEAD');
    git(cwd, 'tag', 'v0.2.0');
    expect(run(cwd, ['tag'], { TAG: 'v0.2.0', TARGET_SHA: target }).status).toBe(0);
    git(cwd, 'commit', '--allow-empty', '-m', 'later');
    expect(run(cwd, ['tag'], { TAG: 'v0.2.0', TARGET_SHA: git(cwd, 'rev-parse', 'HEAD') }).stderr).toContain('another target');
  });
  it.each(['oops', 'v01.2.3', 'v1.2.3; id'])('rejects malformed tag %s', tag => {
    const cwd = fixture();
    expect(run(cwd, ['tag'], { TAG: tag, TARGET_SHA: git(cwd, 'rev-parse', 'HEAD') }).status).not.toBe(0);
  });
});

describe('workflow boundaries', () => {
  it.each(['new', 'existing', 'denied'])('runs release-note shell step with %s GitHub release', mode => {
    const code = workflow('tag-release').jobs['tag-release'].steps.at(-1).run;
    // Local function intercepts only this shell step: no GitHub mutation or CI dispatch.
    const stub = `gh() {
      if [ "$1" = api ]; then
        if [ "$MODE" = denied ]; then return 1; fi
        if [ "$MODE" = existing ]; then printf 'v0.2.0\\n'; fi
        return 0
      fi
      printf 'WRITE:%s\\n' "$*"
    }\n`;
    const result = spawnSync('bash', ['-e', '-c', stub + code], { encoding: 'utf8',
      env: { ...process.env, MODE: mode, TAG: 'v0.2.0', GH_REPO: 'fixture/plugin' } });
    if (mode === 'new') {
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('WRITE:release create v0.2.0 --verify-tag --generate-notes --title v0.2.0');
    } else {
      expect(result.status).toBe(mode === 'denied' ? 1 : 0);
      expect(result.stdout).not.toContain('WRITE:');
    }
  });
  it('creates an annotated tag object and publishes only its tag ref, never main', () => {
    vi.stubEnv('GH_REPO', 'fixture/plugin');
    const api = vi.fn(() => ({ sha: 'annotated-tag-object' }));
    const target = git(root, 'rev-parse', 'HEAD');
    tagRelease('v999999.0.0', target, api);
    expect(api.mock.calls).toEqual([
      ['repos/fixture/plugin/git/tags', '-f', 'tag=v999999.0.0', '-f', 'message=release: v999999.0.0', '-f', `object=${target}`, '-f', 'type=commit'],
      ['repos/fixture/plugin/git/refs', '-f', 'ref=refs/tags/v999999.0.0', '-f', 'sha=annotated-tag-object'],
    ]);
  });
  it('does not publish a ref when tag-object creation is denied', () => {
    const api = vi.fn(() => { throw new Error('denied'); });
    expect(() => tagRelease('v999999.0.0', git(root, 'rev-parse', 'HEAD'), api)).toThrow('denied');
    expect(api).toHaveBeenCalledOnce();
  });
  it.each(['', 'bad', 'a'.repeat(41)])('rejects invalid target %s without an API write', target => {
    const api = vi.fn();
    expect(() => tagRelease('v0.2.0', target, api)).toThrow('Invalid');
    expect(api).not.toHaveBeenCalled();
  });
  it('dispatches only from main, scopes App writes, keeps full history and serializes releases', () => {
    const release = workflow('release');
    expect(Object.keys(release.on)).toEqual(['workflow_dispatch']);
    expect(release.jobs.release.if).toBe("${{ github.ref == 'refs/heads/main' }}");
    expect(release.permissions).toEqual({ contents: 'read' });
    expect(release.concurrency).toEqual({ group: 'release', 'cancel-in-progress': false });
    const steps = release.jobs.release.steps;
    const token = steps.find(step => step.id === 'release-app');
    expect(token.with).toMatchObject({ 'permission-contents': 'write', 'permission-pull-requests': 'write' });
    expect(steps.find(step => step.uses?.startsWith('actions/checkout')).with).toMatchObject({ ref: 'main', 'fetch-depth': 0, 'fetch-tags': true });
    expect(steps.find(step => step.run?.includes('gh pr create')).run).toContain('--base main');
  });
  it('refuses missing App configuration, without exposing values', () => {
    const code = workflow('release').jobs.release.steps[0].run;
    for (const missing of ['APP_ID', 'APP_SLUG', 'APP_KEY']) {
      const result = spawnSync('bash', ['-c', code], { encoding: 'utf8',
        env: { ...process.env, APP_ID: 'configured', APP_SLUG: 'configured', APP_KEY: 'configured', [missing]: '' } });
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain('configured');
    }
  });
  it.each([false, true])('creates App-authored release tree/commit/ref; rejects stale main=%s', async stale => {
    const step = workflow('release').jobs.release.steps.find(step => step.uses?.startsWith('actions/github-script'));
    const api = {
      getRef: vi.fn(async () => ({ data: { object: { sha: 'base' } } })),
      getCommit: vi.fn(async () => ({ data: { tree: { sha: 'base-tree' } } })),
      createTree: vi.fn(async () => ({ data: { sha: 'tree' } })),
      createCommit: vi.fn(async () => ({ data: { sha: 'commit' } })),
      createRef: vi.fn(async () => ({})),
    };
    vi.stubEnv('VERSION', '0.2.0');
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const execute = new AsyncFunction('github', 'context', 'require', step.with.script);
    const action = execute({ rest: { git: api } }, { repo: { owner: 'fixture', repo: 'plugin' }, sha: stale ? 'old' : 'base' }, createRequire(import.meta.url));
    if (stale) {
      await expect(action).rejects.toThrow('Main advanced');
      expect(api.createTree).not.toHaveBeenCalled();
    } else {
      await action;
      expect(api.createCommit).toHaveBeenCalledWith({ owner: 'fixture', repo: 'plugin', message: 'release: v0.2.0', tree: 'tree', parents: ['base'] });
      expect(api.createRef).toHaveBeenCalledWith({ owner: 'fixture', repo: 'plugin', ref: 'refs/heads/release/v0.2.0', sha: 'commit' });
      expect(api.createTree.mock.calls[0][0].tree.map(item => item.path)).toEqual(['package.json', 'package-lock.json', 'openclaw.plugin.json']);
      expect(api.createTree.mock.calls[0][0].base_tree).toBe('base-tree');
    }
  });
  it('tags only main pushes, uses generated notes, never deploys or publishes', () => {
    const tag = workflow('tag-release');
    expect(tag.on).toEqual({ push: { branches: ['main'] } });
    expect(tag.jobs['tag-release'].permissions).toEqual({ contents: 'write' });
    for (const step of tag.jobs['tag-release'].steps.slice(3)) expect(step.if).toBe("steps.release.outputs.is_release == 'true'");
    const source = JSON.stringify(tag);
    expect(source).toContain('--verify-tag --generate-notes');
    expect(source).not.toMatch(/npm publish|workflow run|deploy-prod/);
    expect(workflow('test').jobs['version-guard'].steps.at(-1).run).toContain('scripts/release.mjs guard');
  });
  it('documents the chosen first minor release and exact box upgrade order', () => {
    const doc = readFileSync(join(root, 'RELEASING.md'), 'utf8');
    expect(doc).toContain('v0.2.0');
    expect(doc).toContain('untagged 0.1.0 alpha');
    expect(doc.indexOf('git checkout --detach')).toBeLessThan(doc.indexOf('npm run build\n'));
    expect(doc.indexOf('npm run build\n')).toBeLessThan(doc.indexOf('openclaw plugins reloadAndResume\n'));
    expect(doc).toContain('--expect v0.2.0');
  });
});

describe('embedded build provenance', () => {
  it.each([true, false])('captures version and git description, git available=%s', hasGit => {
    const checkout = fixture();
    const cwd = hasGit ? checkout : mkdtempSync(join(tmpdir(), 'archive264-'));
    if (!hasGit) copyFileSync(join(checkout, 'package.json'), join(cwd, 'package.json'));
    mkdirSync(join(cwd, 'scripts')); mkdirSync(join(cwd, 'dist'));
    writeFileSync(join(cwd, '.gitignore'), 'dist/\n');
    copyFileSync(join(root, 'scripts/build-info.mjs'), join(cwd, 'scripts/build-info.mjs'));
    copyFileSync(join(root, 'scripts/trusted-tool.mjs'), join(cwd, 'scripts/trusted-tool.mjs'));
    if (hasGit) { git(cwd, 'add', '.'); git(cwd, 'commit', '-m', 'build fixture'); git(cwd, 'tag', 'v0.1.0'); }
    const result = spawnSync(process.execPath, ['scripts/build-info.mjs'], {
      cwd, encoding: 'utf8', env: { ...process.env, ...(hasGit ? {} : { PATH: '/no-git' }) },
    });
    expect(result.status).toBe(0);
    const info = manifest(cwd, 'dist/build-info.json');
    expect(info).toEqual({ version: '0.1.0', commit: hasGit ? git(cwd, 'rev-parse', 'HEAD') : null,
      sha: hasGit ? git(cwd, 'rev-parse', '--short=7', 'HEAD') : null, describe: hasGit ? 'v0.1.0' : null, clean: hasGit });
  });
});
