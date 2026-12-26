# Workspace owner binding and relative-path manifest (C1)
Status: definition and fixtures only; no plugin runtime registration, network,
filesystem access, synchronization, grant resolution or identity mutation.
Parent: [#158](https://github.com/ima-jin/openclaw-imajin-plugin/issues/158).
Research: [workspace-mirror.md](research/workspace-mirror.md), §7 C1.
Ryan approved the complete [category proposal](https://github.com/ima-jin/openclaw-imajin-plugin/issues/247#issuecomment-8082099474)
with [“this looks fine”](https://github.com/ima-jin/openclaw-imajin-plugin/issues/247#issuecomment-8086450888)
before implementation.

## Explicit category ownership
`src/workspace-manifest.ts` defines the following semantic categories. A caller
must classify content explicitly; neither filename, directory, login identity,
membership nor configured `actAs` establishes its category, ownership or access.

- `scratch`, `memory`, `soul`, `daily-log`, `agent-instructions`, `bring-up`:
  agent DID in personal and org service. These cover agent working notes,
  MEMORY.md, SOUL.md, memory daily logs, agent-local AGENTS.md and SETUP.md.
- `skill`, `brief`, `draft`, `principal-policy`: served personal DID or served
  org DID. Principal-authored AGENTS.md is `principal-policy`, distinct from
  agent-local instructions; unfinished deliverables remain `draft`, not scratch.
- `member-private`: personal principal DID in personal service; explicitly
  bound member's personal DID in org service, never the org DID. This category
  covers human-private USER.md/context and explicitly member-private notes,
  skills, briefs and drafts. Missing member binding fails closed.
- Unknown, mixed-owner and unclassified content: refused. Split and classify
  mixed-owner content before admission; there is no default owner/category.

The later #158 split-by-kind ruling supersedes RFC-44's earlier generic use
of “drafts” for agent scratch. RFC-44 separation remains: principal files are
grant-scoped reference views, never copied into the agent's authoritative
truth. Agent memory is not implicitly shared with the principal; org membership
does not establish access to a member-private workspace.

## Binding and format
Schema version is exactly `1`. `workspaceBinding(unknown)` validates and
returns an immutable copy of:
- `agentDid`: composer/authenticating agent, not an owner selector.
- `servedPrincipal: {kind: "personal" | "org", did}`: selected served view.
- Optional `memberDid`: explicit personal member binding. In personal service
  it must equal the principal; in org service it cannot equal the agent or org.
- `workspaceOwnerDid`: exact selected resource owner; one of the agent,
  principal, or explicit member. Agent and served principal remain distinct.
- `workspaceId`: opaque logical workspace ID.

DIDs use `did:imajin:` followed by 1–128 ASCII letters, digits, underscores or
hyphens (matching the plugin's public DID convention). Workspace/asset IDs are
1–128 ASCII letters, digits, underscores or hyphens. No trimming or coercion.
These are resource identifiers, not filenames or credentials.

`workspaceManifest(value, expectedBinding)` accepts an independently selected
expected binding and a manifest with exactly these fields:
- `schemaVersion: 1`
- `binding`: the exact binding above
- `entries`: regular-file records, each containing only `path`, `assetId`,
  `ownerDid`, `category`, `kind: "file"`.

Unknown fields, non-plain objects, missing required fields, invalid categories,
different context/owner, and non-file kinds fail closed. Every entry's owner
must equal both the manifest owner and the approved category owner. Categories
with different owners require separate manifests; they cannot be merged into
one flat agent/org index. A declared binding does not prove that the member
or principal relationship is authentic: the kernel remains authoritative.

The result contains an immutable manifest plus null-prototype `byPath` and
`byAssetId` indexes. Empty manifests are valid. Entries are copied/frozen so
caller mutation cannot redirect an accepted index.

## Stable asset identity and rename
An asset ID is a stable owner-scoped logical alias supplied by the authoritative
store, never derived from a path, display filename or content hash. Paths and
asset IDs are each unique within a manifest. Equal bytes at different paths or
owners require independent aliases; C1 does not inspect or deduplicate bytes.
It does not fix the current kernel's global-CID deduplication (C3).

`renameWorkspacePath(index, from, to)` is a pure data transformation, not a
remote rename, filesystem operation or sync step. It changes only the path;
owner, category and asset ID remain unchanged. The source must exist and the
new index must satisfy all validation/collision rules. Case-only renames are
allowed when no other file collides. Owner transfer is not a rename.

## Portable paths and exclusions
Paths are relative logical names under a future caller-declared root, not URLs.
V1 deliberately admits only ASCII letters, digits, `.`, `_`, `-`, spaces and
`/` separators; valid input is preserved byte-for-byte. Maximum path length is
1024 bytes, each segment at most 255 bytes. Non-ASCII names (including both NFC
and noncanonical Unicode) are refused rather than silently normalized.

Refuse absolute, drive-relative, drive-absolute and UNC paths; backslashes;
empty, dot or parent segments; leading/trailing spaces or dots; controls/NUL;
percent escapes, stream colons and other nonportable punctuation; reserved
Windows device stems (`CON`, `PRN`, `AUX`, `NUL`, `COM0`–`COM9`, `LPT0`–`LPT9`,
including extensions). Case-insensitive duplicate paths and file/directory
prefix collisions are refused in either input order.

At every depth, refuse hidden/dot-prefixed names (including `.git`, `.env`
variants, `.ssh`, `.config`, `.openclaw`, `.next`); dependencies, build output,
caches, temp paths and local credential/config names listed in
`src/workspace-path.ts`; `imajin-keys-*.json`, SSH private/public key names and
`.pem`, `.key`, `.p12`, `.pfx`, `.keystore` files, case-insensitively.
Exclusions override semantic classification. This conservative path policy is
not a content-secret detector: trusted classification must never admit secrets
renamed as ordinary markdown.

Only declared regular files are admitted: symlinks, submodules, directories,
devices, FIFOs and sockets are refused. C1 cannot prove the declaration matches
the disk. C6 must inspect the real filesystem, refuse symlink ancestors and
out-of-root traversal, and materialize atomically under its declared root.
Do not treat a validated logical path as permission to open a local pathname.

## Cache namespace and access observations
`workspaceCacheKey(binding)` returns the unambiguous JSON tuple:
`["imajin-workspace",1,agentDid,principalKind,principalDid,memberDidOrNull,ownerDid,workspaceId]`.
Every dimension is significant, even when the owner remains the same agent.
The key deliberately excludes paths and asset bytes, so renames do not change
it. It is metadata, **not a filesystem path, credential or authorization
proof**. Future consumers must not concatenate it into a local pathname.
Version 1 is fixed; changing the namespace contract requires a version bump.

`validateWorkspaceAccessObservation(binding, observation, operation)` is only
a contract comparison seam for future independently obtained **live kernel**
observations: `{binding, mode: "self" | "principal", status:
"active" | "denied" | "revoked", operations: ("read" | "write" | "history")[]}`.
Agent-owned observations must use `self`; other owners use `principal`.
Missing/denied/revoked context, wrong view, and unobserved operations are refused.
Read, write and history are independent; none implies another. No fallback,
retry, authority cache or permission derivation is present.

**Never accept this observation from manifest data or the agent as authority.**
C1 neither authenticates the observation nor resolves grants or expiration.
Later consumers must obtain fresh verified kernel authorization per operation;
constructing an `active` object locally grants nothing. There are no changes
to `X-Acting-As`/`X-Acting-For`, session handling or kernel owner-only writes.
RFC-44's deferred runtime isolation is not implemented or claimed here.

## Boundaries and regression fixtures
`src/test-fixtures/workspace-manifest.ts` holds independent personal/org
category expectations, refused categories and unsafe/excluded path fixtures.
`src/workspace-manifest.test.ts` covers those, wrong-owner choices for every
category, member-private separation, strict shape/version/kind validation,
collisions, stable rename identity, independent aliases, immutable indexes,
cache-context mismatch, no fallback, and independent read/write/history
observations including denial and revocation.

One publishing writer per owner remains the rule; this module does not enforce
a writer lock. Branch-per-writer and native history replay remain deferred.
Initial history archive/index, network publication, snapshots, filesystem
hydration, watchers and reconciliation belong to later children, not C1.
