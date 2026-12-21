import { readFileSync } from "node:fs";

export interface PluginVersion {
  version: string;
  commit: string | null;
  sha: string | null;
  describe: string | null;
  clean: boolean;
}

/** Snapshot the build, not whichever checkout/package.json happens to be on disk later. */
function readBuildVersion(): PluginVersion {
  try {
    return JSON.parse(readFileSync(new URL("../build-info.json", import.meta.url), "utf8"));
  } catch {
    // Source-based host/test loading has no compiled artifact.
    let version = "unknown";
    try { version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version; }
    catch { /* Missing metadata must not prevent diagnostics. */ }
    return { version, commit: null, sha: null, describe: null, clean: false };
  }
}

export const pluginVersion: Readonly<PluginVersion> = Object.freeze(readBuildVersion());
export function pluginStartupLine(): string {
  return `[imajin-plugin] loaded v${pluginVersion.version} (${pluginVersion.sha ?? "unknown sha"}; ${pluginVersion.describe ?? "no git description"})`;
}
