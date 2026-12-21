import { accessSync, constants, statSync } from 'node:fs';

/** Build/release helpers never search the caller's inherited PATH. */
export function trustedTool(name) {
  if (!['git', 'gh'].includes(name)) throw new Error('Unsupported build tool');
  for (const directory of ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin']) {
    const path = `${directory}/${name}`;
    try {
      accessSync(path, constants.X_OK);
      const info = statSync(path);
      if (info.isFile() && (info.mode & 0o022) === 0) return path;
    } catch { /* Try the next fixed system location. */ }
  }
  throw new Error(`No trusted ${name} executable available`);
}
