import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { trustedTool } from './trusted-tool.mjs';

export const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const git = (...args) => execFileSync(trustedTool('git'), args, { encoding: 'utf8' }).trim();
const json = path => JSON.parse(readFileSync(path, 'utf8'));

export function nextVersion(version, bump) {
  if (!semver.test(version) || !['patch', 'minor'].includes(bump)) throw new Error('Expected semver and patch or minor');
  const [major, minor, patch] = version.split('.').map(Number);
  return `${major}.${bump === 'minor' ? minor + 1 : minor}.${bump === 'minor' ? 0 : patch + 1}`;
}

export function guardTag(tag, target) {
  const existing = git('tag', '--list', tag);
  if (!existing) return false;
  if (!target || git('rev-parse', `${tag}^{commit}`) !== target) throw new Error(`Tag ${tag} already exists at another target`);
  return true;
}

export function bumpVersion(bump) {
  const version = nextVersion(json('package.json').version, bump);
  guardTag(`v${version}`);
  for (const path of ['package.json', 'openclaw.plugin.json', 'package-lock.json']) {
    if (!existsSync(path)) continue;
    const manifest = json(path);
    if (path === 'package-lock.json') {
      manifest.version = version;
      manifest.packages[''].version = version;
    } else if (path === 'package.json' || Object.hasOwn(manifest, 'version')) {
      manifest.version = version;
    } else continue;
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return version;
}

/** Inspect the merged branch's first-parent history, never an unrelated parent. */
export function detectRelease(target = 'HEAD') {
  const parents = git('rev-list', '--parents', '-n', '1', target).split(' ').slice(1);
  const subject = git('show', '-s', '--format=%s', target);
  const candidates = parents.length === 2
    ? git('rev-list', '--first-parent', `${git('merge-base', ...parents)}..${parents[1]}`).split('\n').filter(Boolean)
    : [git('rev-parse', target)];
  const release = candidates.map(sha => git('show', '-s', '--format=%s', sha))
    .find(line => line.startsWith('release: v'));
  if (!release) {
    if (subject.includes('release/v')) throw new Error('Release branch has no release commit');
    return null;
  }
  const version = release.slice('release: v'.length).split(/\s/)[0];
  if (!semver.test(version)) throw new Error('Malformed release version');
  const manifest = JSON.parse(git('show', `${target}:package.json`));
  if (manifest.version !== version) throw new Error('Release commit and package version differ');
  const plugin = JSON.parse(git('show', `${target}:openclaw.plugin.json`));
  if (Object.hasOwn(plugin, 'version') && plugin.version !== version) throw new Error('Plugin manifest version differs');
  // Always tag the resulting main commit, not a release-branch ancestor.
  return { tag: `v${version}`, target: git('rev-parse', target) };
}

export function guardVersionBump(base, { author, appSlug, branch } = {}) {
  const paths = ['package.json', 'openclaw.plugin.json', 'package-lock.json'];
  const changed = paths.some(path => {
    const before = JSON.parse(git('show', `${base}:${path}`));
    const after = json(path);
    return before.version !== after.version || (path === 'package-lock.json'
      && before.packages[''].version !== after.packages[''].version);
  });
  if (!changed) return;
  const version = json('package.json').version;
  if (!appSlug || author !== `${appSlug}[bot]` || branch !== `release/v${version}`
    || git('log', '-1', '--format=%s') !== `release: v${version}`) {
    throw new Error('Version fields may only be bumped by the configured release App workflow');
  }
  const previous = JSON.parse(git('show', `${base}:package.json`)).version;
  if (![nextVersion(previous, 'patch'), nextVersion(previous, 'minor')].includes(version)) {
    throw new Error('Release must be the next patch or minor version');
  }
  const lock = json('package-lock.json');
  const plugin = json('openclaw.plugin.json');
  if (lock.version !== version || lock.packages[''].version !== version
    || (Object.hasOwn(plugin, 'version') && plugin.version !== version)) throw new Error('Version fields must agree');
  const files = git('diff', '--name-only', `${base}...HEAD`).split('\n');
  if (files.some(path => !paths.includes(path))) throw new Error('Release PR may only change version manifests');
}

const githubApi = (...args) => JSON.parse(execFileSync(trustedTool('gh'), ['api', ...args], { encoding: 'utf8' }));
export function tagRelease(tag, target, api = githubApi) {
  if (typeof tag !== 'string' || !tag.startsWith('v') || !semver.test(tag.slice(1))
    || !/^[a-f0-9]{40}$/.test(target ?? '')) throw new Error('Invalid release tag or target');
  if (guardTag(tag, target)) return;
  // GitHub supplies the authenticated actor's tagger; do not rewrite git identity.
  const object = api(`repos/${process.env.GH_REPO}/git/tags`,
    '-f', `tag=${tag}`, '-f', `message=release: ${tag}`, '-f', `object=${target}`, '-f', 'type=commit');
  api(`repos/${process.env.GH_REPO}/git/refs`, '-f', `ref=refs/tags/${tag}`, '-f', `sha=${object.sha}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, arg] = process.argv.slice(2);
  let output;
  if (command === 'bump') output = `version=${bumpVersion(arg)}`;
  else if (command === 'detect') {
    const release = detectRelease();
    output = release ? `is_release=true\ntag=${release.tag}\ntarget=${release.target}` : 'is_release=false';
  } else if (command === 'guard') {
    guardVersionBump(arg, { author: process.env.PR_AUTHOR, appSlug: process.env.RELEASE_APP_SLUG, branch: process.env.PR_BRANCH });
  } else if (command === 'tag') {
    tagRelease(process.env.TAG, process.env.TARGET_SHA);
  } else throw new Error('Unknown release command');
  if (output) {
    console.log(output);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${output}\n`);
  }
}
