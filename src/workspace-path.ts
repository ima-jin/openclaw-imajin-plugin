/** C1 paths are portable logical names, not filesystem authority or URL paths. */
const EXCLUDED_NAMES = new Set([
  "node_modules", "dist", "build", "coverage", "cache", "caches", "tmp", "temp",
  "secrets", "credentials", "auth", "tokens", "openclaw.json", "auth.json",
  "credentials.json", "tokens.json", "config.json", "auth-profiles.json", "service-account.json",
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock",
]);
const RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]) *(?:\.|$)/i;
const KEY_MATERIAL = /^(?:imajin-keys-.*\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|keystore))$/i;

function safeSegment(segment: string): void {
  if (!segment || segment === "." || segment === ".."
    || /[^A-Za-z0-9._ -]/.test(segment)
    || /^ |[ .]$/.test(segment) || RESERVED_DEVICE.test(segment)) {
    throw new Error("Invalid workspace path segment");
  }
  if (segment.startsWith(".") || EXCLUDED_NAMES.has(segment.toLowerCase()) || KEY_MATERIAL.test(segment)) {
    throw new Error("Excluded workspace path");
  }
}

/**
 * Reject rather than normalize. V1 deliberately uses portable ASCII names;
 * UTF-8 length bounds therefore equal string length. No disk or symlink reads.
 */
export function workspacePath(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 1024) {
    throw new Error("Invalid workspace path");
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (segment.length > 255) throw new Error("Workspace path segment too long");
    safeSegment(segment);
  }
  return value;
}
