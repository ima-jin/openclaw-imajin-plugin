# Loop-addressed session command executor (#51, #77)

Signed, DID-addressed session commands arrive over the plugin's existing
outbound kernel WebSocket, are verified, executed against the **local** OpenClaw
gateway, and attested back as signed `loop.session.*` events.

The kernel addresses **loops, not harness sessions** (DECISION a, Ryan,
2026-10-17). The plugin alone resolves a loop to a local gateway target.
The kernel never needs to read lifecycle `refs.sessionKey`, construct a
session key, or interpret one from an approval card.

Rulings this follows: the kernel never addresses a gateway — it addresses the
agent DID bound to the principal via `serviceOf` (RFC-31 v2, ima-jin/imajin-ai#2407,
epic #1758, per-principal endpoint #2251); commands ride the existing outbound
WS; every command is countersigned per the wish-and-grant chain
(ima-jin/imajin-ai#2084); this generalizes the #2321 approval-echo path.

Off by default. Enable with `plugins.entries.imajin.config.sessionCommands`:

```json
{
  "enabled": true,
  "kernelPublicKeyHex": "<64-hex Ed25519 public key of the kernel's command signer>",
  "kernelDid": "did:imajin:<kernel>",
  "requirePrincipalCountersignature": true
}
```

`kernelPublicKeyHex` is required and pinned — it is the only key whose grant the
plugin accepts. `kernelDid` (optional) additionally pins `issuer`. When `actAs`
is set, a command's `principal` must equal it.

## Command frame

> The #2251 router does not yet publish a typed schema for these frames. This
> is the plugin-side contract the kernel half should emit; it is isolated in
> `src/session-commands.ts` so a schema change is a one-file edit.

```json
{
  "type": "session.send",
  "commandId": "<unique id>",
  "to": "<agent DID>",
  "principal": "<principal DID the agent serves>",
  "issuer": "<kernel DID>",
  "issuedAt": "2026-10-06T16:00:00.000Z",
  "expiresAt": "2026-10-06T16:05:00.000Z",
  "payload": { },
  "signature":        { "keyId": "<hex pubkey>", "alg": "ed25519", "sig": "<hex>" },
  "countersignature": { "keyId": "<hex pubkey>", "alg": "ed25519", "sig": "<hex>" }
}
```

Both signatures are Ed25519 over
`canonicalize({ type, commandId, to, principal, issuer, issuedAt, expiresAt|null, payload })`
(the same canonical JSON as the loops rail). `signature` is the kernel's grant;
`countersignature` is the principal's wish, checked against the principal's
currently registered key (`GET /registry/api/identity/:did`). `expiresAt`
defaults to `issuedAt + 5 min`.

| type | payload | gateway call (scope) |
| --- | --- | --- |
| `session.send` | `{ loopId, message, agentId? }` | locally resolved `chat.send` (`operator.write`), `idempotencyKey = commandId` |
| `session.approve` | `{ approvalId, loopId?, kind?: "exec" \| "plugin" }` | `exec`/`plugin.approval.resolve` `allow-once` (`operator.approvals`) |
| `session.deny` | `{ approvalId, loopId?, kind? }` | same, `deny` |
| `session.abort` | `{ loopId, runId? }` | locally resolved `chat.abort` (`operator.write`) |
| `session.spawn` | `{ task, parentLoopId?, label?, agentId?, group?, model? }` | `sessions.create` (`operator.write`), `idempotencyKey = commandId` |
| `session.archive` | `{ loopId }` | `sessions.patch({key,expectedSessionId,archived:true})` (`operator.write`) |
| `session.reset` | `{ loopId }` | per-request /jin operator approval, then `sessions.reset({key,expectedSessionId,reason:"reset"})` on a one-shot `operator.admin` connection |
| `session.label` | `{ loopId, label }` | `sessions.patch({key,expectedSessionId,label})` (`operator.write`) |
| `session.history` | `{ loopId }` | local `chat.history({sessionKey,limit:20,maxBytes:65536})`, publishes typed signed loop output |

Send/abort accept a local `sessionKey` instead of `loopId` for compatibility.
Parented spawn likewise accepts local `parentSessionKey` instead of
`parentLoopId`; neither key is required from the kernel. If both forms are
supplied they must identify the same local target. A supplied loop ID always
takes precedence: unknown, foreign, ended or superseded loops fail closed as
`loop_not_found`, **never** falling back to a supplied session key. Conflicting
forms fail as `loop_target_mismatch`. Malformed IDs fail as `invalid_payload`.
Lookups use only the plugin's currently active registry, not a gateway lookup,
transcript scrape, or reverse derivation from an untrusted loop ID. After a
restart an unobserved loop is unavailable until inventory or lifecycle hooks establish it.
Loop-addressed commands require loop lifecycle tracking to be enabled.

An unparented spawn creates a root loop. A parented spawn resolves its parent
locally and registers the gateway-returned child under that parent, using the
same IDs as lifecycle hooks. `group` and `model` are forwarded unchanged when
present. A spawn missing a gateway-returned child target fails rather than
attesting an invented child; a parent ending during spawn can likewise prevent
lineage registration and produces a failure, not a claim that no child ran.

`allow-always` is unreachable, and `sessions.create` is never sent
`permissionMode` / `toolOverrides` / `execNode` / `incognito`, so a remote command
does not request `operator.admin` on the shared connection. That connection starts for
inventory when loops are enabled, retaining scopes `operator.write` +
`operator.approvals` (`operator.write` implies read in OpenClaw).

## Inventory, lifecycle and history (#109)

With loops enabled, boot and each Gateway reconnect subscribe using
`sessions.subscribe({})`, then enumerate **all pages** of `sessions.list`
(including archived/global/unknown rows, no age or configured-agent filter).
`sessions.changed` triggers a coalesced refresh, not periodic polling. Kernel
WS reconnect also re-publishes the inventory. Dashboard, Telegram DM, and
warp-events top-level threads publish `openclaw.session`; subagent/cron/ACP
and `spawnedBy` rows are excluded. Children keep the parent session's loop ID.
Labels, agent ID, last activity (epoch ms), and blocked-on-you accompany signed
lifecycle events; harness keys stay in the established `refs.sessionKey`.
Metadata reconciliation does not wait for history backfill.

Archive is the delete: `archived:true` hides the Gateway row and publishes
`loop.finished` / `archived`, without removing the record or transcript.
Reset/label/archive require an observed active loop, and patches check that
the Gateway row still exists, guarded by `expectedSessionId`; they never create
a missing session. Extra payload fields (including local session keys) are
rejected for the four new command types. Labels must be nonblank, at most 256
characters. Every success/rejection uses the same signed attestation chain.

### Per-request reset approval (#115)

Published `openclaw@2026.9.5` and `@2026.10.5` classify
`sessions.reset` as `operator.admin` (`dist/method-scopes-*.mjs` and
`core-method-policy-*.mjs`). The shared session connection remains exactly
`operator.write` + `operator.approvals`; even an injected scope list cannot
enable reset there. No new standing config scope is introduced.

With both `sessionCommands.enabled` and the existing approvals bridge enabled,
each verified reset stages a `session-reset:once` card on **/jin → Operator
approvals**. This internal source needs no `approvals.sources` entry. The
command's acting `principal` must equal `approvals.operatorDid` (an organization
DID when acting as that organization), in addition to the existing `actAs` and
`serviceOf` checks. A personal-session DID is never substituted for an acting
organization.

The signed card binds the command ID, agent DID, acting principal, loop ID,
method/scope, native `expectedSessionId`, target-key hash and expiry. Raw local
session keys never leave the plugin. The bridge requires an Ed25519
countersignature under the acting operator's current registered key **even when**
`requireOperatorCountersignature` is false, checks the exact staged content hash,
and recomputes the current hash. The source rechecks service ownership and the
active native session immediately before consuming the grant.

The shipped kernel contract (imajin-ai PR #3483) accepts the signed request at
`POST /notify/api/send`, with `to` equal to that exact personal or org principal,
`scope: "operator.approval.requested"` and `data` equal to the signed card.
The agent signature and `sha256:` content hash cover exactly
`{proposalId, source, kind, summary, keysTouched, detail}`, including the native
revision pin in `detail.sourceRevision`. The hash is not refreshed at decision time.

A personal operator submits `operatorSignature` to
`POST /jin/api/operator-approvals/<proposalId>/decision`. A human acting as the
org submits `actorSignature` with `X-Acting-As` set to that org instead. Both
sign canonical `{contentHash, decision, decidedAt}` using the **bare** staged
digest; reset accepts neither `mode` nor `replyMessage`. Org decisions require
live human owner/admin membership with Jin access, an explicit org-issued
`session-reset:decide` grant whose audience includes that org, and explicit
org-to-node signing custody for purpose `operator.session-reset`. These are
kernel authorization checks, not authority inferred by the plugin from actor fields.

The witnessed org event retains the org in `issuer` and `decidedBy`, the exact
`sha256:<staged digest>`, and an org-key `operatorSignature`; `actorDid` and
`actorSignature` separately retain the human wish for audit. Personal events have
no actor fields. The plugin verifies the configured operator's signature, never
the actor or node key as a substitute. Org custody is delegated node signing,
not a claim that the human holds an independent org private key. A failed kernel
authorization/custody check produces no grant; the pending plugin request still
expires with the signed `missing_scope` refusal.

Only that approve leg opens a dedicated loopback `operator.admin` connection,
issues **one** `sessions.reset` with the reviewed native ID and `reason:"reset"`,
and closes the connection in `finally` on success or failure. There is no config
write, shell command, standing admin client or grant reusable by a later reset.
The Gateway's `expectedSessionId` guard rejects replacement between recheck and
RPC. Archive/label still use their existing write-scope paths; no
`sessions.delete` call is added.

A request waits at most until the earlier of its signed expiry and
`issuedAt + 5 min`. Denial, withdrawal, expiry, changed target/ownership,
unavailable bridge and card-publication failure never open admin and attest
`loop.session.reset.failed` with `reason:"missing_scope"` and actionable
`detail` pointing to /jin Operator approvals. A missing native session is
`session_not_found`; other Gateway execution errors remain redacted
`gateway_error`. Both success and refusal use the existing signed command
attestation, with `commandId` joining the approval card to its outcome.
Pending requests are bounded to 128 and memory-only: plugin replacement or
restart cannot restore privileged authority; submit a fresh reset wish.

When an active thread is first inventoried (or reset to a new native ID),
recent history is backfilled. On thread open, the kernel can send a signed
`session.history` wish through the existing WS. Only the plugin reads
`chat.history`; it signs `loop.progress` envelopes with #2406 `output` shapes:
`{kind:"text",text,role?}`, `{kind:"tool_call",callId,name,args}`, and
`{kind:"tool_result",callId,result,isError?}`. Blocking state is preserved.

### Restart-safe incremental backfill

The plugin stores each native `sessionId`'s last emitted output point and
archive flag in `<stateDir>/session-inventory-<publisher-hash>.json`, resolving
the **existing** `wsNotifications.stateDir` or the `imajin-ws-state` directory
next to `keypairPath`. The file is publisher/endpoint/principal isolated.
It contains hashed local session identities, hashed event points and flags
only; no raw session keys, native IDs, turns, tool args/results, or credentials.
Writes are serialized, mode `0600`, and atomically renamed after each emitted
block drains through the ordered sender.

Boot, reconnect, changed-event refresh, and signed `session.history` opens
read the bounded recent tail but publish **only after** the saved point.
Two boots with the same sessions emit zero duplicate backfill events; a new
turn emits only that turn. Native message ID/timestamp plus redacted output
and block position define stable cursor hashes; ID-less rows fall back to
content/occurrence hashes. If the point aged out of the last-20-entry window,
only the available recent tail can be published. A new native session ID
gets its own cursor even when it reuses a thread key. Manual opens and automatic
backfills share one ordered checkpoint path to avoid concurrent replays.

Archived rows restore local ended/tombstone state without republishing an
already-recorded `loop.finished`; unarchive clears the flag without deleting
the saved history point. Missing files are first boot. Corrupt/unreadable
checkpoints fail closed with a generic availability warning, rather than
silently treating all history as unseen. A write error stops that backfill
without advancing the persisted point.

These are restart checkpoints, not a cross-system exactly-once transaction:
the existing sender remains best-effort, and a crash between emission and its
checkpoint write can replay that final uncheckpointed block. No kernel ingest
dedupe or transcript reads are introduced.

Bounds: last **20 Gateway message entries** (a conservative turn cap, so a
user/assistant exchange counts as two), at most 8 blocks per entry, 80 blocks
per snapshot, 2048 characters per string, 6 JSON levels / 200 visited nodes,
20 children per collection, and **12 KiB UTF-8 per output** (below the kernel's
16 KiB inline cap). Oversized args/results become `[truncated]`. Existing
`wake-redaction.ts` and loop redaction mask secret fields, quoted assignments,
bearer headers, key/token patterns and opaque credential-shaped strings before
clipping/signing. System/thinking/image/raw transcript metadata are excluded.
History remains in the event record when a session is archived.

Kernel enum/routing and Runs controls, including history-on-open dispatch, are
tracked in [imajin-ai#3036](https://github.com/ima-jin/imajin-ai/issues/3036),
a native child of [#2288](https://github.com/ima-jin/imajin-ai/issues/2288).

## Verification (nothing executes until all pass)

shape → signature present → `to` is this agent → `issuer` (+ pinned kernel key)
→ signature valid → time window (±60 s skew, TTL) → replay (`commandId`) →
`principal` ∈ this agent's `serviceOf` (re-read per command, fail closed) →
principal countersignature → payload shape → local loop/binding resolution →
shared approval execution claim (when applicable) → gateway.

Replay state is only consumed by frames that pass the kernel signature check, so
an unauthenticated frame cannot burn a `commandId`.

## Attestations

Every frame gets exactly one attestation — completed, failed, or rejected. It is
sent on the same WS as `{ type: "loop.session.<verb>.completed|failed", attestation }`
where `attestation` is the agent-signed envelope (`signMessage`, same shape as
`openclaw.approval.requested`) and `payload` is:

```json
{
  "eventType": "loop.session.send.failed",
  "commandId": "…", "command": "session.send", "outcome": "failed",
  "principal": "…", "issuer": "…", "agentDid": "…",
  "payloadHash": "<sha256 hex of canonicalize(payload)>",
  "at": "…",
  "reason": "unsigned", "detail": "…",
  "loopId": "…", "parentLoopId": null,
  "runId": "…", "approvalId": "…", "approvalKind": "exec"
}
```

`loopId` identifies the resolved target; `parentLoopId` is its immediate parent
(null for a root). Successful spawn outcomes additionally carry `childLoopId`,
equal to `loopId`, with the resolved parent's ID in `parentLoopId`. The child
is immediately addressable by subsequent commands. `agentDid` is the executing
agent, also the signed envelope's `from`, not a client-supplied agent label.
The signed envelope covers all lineage fields; changing any invalidates it.
Gateway failures retain any already-resolved loop identity. Rejections before
resolution do not assert a trusted loop destination.

Only the hash of the command payload is attested — message text, task bodies
and session keys are never echoed. Gateway error details are generic to avoid
leaking local identifiers. Pre-execution rejection `detail` is redacted and capped.
Legacy native approval-ID-only commands remain supported; their outcomes gain
loop lineage when a native approval binding is available.

Reasons: `malformed`, `unsigned`, `misaddressed`, `issuer_mismatch`,
`invalid_signature`, `expired`, `not_yet_valid`, `replayed`, `principal_mismatch`,
`not_service_of`, `service_binding_unverifiable`, `missing_countersignature`,
`invalid_countersignature`, `invalid_payload`, `gateway_error`,
`approval_not_found`, `approval_already_executed`, `approval_binding_mismatch`,
`loop_not_found`, `loop_target_mismatch`, `nothing_to_abort`, `missing_scope`,
`session_not_found`.

## Native approval → loop binding

For a native gateway-exec approval with a known active owner, the approvals
bridge publishes on the existing authenticated WS:

```json
{
  "type": "loop.approval.bound",
  "attestation": {
    "from": "<agent DID>", "type": "agent", "timestamp": 0,
    "payload": {
      "loopId": "<owning loop>",
      "principalDid": "<configured operator DID>",
      "agentDid": "<agent DID>",
      "approvalId": "<native gateway approval ID>"
    },
    "signature": "<Ed25519 hex>"
  }
}
```

This uses the same `signMessage` envelope as outcomes. Verify the signature
against the agent's registered key and require `from === payload.agentDid`;
join cards using the native `approvalId` plus the verified principal and agent.
The binding comes **only** from the native source's local owner lookup, not a
client-selected destination or approval detail's session key. Unknown/foreign/
ended owners produce no binding. It is replayed for active tracked approvals
on authenticated reconnect, so startup-before-WS delivery is not lost.
Binding delivery is best effort and is not an approval execution outcome.

When resolving a bound approval, the session executor uses this same local
binding for the outcome. Any supplied `loopId` must match it, and its principal
and agent must match the verified command. A loop-addressed approval without a
native binding fails closed as `approval_binding_mismatch`.

## Exactly one approval execution rail

The plugin injects **one** `ApprovalExecutionRegistry` into the legacy
`operator.approval.decided` executor, the session executor, and the older
`approval.decision` gateway callback. Each claims the native approval ID
synchronously immediately before invoking its execution RPC, after its own
signature/authorization/content checks. A converted proposal cannot execute on
both rails, including when live events, catch-up and commands race.
Invalid commands do not consume approval claims.

For a proposal converted into `session.send`, `session.abort` or
`session.spawn`, include its native `approvalId` in the signed payload too.
These verbs claim the **same** registry immediately before their gateway RPC,
not just approve/deny. A bound conversion must target the owning loop (or use
it as spawn's parent); a mismatched destination is rejected before claiming.
The full command signatures cover this association and the new executable
payload. Omitting the association means an ordinary session command, not an
approval conversion.

Claims are retained for the process lifetime, without eviction or release even
when an execution response is lost. The legacy rail skips a previously claimed
approval; the session rail attests `approval_already_executed` rather than
claiming another rail's action succeeded. Fail-closed publish-error denials
also use the same claim. This is process-local at-most-once dispatch, not a
claim of durable exactly-once execution across plugin crashes; the gateway's
native approval pending state remains the restart backstop.

The principal's legacy approval signature over
`{contentHash, decision, decidedAt[, mode]}` is **not** a command wish signature.
A converted session command still requires signatures over its complete
canonical command body. The kernel integration must select one executable
fan-out rail; transport delivery is never execution success.

These typed events travel on the WS rather than `POST /api/loops`: the kernel's
loops ingest only accepts `loop.started|progress|blocked|finished`
(`LOOP_LIFECYCLE_TYPES`), and would 400 a `loop.session.*` type. The kernel half
must accept them from the socket (or extend the ingest vocabulary).

Session inventory and lifecycle are implemented by #109.
