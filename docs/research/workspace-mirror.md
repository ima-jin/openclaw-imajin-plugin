# Imajin workspace mirror

Research for [plugin #239](https://github.com/ima-jin/openclaw-imajin-plugin/issues/239), supporting [#158](https://github.com/ima-jin/openclaw-imajin-plugin/issues/158). No mirror, sync service, permission change, or child issue is implemented here.

## Evidence baseline and conclusions

Kernel code was read at `ima-jin/imajin-ai origin/main`, SHA **10fb54fdd5d79f595c19542397e1366171c9efc6**. Every K-reference below links to that immutable revision and gives the full file path and line range. Plugin evidence uses its starting `origin/main`, **4877da4ba572fb6b03ee14311fd84941ff64be85** (P-references). These are implementation observations, not inferences from route headers. Later changes require rechecking these findings.

The parent OUTCOME is:

> the agent's workspace (AGENTS/SOUL/MEMORY, daily logs, skills, briefs, drafts) lives in the Imajin workspace of the identity it serves · via the plugin, reading and writing that identity's media workspace · without the local OpenClaw folder being the source of truth (local files are a cache)

**Reuse the existing workspace, but do not mistake it for a complete Git filesystem.** Snapshots and named pointers exist; branch-local asset trees, atomic publication, historical byte retrieval over these routes, and conflict detection do not follow from that fact ([K01], [K02], [K03], [K05], [K13]).

**Own-workspace access is already answered.** Agent-owned state uses the agent's own authenticated session, without delegation. Principal-owned work uses separately authorized principal context. Do not silently move all personal files onto a business DID or assume the principal automatically reads the agent's private memory ([K07], [K10], [K11], [P01], [D01], [D02]).

**Per-file access exists; principal and agent do not necessarily see the same files.** Private owner checks, explicit DID grants and organization membership have different effects. Neither a read grant nor a broad history grant grants content-write authority ([K06], [K07], [K08], [K09], [K14]).

## 1. Route and storage inventory

Paths below include the kernel's `/media` prefix. Auth distinctions matter: asset content/list/create use `requireMediaAuth`; workspace and history routes use `requireAuth` directly, so scoped app-token support must not be assumed to be uniform ([K01]–[K06], [K10]).

- **POST `/media/api/workspace/snapshot`** — resolves the acting owner, selects **every active asset** owned by that DID, and inserts a manifest keyed by asset ID with `cid`, `loreRef`, `filename`, `versionCount`; then separately upserts the named branch HEAD, default `main` ([K01]). The manifest includes a fresh snapshot ID, branch, timestamp and one parent manifest CID; unchanged files do not imply the same manifest CID. There is no folder/path or ACL entry in this manifest. Snapshot creation computes a CID but does not call a signer or append an attestation in this handler. Parent lookup and HEAD-update failures can be non-fatal.
- **GET/POST `/media/api/workspace/branch`** — GET lists the acting owner's pointers with HEAD/manifest CID, not manifest bodies; POST forks the owner's explicit snapshot or current `main`, possibly null, and inserts a pointer ([K02]). Duplicate names use `onConflictDoNothing` but return the newly constructed response, so clients must reread the real branch.
- **POST `/media/api/workspace/rollback`** — verifies target snapshot ownership, returns 409 for the existing HEAD, and upserts a branch pointer; it neither writes asset rows nor restores stored bytes ([K03]). This is pointer rewind, not `git checkout` or an audited content revert.
- **POST/GET/DELETE `/media/api/workspace/history-grant`** — POST gates delegated disclosure and upserts an owner/grantee pair with `scope: "broad"`; GET lists that owner's grants; DELETE actually hard-deletes matching grant rows ([K04]). The stale header saying DELETE is unimplemented is not the implementation. This destructive revocation conflicts with the run's retain-history rule and must not be copied.
- **GET `/media/api/assets/:id/history`** — authenticates, loads an active asset, checks owner-or-workspace-history-grant, then returns Lore revision references; this is not an old-byte download route ([K05]). The resolver has no per-asset override input or lookup despite comments promising most-specific-wins; broad grants are the implemented non-owner tier ([K06]).
- **GET `/media/api/assets`** — own effective-DID listing is paginated and can filter upload context; requesting another DID yields public descriptors only, not all files shared to the caller ([K12]). A DID query is not an authority selector. Its internal-key owner-selection path is not a plugin integration contract.
- **POST `/media/api/assets`** — requires authenticated media write, applies rate/size/MIME checks, sets owner from effective auth and uploader from the raw session where available, and calls `createAsset`; multipart file/context are the inputs ([K12], [K15]). Default ordinary access is private unless context says otherwise. HTTP creation deduplicates by CID **globally**, potentially returning someone else's existing asset; same-owner identical bytes can also collapse different logical files ([K15]). This is a blocker for a reliable path→owned-asset mirror, not proof of usable cross-owner access.
- **GET `/media/api/assets/:id`** — resolves the active asset and `.fair`, authorizes nonpublic access, applies settlement handling, then serves stored bytes/rendered content; use `/content` for markdown text, not blind JSON parsing ([K16], [P02]).
- **GET/PUT `/media/api/assets/:id/content`** — GET reads text/JSON through per-asset authorization; PUT accepts `{content: string, strict?: boolean}` through media-write auth and calls the owner-only shared update pipeline ([K27], [K13], [K14]). That pipeline increments version count, updates CID and attempts Lore and `.fair` updates; ordinary Lore/signing failures can be non-fatal. The response is not a compare-and-swap acknowledgement carrying a new revision ([K27]).
- **PATCH `/media/api/assets/:id/access`** — thin route adapter calls `patchAccess`, which enforces the delegation policy, owner and immutable checks, accepts public/private/conversation, and updates the manifest ([K17]).
- **GET/PATCH `/media/api/assets/:id/grants`** — owner-only recipient listing/mutation, with disclosure gating; DID grant changes use the shared manifest pipeline and explicit allowed-DID access ([K18], [K08]). This is per-file sharing, not delegated write.
- **GET/POST `/media/api/folders`; PUT `/media/api/assets/:id/folders`** — folders have owner-checked parents; asset assignment checks the same owner and replaces memberships (including hard deletion of prior join rows) ([K19], [K28]). They are organizational memberships, not a snapshot-preserved POSIX tree or exclusive canonical path.
- **PATCH/DELETE `/media/api/assets/:id`** — rename validates a single safe display-name segment and does not move storage; delete gates delegation/owner/immutability but unlinks current files, soft-deletes the asset and hard-deletes references ([K16], [K20]). Neither is the desired signed, history-preserving path tombstone contract.

Storage identity is an asset ID, not a filename: ordinary uploads are stored under the owner's sanitized DID and `assets/{assetId}{extension}` ([K15]). The schema stores snapshot manifests, one parent snapshot, owner-scoped unique branch names and broad owner/grantee history rows ([K21]). A directory tree can be represented above these primitives, but a unique durable relative-path mapping still needs a contract. Do not upload `memory/2026-12-19.md` as though a display filename alone established such a contract ([K19], [K20]).

## 2. Git → workspace proposal

**Proposal, not shipped behavior:** keep Git as an import/export format; make Imajin's owner-scoped workspace the authority.

- **Commit → snapshot:** publish changed bytes through stable owned asset aliases, record path/asset/CID associations, then snapshot a coherent generation. Save the original Git object ID, author/committer, dates, message and parent IDs in an owner-private import index. The native snapshot's single-parent manifest is useful for a linear lineage, but it is not the original Git commit object ([K01], [K21]).
- **Branch → workspace branch:** map a Git ref to an owner-scoped branch pointer. Existing pointers can record checkpoints but do not isolate uploads: POST snapshot always scans the same owner-wide active assets irrespective of branch ([K01], [K02]). Until branch-scoped trees/publication exist, allow **one publishing writer per owner**, not “branch per writer” over the current routes. Proposed work must not mutate live assets just to construct a conflict branch.
- **History import:** default to an explicitly approved baseline of the current allowlisted tree; preserve the original Git history as an access-controlled archive plus an import index, after exclusions and owner review. Do not fetch or publish `jin-openclaw-workspace` content in this research run. If historical native snapshots are wanted later, replay linearized commits in an isolated import workspace and retain the original commit graph in the index; existing APIs do not accept historical timestamps, arbitrary snapshot manifests or multi-parent commits ([K01], [K02]). Native replay is a separate opt-in child, not required for first sync.
- **Lossless if retained explicitly:** exact allowlisted bytes, relative paths, logical asset identity, original Git metadata and graph in the archive/index. A native CID is not a Git OID; an archive preserves provenance without pretending to reissue historical signatures.
- **Lossy in the native mapping:** merge topology (one native parent), Git signatures, executable mode, symlink/submodule semantics, tags and author/message metadata are not fields in the current snapshot manifest ([K01], [K21]). Replaying a series creates new Imajin history at import time, not original signed authorship. ACLs, folder memberships and deleted-file states are also absent from those snapshot entries, so pointer rollback cannot promise their restoration.
- **Small writes:** debounce local edits and flush at a meaningful boundary (explicit save, end of turn/session, bounded time/bytes), skip unchanged content, and never upload per keystroke. Existing PUT increments versions even for repeated content and upload is rate limited; snapshots scan all owned active assets ([K12], [K13], [K01]). A snapshot can contain unrelated media; filter an explicit mirror index rather than treating every owned photo as agent context.

## 3. Auth and ownership: already decided versus still to harden

[D01] records Ryan's answer: self-authoring is simply no acting-as, with later implementation confirmation for `"self"`. The current plugin authenticates its signing DID via challenge/login, caches a session cookie, and suppresses its configured `actAs` only for `onBehalfOf: "self"` ([P01]). It is **not** currently a generic “agent app-token” client. `X-Agent-DID` alone is not the credential. The own-DID and explicit-null equivalence requested in [D01]'s refinement is not implemented by the current `?? this.actAs` branch; recommend the proven `"self"` form, not an undocumented equivalent.

On the kernel session path, `requireAuth` verifies `x-acting-for` delegation and `x-acting-as` controller selection separately. `resolveActingDid` currently chooses **actingFor → actingAs → id**, not a composable nested final-workspace resolution ([K11], [K26]). Current plugin `onBehalfOf` sends **`X-Acting-As`**, not `X-Acting-For` ([P01]). Thus the legacy delegation header in [D01] is historical, and principal selection through today's plugin must not be claimed to engage the `actingFor` approval gate. A personal principal may be rejected by the group-controller path; no fallback to writing the agent's workspace is acceptable.

For scoped app tokens, `requireMediaAuth` accepts audience `jin` plus required `media:read`/`media:write`; its terminal DID is token `sub`, with `identity: null`. App-service tokens instead identify their app DID. A header cannot overlay a principal onto this early-return path; workspace/history endpoints do not adopt this adapter ([K10], [K01]–[K06]). None of these tokens implies authority for any DID chosen by the client.

**Recommended binding:** persist both `agentDid` (composer/login) and an explicit `workspaceOwnerDid` (resource owner), keyed into every cache and pending operation. For agent-sovereign memory use the self session; for the served human/org's files use a verified principal context under that owner's grant. [D02] explicitly keeps agent scratch on the agent DID and principal shares out of the agent's own truth. The #158 OUTCOME does not license collapsing these stores; approval of the children must settle which owner holds each file category. AGENTS/SOUL/MEMORY cannot be assigned by filename alone.

The provisioner already distinguishes `agentDid` from `servingDid`, checks accepted employee binding before rendering, and filters current grants; it does **not** itself synchronize media assets ([K22]). The template reader resolves the owner's GitHub connector, full commit pin and manifest file list; that is bootstrap source fetching, not ongoing workspace mirroring ([K23]). Reuse these bindings, not the raw sign-in handle or an assumed business owner.

## 4. Gating inventory and numbered hardening gaps

Existing rails to retain:

- Session/legacy effective identity and checked group/controller selection, plus scoped media-token audience/scope checks ([K10], [K11]).
- `canWriteAssetContent`: effective owner only, immutable refusal; a read grant never upgrades to write ([K14]).
- Per-asset default-private reads with explicit DID and organization/conversation fallbacks ([K07], [K09]).
- Shared delegation classification: reversible operations may execute; irreversible/value-moving operations under **actingFor** need `AGENT_APPROVAL_REQUIRED`; self, actingAs and token paths are different models ([K24], [D03]).
- Registry classifications cover content-write, rename (still gated pending `composedBy`), delete, access, grants, transfer, settlement, rollback and history disclosure; actual call sites, not registry presence, determine enforcement ([K29], [K30], [K24], [K17], [K18], [K16]).
- Recipient changes from markdown content recheck media-share/disclosure permission rather than treating all content writes as harmless ([K10], [K13]).

Hardening gaps (proposals, not authorization to redesign these rails):

1. **Explicit identity context and capability checks.** Reconcile plugin X-Acting-As with actingFor policy and preserve composer separately; test human, org, agent-self, denied context and revoked grant. Coarse delegation accepts any active grant or legacy membership rather than media-specific authority; several workspace calls omit a `service: "media"` restriction ([K11], [K25], [K01]–[K04], [P01]). Never fix a denial by retrying under a different owner.
2. **Approval coverage and attribution.** Snapshot/branch/rollback handlers do not invoke the policy helper; rollback is merely registered. Content PUT does not pass the raw agent as `composedBy` to the update pipeline. ActingAs and token callers intentionally do not trigger actingFor policy; do not claim a universal agent gate ([K01]–[K03], [K13], [K24]). Reuse policy and record actor/owner on mutations; don't invent a second approval system.
3. **Owned create-only semantics.** Global CID dedup can return another DID's alias and same-byte uploads can collapse distinct paths. Require a fresh owner/path alias while retaining blob-level dedup; verify response owner/ID before materializing anything ([K15]).
4. **Conditional atomic publication.** Add expected asset CID and expected branch HEAD with stale-write 409, idempotency and an atomic generation boundary. Current owner locking serializes writes but does not compare client base; snapshot insert and HEAD update are separate and can report success after HEAD failure ([K13], [K01]).
5. **Paths, exclusions and removals.** Define canonical relative paths, unique ownership, collision rules, safe local materialization and signed tombstones. Exclude credentials, `.git`, caches and build output; reject absolute/parent paths, unsafe symlinks and out-of-root writes. Folder memberships and display filenames are insufficient; current delete paths destroy files/reference or join rows ([K15], [K16], [K19], [K20], [D02]).
6. **History retrieval and least disclosure.** Add authorized snapshot-body/history-byte retrieval, with current per-file permissions and explicit per-file history overrides evaluated on each read. Branch list alone exposes no manifest, history returns references, and `hasHistoryAccess(callerDid, ownerDid)` currently only checks owner/broad grant ([K02], [K05], [K06]). A workspace-wide grant is inappropriate as the default way to share MEMORY history.
7. **Retention and audit.** History-grant DELETE hard-deletes rows without the POST delegation gate; snapshot/branch/rollback only persist state/log messages, not signed state-change attestations. Replace deletion with attested revocation and retain prior states; rollback must not erase history ([K04], [K01]–[K03]). Do not reuse current media deletion as an automatic sync tombstone ([K16]).
8. **Durability and signing acknowledgement.** Ordinary creation may use unsigned `.fair`, Lore writes may fail non-fatally, and ordinary update resigns existing manifest data separately from changing the content CID. Snapshot CID computation alone is not an agent signature ([K15], [K13], [K01]). Require a durable content-bound receipt with real composer provenance before marking a local edit synced.
9. **Validation and retry fidelity.** Snapshot malformed JSON defaults to main; branch names are merely trimmed; duplicate branch POST can describe an uninserted generated row. Validate a stable contract, bound names and use reread/idempotent results rather than confusing success responses ([K01], [K02]).
10. **Discovery and reconciliation.** Other-DID listing is public-only even when an individual private asset is shared; snapshots include all active owner media; `document.changed` publication is best effort and only emitted by this update path for selected authored MIME types ([K12], [K01], [K13]). Add a grant-scoped mirror manifest/cursor and periodic reconciliation; events alone cannot prove convergence.

## 5. Private files and who sees them

MEMORY.md, USER.md and daily logs are ordinary text/markdown assets to these read checks; there is no filename-specific exemption. Use explicit private upload context rather than inheriting an app default; missing access defaults private ([K12], [K15], [K07]).

- **Agent-owned private file:** agent self session can read/write; the human principal does not automatically match the owner. The owner can explicitly share that asset with the principal through allowed-DID access; this grants read, not overwrite ([K07], [K08], [K14], [D01]).
- **Principal-owned private file:** principal can read/write; a bare agent session is not that principal. An explicit read grant permits that asset's read, while authorized effective-principal context can satisfy owner-write checks ([K07], [K11], [K14]).
- **Organization-owned private file:** the async read wrapper additionally admits active group/business members. Therefore “private” does **not** mean “only this employee's agent and human”; do not store an employee-private memory on the org DID expecting member isolation ([K09]).
- **History:** a file's allowed-DID read grant does not satisfy `hasHistoryAccess`; conversely that function does not check current per-file read access, so a broad history recipient can receive revision references independently. Do not equate head ACL and history ACL ([K05], [K06]).
- **Discovery:** a shared asset ID can be read with a grant, but listing `?did=principal` still returns public assets only. Keep an authorized index of shared files rather than concluding that an empty public listing means no workspace ([K12]).

Thus **yes**, per-file controls cover the proposed private files; **no**, existing controls do not establish identical principal/agent views, employee isolation on a shared org owner, or per-file history overrides.

## 6. Bidirectional sync and conflict rule

The following is the proposed protocol, not a claim that the current plugin already runs it. Implement after the relevant hardening children; current unconditional PUT is not safe multi-writer sync ([K13]).

1. **Bind and bootstrap (Imajin → OpenClaw).** Resolve the configured owner under validated personal/org/self auth, fetch the authorized mirror index and its generation, page all index entries, fetch exact allowed bytes and verify returned CIDs/owner. Atomically materialize an owner-keyed local cache with restricted filesystem permissions. Keep asset ID, canonical relative path, last accepted CID, base content and remote generation outside the agent-editable tree. Fail closed on auth failure; never hydrate one principal's cache into another session.
2. **Observe local edits (OpenClaw → Imajin).** Use an allowlisted watcher plus periodic scan; ignore our own materialization writes and excluded files. Debounce and compare content against the accepted base. Queue durable unsent operations containing owner/path/asset/base CID, but never credentials. Create once with correct owner/path semantics, then update the stable asset ID; snapshot after acknowledged batches, not each edit.
3. **Conflict rule: remote committed truth wins; no edit is discarded.** Compare base B, remote R and local L. If L=B, pull R. If R=B, propose a conditional write of L against B. If L=R, acknowledge without a write. If both differ, keep R in the authoritative workspace, preserve L/base in a private pending-conflict store and request owner review; never auto-overwrite instruction/memory conflicts. A 409 re-enters this comparison. Do not upload a conflict variant into live assets just to name a branch.
4. **No false successful state.** A preflight GET followed by unconditional PUT is not compare-and-swap. Until conditional publication exists, restrict the pilot to a single writer and stop rather than silently overwriting an unexpected remote generation. Require an acknowledgement binding asset CID and branch generation before advancing the local base; resume the same idempotency key after transport uncertainty.
5. **Reconcile and revoke.** Use notifications as hints plus periodic authoritative inventory/revision checks; handle restart, missed events, stale credentials and out-of-order deliveries. Remote signed tombstones hide the cached file while retaining history; local disappearance merely proposes removal. Revoked access makes bytes unavailable to future sessions; quarantine unsent changes rather than publishing under another DID. A cache is not guaranteed retroactively erasable after disclosure.
6. **Rollback and import.** Never materialize a rewind by calling today's pointer-only rollback and assuming current files changed. Fetch the authorized old bytes, publish an explicitly approved new content generation, and snapshot it, preserving the rollback event and parent history. Keep Git import source and provenance separate from the active mirror ([K03], [K05], section 2).

For [imajin-ai #3690][D04], suggestions target these stable per-file assets and the subscribed author DID/path/rule, with opt-in and human review. Treat base→new intent and adopted/adapted/declined/conflict outcomes as suggestion metadata; never force-render upstream templates onto files, and never implement grant conditions as hidden force-edit authority. The kernel carries signed proposals; receiving-agent semantic review and human choices remain separate. This research does not revive the superseded “required rules cannot be declined” comment.

## 7. Proposed children of #158 — not filed

All are proposals for Jin to groom/file after review. Repo names are explicit; IDs C1–C9 are local document labels, not GitHub issues. Dependencies mean merged-to-main, not deployed. Scope each child as one reviewable deliverable; none authorizes a whole new storage system.

- **C1 — Define workspace owner binding and safe relative-path manifest.** Size: **3**. Repo: **ima-jin/openclaw-imajin-plugin**. Depends on: #239 reviewed. Specify agent/self versus served personal/org ownership per file category, exclusions, stable path→asset index and cache key; capture personal/org negative fixtures. Obtain owner-model approval before implementation; retain RFC-44 separation. No sync behavior yet.
- **C2 — Harden existing media/workspace authority and signed retention.** Size: **5**. Repo: **ima-jin/imajin-ai**. Depends on: C1. Address gaps 1, 2 and 7 using current authority/policy/attestation helpers: explicit capability/context checks, composer provenance, attested non-destructive history-grant revocation. Test self, valid principal, org, denied/revoked context and approval boundaries; do not add a competing permission model.
- **C3 — Add owner/path-safe create aliases for workspace files.** Size: **3**. Repo: **ima-jin/imajin-ai**. Depends on: C1. Address gap 3 and the path-contract portion of gap 5; separate alias creation from blob dedup, enforce owner/path uniqueness and idempotency, private-by-default. Same bytes in two paths or DIDs must remain independently owned and editable.
- **C4 — Add conditional, durable workspace generation publication.** Size: **5**. Repo: **ima-jin/imajin-ai**. Depends on: C2, C3. Address gaps 4, 8 and 9 with expected CID/HEAD, durable content-bound acknowledgements and atomic manifest/HEAD publication, retaining existing snapshots/branches. Test competing writers, repeated request, bad branch input and storage failure. Branch-local Git-style live trees remain outside this slice.
- **C5 — Expose grant-scoped mirror manifest and retained revision reads.** Size: **5**. Repo: **ima-jin/imajin-ai**. Depends on: C1, C2, C4. Address gaps 6 and 10: authorized index/snapshot bodies, per-file history decisions and byte retrieval, without broad default history disclosure. Test a revoked file, shared file absent from public listing, org versus personal access, and tombstones. No suggestion merger.
- **C6 — Hydrate an owner-isolated OpenClaw workspace cache.** Size: **4**. Repo: **ima-jin/openclaw-imajin-plugin**. Depends on: C1, C3, C5. Implement section 6 inbound only, auth binding, safe paths, CID checks and atomic cache replacement; tests must prove no cross-owner cache reuse or out-of-root writes. This is the first managed-files slice useful to #3690.
- **C7 — Publish local batches with conflict-preserving reconciliation.** Size: **5**. Repo: **ima-jin/openclaw-imajin-plugin**. Depends on: C4, C6. Implement section 6 outbound/retry/polling, remote-wins conflicts, pending local preservation and approved tombstones. Test B/R/L cases, missed events, offline restart, 409, revocation and no-op suppression. #3690 applying suggestions depends on this as well as C6.
- **C8 — Seed the allowlisted baseline and preserve Git provenance.** Size: **3**. Repo: **ima-jin/openclaw-imajin-plugin**. Depends on: C7 and explicit source-owner approval. Dry-run/import the current tree with a private archive/index; verify exclusions, independent aliases and restartability. Do not make lossless native history replay a first-sync requirement.
- **C9 — Optional linear Git history replay/export adapter.** Size: **5**. Repo: **ima-jin/openclaw-imajin-plugin**. Depends on: C5, C7, C8 and explicit import approval. Preserve original graph/metadata in the archive/index and replay only into an isolated import workspace; report all native losses from section 2. Do not claim native multi-parent or branch-isolated trees without a separately groomed kernel contract.

Sequencing: C1 → C2/C3 → C4 → C5 → C6 → C7 → C8 → optional C9. The existing #3690 owns trusted-DID subscription, proposal events and review UX; do not file duplicate suggestion children here. Branch-per-writer editing needs further grooming if desired, not an implicit promise inside C4 or C9.

## 8. Reproducible research acceptance checks

Because the only added file is this document, its seven acceptance tests live here rather than in a second test file. They are **static evidence/document regression checks**, not kernel runtime tests, not a claim that proposed hardening is implemented, and not a substitute for review of each cited behavior. No new executable auth/validation boundary is added by this PR.

Run the following Python block with three positional arguments: this document, an `imajin-ai` checkout containing the pinned commit, and this plugin checkout containing the pinned plugin commit. It reads committed source with `git show`; it does not call dev, mutate data, or require secrets. Extract the `python` fence into a temporary `.py` file to execute it. Existing plugin tests/typecheck remain separate CI checks.

```python
import pathlib
import re
import subprocess
import sys
import unittest

doc_path, kernel, plugin = map(pathlib.Path, sys.argv[1:])
text = doc_path.read_text()
prose = text.split("## 8. Reproducible research acceptance checks")[0]
KERNEL = "10fb54fdd5d79f595c19542397e1366171c9efc6"
PLUGIN = "4877da4ba572fb6b03ee14311fd84941ff64be85"

def source(path, repo=kernel, sha=KERNEL):
    return subprocess.check_output(
        ["git", "-C", str(repo), "show", f"{sha}:{path}"], text=True
    )

def section(number):
    return prose.split(f"## {number}. ", 1)[1].split("\n## ", 1)[0]

class ResearchAcceptance(unittest.TestCase):
    def test_1_inventory_and_citations(self):
        inventory = section(1)
        for route in ("snapshot", "branch", "rollback", "history-grant",
                      "/content", "/access", "/grants", "/folders"):
            self.assertIn(route, inventory)
        refs = re.findall(
            r"https://github.com/ima-jin/(imajin-ai|openclaw-imajin-plugin)"
            r"/blob/([a-f0-9]{40})/([^)\s]+)#L(\d+)-L(\d+)", text
        )
        self.assertGreaterEqual(len(refs), 25)
        for name, sha, path, first, last in refs:
            repo, expected = (kernel, KERNEL) if name == "imajin-ai" else (plugin, PLUGIN)
            self.assertEqual(sha, expected)
            lines = source(path, repo, sha).splitlines()
            self.assertTrue(1 <= int(first) <= int(last) <= len(lines), path)
        for route, anchor in (
            ("snapshot", "db.insert(workspaceSnapshots)"),
            ("branch", ".onConflictDoNothing()"),
            ("rollback", ".values({ id: branchId"),
            ("history-grant", ".delete(workspaceHistoryGrants)"),
        ):
            self.assertIn(anchor, source(
                f"apps/kernel/app/media/api/workspace/{route}/route.ts"))

    def test_2_git_mapping_and_losses(self):
        for term in ("Commit → snapshot", "Branch → workspace branch",
                     "History import", "Lossless", "Lossy", "one publishing writer"):
            self.assertIn(term, section(2))
        snapshot = source("apps/kernel/app/media/api/workspace/snapshot/route.ts")
        self.assertIn("parentSnapshotId", snapshot)
        self.assertIn('eq(assets.status, "active")', snapshot)

    def test_3_self_and_principal_auth(self):
        for term in ('onBehalfOf: "self"', "X-Acting-As", "actingFor → actingAs → id",
                     "workspaceOwnerDid", "[D01]", "[D02]"):
            self.assertIn(term, section(3))
        acting = source("packages/auth/src/acting-did.ts")
        self.assertIn("identity.actingFor ?? identity.actingAs ?? identity.id", acting)
        client = source("src/client.ts", plugin, PLUGIN)
        self.assertIn('opts?.onBehalfOf === "self"', client)
        self.assertIn('this.actAsHeader = config.actAsHeader ?? "X-Acting-As"', client)

    def test_4_gating_and_numbered_gaps(self):
        gaps = section(4)
        self.assertEqual(len(re.findall(r"^\d+\. \*\*", gaps, re.M)), 10)
        self.assertIn("AGENT_APPROVAL_REQUIRED", gaps)
        self.assertIn("actingFor", gaps)
        policy = source("packages/auth/src/delegation-policy.ts")
        self.assertIn('mutation.class === "reversible"', policy)
        self.assertIn("if (!source.actingFor", policy)

    def test_5_private_file_boundaries(self):
        private = section(5)
        for term in ("MEMORY.md", "USER.md", "Agent-owned", "Principal-owned",
                     "Organization-owned", "not", "History"):
            self.assertIn(term, private)
        read = source("apps/kernel/src/lib/media/read-access.ts")
        write = source("apps/kernel/src/lib/media/write-access.ts")
        self.assertIn("requesterDid === subject.ownerDid", read)
        self.assertIn("getAllowedDids(subject.access).includes(requesterDid)", read)
        self.assertIn("requesterDid !== subject.ownerDid", write)
        self.assertIn("if (subject.immutable)", write)
        wrapper = source("apps/kernel/src/lib/media/authorize-read.ts")
        self.assertIn("if (base.allowed || !requesterDid)", wrapper)
        self.assertIn("isGroupMember(subject.ownerDid, requesterDid)", wrapper)
        self.assertIn("return allowed ?", wrapper)

    def test_6_sync_and_conflicts(self):
        for term in ("Imajin → OpenClaw", "OpenClaw → Imajin", "L=B", "R=B",
                     "L=R", "409", "no edit is discarded", "Revoked access",
                     "not compare-and-swap", "tombstones"):
            self.assertIn(term, section(6))

    def test_7_sized_repo_dependency_breakdown(self):
        children = re.findall(
            r"^- \*\*(C\d+) — (.+?)\.\*\* Size: \*\*(\d+)\*\*\. "
            r"Repo: \*\*(ima-jin/(?:openclaw-imajin-plugin|imajin-ai))\*\*\. "
            r"Depends on: ([^\n]+)", section(7), re.M
        )
        self.assertEqual(len(children), 9)
        ids = {child[0] for child in children}
        for child, title, size, repo, deps in children:
            self.assertTrue(1 <= int(size) <= 5, child)
            self.assertTrue(title and repo and deps, child)
            for dependency in re.findall(r"\bC\d+\b", deps):
                self.assertIn(dependency, ids)
                self.assertLess(int(dependency[1:]), int(child[1:]))
        self.assertIn("not filed", prose)

unittest.main(argv=[sys.argv[0]])
```

These checks deliberately distinguish documentary evidence from future behavior. Children must add runtime negative tests for their own new authorization/validation contracts, including personal and acting-as-org contexts; static text checks cannot establish permission safety.

## Evidence references

### Kernel implementation — pinned origin/main

[K01]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/app/media/api/workspace/snapshot/route.ts#L25-L150 "apps/kernel/app/media/api/workspace/snapshot/route.ts:25-150"
[K02]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/app/media/api/workspace/branch/route.ts#L16-L142 "apps/kernel/app/media/api/workspace/branch/route.ts:16-142"
[K03]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/app/media/api/workspace/rollback/route.ts#L24-L114 "apps/kernel/app/media/api/workspace/rollback/route.ts:24-114"
[K04]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/app/media/api/workspace/history-grant/route.ts#L28-L137 "apps/kernel/app/media/api/workspace/history-grant/route.ts:28-137"
[K05]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/app/media/api/assets/[id]/history/route.ts#L24-L74 "apps/kernel/app/media/api/assets/[id]/history/route.ts:24-74"
[K06]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/media/history-resolver.ts#L36-L118 "apps/kernel/src/lib/media/history-resolver.ts:36-118"
[K07]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/media/read-access.ts#L18-L86 "apps/kernel/src/lib/media/read-access.ts:18-86"
[K08]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/media/apply-grants.ts#L33-L136 "apps/kernel/src/lib/media/apply-grants.ts:33-136"
[K09]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/media/authorize-read.ts#L71-L109 "apps/kernel/src/lib/media/authorize-read.ts:71-109"
[K10]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/media/require-media-auth.ts#L16-L141 "apps/kernel/src/lib/media/require-media-auth.ts:16-141"
[K11]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/packages/auth/src/require-auth.ts#L188-L423 "packages/auth/src/require-auth.ts:188-423"
[K12]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/app/media/api/assets/route.ts#L194-L450 "apps/kernel/app/media/api/assets/route.ts:194-450"
[K13]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/media/update-asset.ts#L98-L300 "apps/kernel/src/lib/media/update-asset.ts:98-300"
[K14]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/media/write-access.ts#L35-L46 "apps/kernel/src/lib/media/write-access.ts:35-46"
[K15]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/media/create-asset.ts#L138-L398 "apps/kernel/src/lib/media/create-asset.ts:138-398"
[K16]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/app/media/api/assets/[id]/route.ts#L19-L208 "apps/kernel/app/media/api/assets/[id]/route.ts:19-208"
[K17]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/media/routes/access.ts#L15-L129 "apps/kernel/src/lib/media/routes/access.ts:15-129"
[K18]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/media/routes/grants.ts#L12-L96 "apps/kernel/src/lib/media/routes/grants.ts:12-96"
[K19]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/app/media/api/folders/route.ts#L13-L89 "apps/kernel/app/media/api/folders/route.ts:13-89"
[K20]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/media/safe-path.ts#L39-L79 "apps/kernel/src/lib/media/safe-path.ts:39-79"
[K21]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/db/schemas/media.ts#L205-L267 "apps/kernel/src/db/schemas/media.ts:205-267"
[K22]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/auth/agent-provisioner.ts#L132-L190 "apps/kernel/src/lib/auth/agent-provisioner.ts:132-190"
[K23]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/auth/staff-template-source.ts#L19-L86 "apps/kernel/src/lib/auth/staff-template-source.ts:19-86"
[K24]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/packages/auth/src/delegation-policy.ts#L113-L180 "packages/auth/src/delegation-policy.ts:113-180"
[K25]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/src/lib/auth/agent-authority.ts#L62-L140 "apps/kernel/src/lib/auth/agent-authority.ts:62-140"
[K26]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/packages/auth/src/acting-did.ts#L20-L46 "packages/auth/src/acting-did.ts:20-46"
[K27]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/app/media/api/assets/[id]/content/route.ts#L39-L194 "apps/kernel/app/media/api/assets/[id]/content/route.ts:39-194"
[K28]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/apps/kernel/app/media/api/assets/[id]/folders/route.ts#L12-L80 "apps/kernel/app/media/api/assets/[id]/folders/route.ts:12-80"
[K29]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/packages/auth/src/delegation-routes.ts#L86-L160 "packages/auth/src/delegation-routes.ts:86-160"
[K30]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/packages/auth/src/delegation-routes.ts#L239-L260 "packages/auth/src/delegation-routes.ts:239-260"

### Plugin implementation — pinned origin/main

[P01]: https://github.com/ima-jin/openclaw-imajin-plugin/blob/4877da4ba572fb6b03ee14311fd84941ff64be85/src/client.ts#L318-L486 "src/client.ts:318-486"
[P02]: https://github.com/ima-jin/openclaw-imajin-plugin/blob/4877da4ba572fb6b03ee14311fd84941ff64be85/src/client.ts#L696-L821 "src/client.ts:696-821"

### Decisions and downstream constraints

[D01]: https://github.com/ima-jin/imajin-ai/issues/1545 "Self-authorship ruling, refinement and implementation confirmation"
[D02]: https://github.com/ima-jin/imajin-ai/blob/10fb54fdd5d79f595c19542397e1366171c9efc6/docs/canon/rfcs/RFC-44-tiered-sovereign-agent-memory.md#L17-L60 "docs/canon/rfcs/RFC-44-tiered-sovereign-agent-memory.md:17-60 — agent-owned scratch and principal share separation; architecture-first"
[D03]: https://github.com/ima-jin/imajin-ai/issues/2360 "Existing blanket delegation policy"
[D04]: https://github.com/ima-jin/imajin-ai/issues/3690#issuecomment-7876767555 "Latest ruling: opt-in suggestions from trusted author DIDs, per file; no forced org edits"
