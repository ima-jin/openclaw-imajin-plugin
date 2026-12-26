import { workspacePath } from "./workspace-path.js";

/** Approved by Ryan: #247 issuecomment-8086450888. No sync or identity mutation. */
export const WORKSPACE_SCHEMA_VERSION = 1;
export const WORKSPACE_CATEGORY_OWNERS = Object.freeze({
  scratch: "agent",
  memory: "agent",
  soul: "agent",
  "daily-log": "agent",
  "agent-instructions": "agent",
  "bring-up": "agent",
  skill: "principal",
  brief: "principal",
  draft: "principal",
  "member-private": "member",
  "principal-policy": "principal",
} as const);
export type WorkspaceCategory = keyof typeof WORKSPACE_CATEGORY_OWNERS;
export type WorkspaceOperation = "read" | "write" | "history";

export interface WorkspaceContext {
  readonly agentDid: string;
  readonly servedPrincipal: Readonly<{ kind: "personal" | "org"; did: string }>;
  readonly memberDid?: string;
}
export interface WorkspaceBinding extends WorkspaceContext {
  readonly workspaceOwnerDid: string;
  readonly workspaceId: string;
}
export interface WorkspaceEntry {
  readonly path: string;
  readonly assetId: string;
  readonly ownerDid: string;
  readonly category: WorkspaceCategory;
  readonly kind: "file";
}
export interface WorkspaceManifest {
  readonly schemaVersion: 1;
  readonly binding: WorkspaceBinding;
  readonly entries: readonly WorkspaceEntry[];
}
export interface WorkspaceIndex {
  readonly manifest: WorkspaceManifest;
  readonly byPath: Readonly<Record<string, WorkspaceEntry>>;
  readonly byAssetId: Readonly<Record<string, string>>;
}
/**
 * Input from a trusted live authorization reader, NOT from the manifest/agent.
 * This is a definition/fixture seam, not a credential, grant resolver or API.
 */
export interface WorkspaceAccessObservation {
  readonly binding: WorkspaceBinding;
  readonly mode: "self" | "principal";
  readonly status: "active" | "denied" | "revoked";
  readonly operations: readonly WorkspaceOperation[];
}

function record(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid workspace object");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("Invalid workspace object prototype");
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error("Unknown workspace field");
  return value as Record<string, unknown>;
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128
    && !/[^A-Za-z0-9_-]/.test(value);
}

function did(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("did:imajin:") || !isIdentifier(value.slice(11))) {
    throw new Error("Invalid workspace DID");
  }
  return value;
}

function identifier(value: unknown): string {
  if (!isIdentifier(value)) {
    throw new Error("Invalid workspace identifier");
  }
  return value;
}

function contextFields(input: Record<string, unknown>): WorkspaceContext {
  const agentDid = did(input.agentDid);
  const principal = record(input.servedPrincipal, ["kind", "did"]);
  if (principal.kind !== "personal" && principal.kind !== "org") throw new Error("Invalid served principal kind");
  const principalDid = did(principal.did);
  if (principalDid === agentDid) throw new Error("Agent and served principal must be distinct");
  const memberDid = input.memberDid === undefined ? undefined : did(input.memberDid);
  if (memberDid === agentDid || (principal.kind === "org" && memberDid === principalDid)) {
    throw new Error("Member-private content requires a personal member binding");
  }
  if (principal.kind === "personal" && memberDid !== undefined && memberDid !== principalDid) {
    throw new Error("Personal service cannot select another member");
  }
  return Object.freeze({
    agentDid, servedPrincipal: Object.freeze({ kind: principal.kind, did: principalDid }),
    ...(memberDid === undefined ? {} : { memberDid }),
  });
}

function category(value: unknown): WorkspaceCategory {
  if (typeof value !== "string" || !Object.hasOwn(WORKSPACE_CATEGORY_OWNERS, value)) {
    throw new Error("Unclassified workspace category");
  }
  return value as WorkspaceCategory;
}

function categoryOwner(context: WorkspaceContext, value: WorkspaceCategory): string {
  const tier = WORKSPACE_CATEGORY_OWNERS[value];
  if (tier === "agent") return context.agentDid;
  if (tier === "principal" || context.servedPrincipal.kind === "personal") return context.servedPrincipal.did;
  if (!context.memberDid) throw new Error("Member-private content requires an explicit member DID");
  return context.memberDid;
}

/** Explicit semantic classification only; AGENTS.md/USER.md never imply ownership. */
export function workspaceCategoryOwner(context: unknown, value: unknown): string {
  return categoryOwner(contextFields(record(context, ["agentDid", "servedPrincipal", "memberDid"])), category(value));
}

export function workspaceBinding(value: unknown): WorkspaceBinding {
  const input = record(value, ["agentDid", "servedPrincipal", "memberDid", "workspaceOwnerDid", "workspaceId"]);
  const context = contextFields(input);
  const workspaceOwnerDid = did(input.workspaceOwnerDid);
  if (![context.agentDid, context.servedPrincipal.did, context.memberDid].includes(workspaceOwnerDid)) {
    throw new Error("Unrelated workspace owner");
  }
  return Object.freeze({ ...context, workspaceOwnerDid, workspaceId: identifier(input.workspaceId) });
}

