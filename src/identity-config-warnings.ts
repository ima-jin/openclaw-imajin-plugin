/** Field names only: never interpolate identity, path, or credential values. */
export function identityConfigWarnings(config: unknown): string[] {
  if (!config || typeof config !== "object" || Array.isArray(config)) return [];
  const entry = config as Record<string, unknown>;
  if (!Object.hasOwn(entry, "agents") || !entry.agents
    || typeof entry.agents !== "object" || Array.isArray(entry.agents)) return [];
  const fields = ["did", "keypairPath", "actAs"].filter((field) =>
    Object.hasOwn(entry, field) && entry[field] !== undefined && entry[field] !== null);
  return fields.length ? [
    `[imajin-plugin] Duplicate top-level identity fields: ${fields.join(", ")}; `
    + "the agents map wins; top-level identity fields are ignored for runtime authority. "
    + "Configure per-agent settings under agents.<id>.",
  ] : [];
}