/**
 * Unambiguous metadata key, NOT a filesystem path, credential or access proof.
 * Include the served view even for agent-owned state; never reuse across views.
 */
export function workspaceCacheKey(value: unknown): string {
  const binding = workspaceBinding(value);
  return JSON.stringify([
    "imajin-workspace", WORKSPACE_SCHEMA_VERSION, binding.agentDid,
    binding.servedPrincipal.kind, binding.servedPrincipal.did, binding.memberDid ?? null,
    binding.workspaceOwnerDid, binding.workspaceId,
  ]);
}

function manifestEntry(value: unknown, binding: WorkspaceBinding): WorkspaceEntry {
  const input = record(value, ["path", "assetId", "ownerDid", "category", "kind"]);
  if (input.kind !== "file") throw new Error("Only regular workspace files are admitted");
  const selectedCategory = category(input.category);
  const ownerDid = did(input.ownerDid);
  if (ownerDid !== binding.workspaceOwnerDid || ownerDid !== categoryOwner(binding, selectedCategory)) {
    throw new Error("Workspace category owner mismatch");
  }
  return Object.freeze({
    path: workspacePath(input.path), assetId: identifier(input.assetId),
    ownerDid, category: selectedCategory, kind: "file",
  });
}

function indexEntries(entries: readonly WorkspaceEntry[]) {
  const byPath: Record<string, WorkspaceEntry> = Object.create(null);
  const byAssetId: Record<string, string> = Object.create(null);
  const portablePaths = new Set<string>();
  for (const entry of entries) {
    const portable = entry.path.toLowerCase();
    if (portablePaths.has(portable)) throw new Error("Duplicate or case-colliding workspace path");
    if (Object.hasOwn(byAssetId, entry.assetId)) throw new Error("Duplicate workspace asset alias");
    portablePaths.add(portable);
    byPath[entry.path] = entry;
    byAssetId[entry.assetId] = entry.path;
  }
  // A logical file cannot also be a parent directory, even with different case.
  for (const path of portablePaths) {
    const segments = path.split("/");
    segments.pop();
    while (segments.length) {
      if (portablePaths.has(segments.join("/"))) throw new Error("Workspace file/directory collision");
      segments.pop();
    }
  }
  return { byPath: Object.freeze(byPath), byAssetId: Object.freeze(byAssetId) };
}

/** Expected binding comes from the caller's selected context, never the manifest. */
export function workspaceManifest(value: unknown, expectedBinding: unknown): WorkspaceIndex {
  const input = record(value, ["schemaVersion", "binding", "entries"]);
  if (input.schemaVersion !== WORKSPACE_SCHEMA_VERSION) throw new Error("Unsupported workspace manifest version");
  const binding = workspaceBinding(input.binding);
  if (workspaceCacheKey(binding) !== workspaceCacheKey(expectedBinding)) throw new Error("Workspace context mismatch");
  if (!Array.isArray(input.entries)) throw new Error("Invalid workspace entries");
  const entries = Object.freeze(input.entries.map(entry => manifestEntry(entry, binding)));
  const manifest: WorkspaceManifest = Object.freeze({ schemaVersion: WORKSPACE_SCHEMA_VERSION, binding, entries });
  return Object.freeze({ manifest, ...indexEntries(entries) });
}

/** Pure index transformation: asset identity/owner/category survive same-owner rename. */
export function renameWorkspacePath(index: WorkspaceIndex, from: string, to: string): WorkspaceIndex {
  const current = workspaceManifest(index.manifest, index.manifest.binding);
  const source = workspacePath(from);
  const target = workspacePath(to);
  if (!Object.hasOwn(current.byPath, source)) throw new Error("Unknown workspace rename source");
  return workspaceManifest({
    ...current.manifest,
    entries: current.manifest.entries.map(entry => entry.path === source ? { ...entry, path: target } : entry),
  }, current.manifest.binding);
}

function operation(value: unknown): WorkspaceOperation {
  if (value !== "read" && value !== "write" && value !== "history") throw new Error("Invalid workspace operation");
  return value;
}

/**
 * Compare an independently obtained live observation with the exact selected
 * binding. Does not resolve grants, authorize a request, or persist authority.
 * Read/write/history are independent; there is no retry or owner fallback.
 */
export function validateWorkspaceAccessObservation(binding: unknown, observation: unknown, requested: unknown): void {
  const expected = workspaceBinding(binding);
  const input = record(observation, ["binding", "mode", "status", "operations"]);
  if (workspaceCacheKey(input.binding) !== workspaceCacheKey(expected)) throw new Error("Workspace access context mismatch");
  const mode = expected.workspaceOwnerDid === expected.agentDid ? "self" : "principal";
  if (input.mode !== mode || input.status !== "active") throw new Error("Workspace access observation refused");
  if (!Array.isArray(input.operations)) throw new Error("Invalid workspace operations");
  const operations = input.operations.map(operation);
  if (!operations.includes(operation(requested))) throw new Error("Workspace operation not granted");
}
