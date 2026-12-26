# Gateway approvals bridge — sequence (#24, generalized by #33)

Plugin half of `ima-jin/imajin-ai#2059` (kernel half merged in
`ima-jin/imajin-ai` PR #2078), generalized into a source-adapter model by
#33 (companion kernel issue `ima-jin/imajin-ai#2152`). See `README.md` →
"Gateway approvals bridge" for config keys and what was deliberately left
out of v1.

## Requester identity in agents-map mode (#153)

The explicitly selected `gatewayAgent` remains the only gateway operator
authority (#139). Its authenticated socket alone accepts decisions and session
commands; its own client and node/DID-scoped cursor perform entitlement checks
and catch-up. Tenant sockets acquire no operator capability or decision handler.

Agent-authored approvals are signed by the originator's already-resolved sealed
identity, and `/notify/api/send` uses that same agent's `notify:send` service token
and unchanged `actAs` selector. Transport rejection never retries as main.
`gateway-exec` uses the host record's `agentId`/`sessionKey`; Workshop uses the
agent selected in the host workspace query, never fields inside a proposal;
system-agent uses host requester context when present; connection-send uses its
calling tool's host context. A missing/unresolved identity, malformed session,
conflicting agent/session, ambiguous Workshop proposal id, or unavailable
Workshop agent enumeration withholds publication. Blocking exec/send sources
are rejected through their existing fail-closed path. No unscoped Workshop list
is substituted in map mode.

Only genuine gateway administration (unattributed system-agent administration,
model-policy catalog proposals and operator-command session-reset consent)
retains the selected gateway signer. A session-reset owner is its target,
not a tenant claiming to originate the operator command.

Requester context stays local alongside the proposal's signer DID and acting
selector. Live and catch-up decisions both re-read source ownership and compare
the current resolved identity before the existing shared execution claim.
Content/revision drift checks, operator countersignatures, source-native revision
pins and execution idempotency remain required. The six-field kernel digest
contract is unchanged; exec `requestedBy` is derived from the resolved requester.
Loop-binding facts use that requester's signer and outbound socket only when a
local active-loop lookup proves the same DID owns the loop. This does not create
tenant loops, tenant command authority or bindings to a gateway-owned loop.

Persisted pre-attribution cards lacking a signer pin fail closed in map mode:
they are not silently relabelled or executed as another identity. Restage such
pending requests at their source after rollout. Existing node/gateway-DID state
and catch-up cursor scopes are unchanged. Internal webhook credentials and the
retired exec-outcome path are not reintroduced.

## Generic leg — one bridge, N `ApprovalSource`s (#33)

The sequence diagrams below ("Request leg" / "Decision leg") describe the
system-agent source concretely — they are still exactly accurate for it.
`GatewayApprovalsBridge` itself no longer talks to the OpenClaw Gateway
directly; it is driven by a `Map<string, ApprovalSource>` built from
`approvals.sources` (default: both `system-agent` and `skill-workshop`).

Verified `withdrawn` decisions use each source's optional `withdrawalDecision`
terminal non-apply action (#87): system-agent and gateway-exec map `reject`
to Gateway `deny`; Skill Workshop rejects with the tracked revision pin.
The usual pending/revision checks, execution deduplication, forgetting and
loop unblock all apply. A source with no cancel analog omits this capability
and retains a logged no-op after the hash and countersignature checks.

```
 approvals.sources: ["system-agent", "skill-workshop"]
                │                        │
                ▼                        ▼
   sources/system-agent.ts    sources/skill-workshop.ts
   (openclaw.approval.*,      (skills.proposals.list /
    approval.resolve)          .apply / .reject)
                │                        │
                │  ApprovalSourceRequest │  ApprovalSourceRequest
                │  {proposalId, kind:    │  {proposalId, kind:
                │   "system-agent:*",    │   "skill-workshop:*",
                │   summary,             │   summary, sourceRevision,
                │   sourceRevision}      │   detail}
                └───────────┬───────────┘
                            ▼
              GatewayApprovalsBridge (this file)
     fold sourceRevision into detail.sourceRevision → sign+hash the
     canonical 6-key payload → dedup by proposalId → POST /notify/api/send
                            │
                            ▼
                       Kernel (/jin)
           RECOMPUTES contentHash over the received 6-key payload;
           400 on mismatch (`ima-jin/imajin-ai#2154`)
                            │
     operator.approval.decided {proposalId, decision, decidedBy, contentHash}
                            ▼
              GatewayApprovalsBridge routes by the
              proposalId's TRACKED sourceId, then:
                1. decided event's `contentHash` != the one staged?
                   drift (no RPC needed).
                2. `source.getCurrent(id)` — not pending? no-op + evict.
                3. recomputed digest (current sourceRevision + detail)
                   != staged `contentHash`? drift.
                4. drift (either check) → `kernel.publishMismatch` +
                   `onDriftPolicy`: "leave" (system-agent, #24 parity) or
                   "restage" (skill-workshop, #33: evict + re-list so the
                   operator sees a fresh card at the current hash).
                5. no drift → `source.resolve(id, decision, sourceRevision)`.
```

Adding another source is exactly "one file + one `approvals.sources`
entry, no bridge edits" (#33 acceptance criterion) — implement
`ApprovalSource` (`src/sources/types.ts`) and register it in
`startGatewayApprovalsBridge` (`src/gateway-approvals-bridge.ts`). `gateway-
exec` (#38) is the first source that is opt-in ONLY (excluded from the
default `approvals.sources` set even when that config key is omitted) — see
`resolveEnabledApprovalSourceIds`'s module doc.

### `contentHash` digest definition (#2084)

```
contentHash = "sha256:" + sha256hex(canonicalize({
  proposalId, source, kind, summary, keysTouched, detail
}))
```

Exactly those six keys — matching the kernel's OWN recomputation
(`ima-jin/imajin-ai#2154`, `apps/kernel/src/lib/notify/operator-
approvals.ts`), which returns 400 on mismatch. There is no top-level
`sourceRevision`: each source's own NATIVE anti-tamper pin (the Gateway's
`proposalHash` for system-agent, Skill Workshop's `revisionHash`) rides
INSIDE `detail` as `detail.sourceRevision`, so `detail` is always present
(never omitted, even for system-agent) and the pin is covered by the hash.
The bridge signs the same canonical object with the agent DID keypair. The
kernel accepts an optional `"sha256:"` prefix on ingest; this bridge always
emits it.

### Skill Workshop source (#33, scope fix #35)

`sources/skill-workshop.ts` maps pending `skills.proposals.list` entries
(scope `operator.read`) to `ApprovalSourceRequest`s with `kind:
"skill-workshop:create"` or `"skill-workshop:update"`, `sourceRevision` =
the proposal's own `revisionHash`, and a bounded (≤16 KB) `detail`:
`{skillName, kind, scan, description, diffSummary}` (the bridge folds
`sourceRevision` into this `detail` before hashing/publishing — see the
digest definition above). There is no SDK-exposed "a new proposal
appeared" push event — `skills.proposals.events.list` (also real, scope
`operator.read`) is scoped to one already-known proposal's own revision
history, not a discovery feed — so `subscribe()` is an honest interval
poll of `skills.proposals.list` instead. `resolve()` calls `skills.
proposals.apply`/`reject` (scope `operator.admin`) with the tracked
`expectedRevisionHash`; the Gateway itself fails closed on a stale hash
(`SkillProposalRevisionChangedError`), which this source translates into
an `ApprovalContentDriftError` so the bridge's generic mismatch/
"restage" handling applies uniformly.

**Per-agent scoping and publish retry (#33).** `skills.proposals.list`,
`apply` and `reject` all act on ONE agent's workshop: when no `agentId` is
passed the Gateway resolves the sole/default agent, and with several
agents configured and no single default it fails every call with "Pass
agentId to select a configured agent" (verified against
`openclaw@2026.9.3`). The source therefore enumerates agents with
`agents.list` (scope `operator.read`), lists each agent's workshop, remembers
which agent owns each proposal id, and passes that `agentId` on `apply`/
`reject` and on the decision-time `getCurrent` re-check. One agent failing
to list is logged loudly and never hides the others; if `agents.list`
itself is unavailable, map mode fails closed rather than falling back to a
single unscoped/default-agent list (legacy standalone adapters retain their
older unscoped behavior). Duplicate ids across workspaces are withheld rather
than selecting the first agent. Every attributable pending proposal is published at startup
(`list()` backfill, then again on each kernel reconnect); new ones within
one poll interval (15 s). When a publish to the kernel fails the bridge logs
an error and calls the source's optional `onPublishFailed(proposalId)`, so
the next poll re-emits the proposal and the publish is retried instead of
waiting for a restart. The kernel de-duplicates by `proposalId`, so a retry
after an ambiguous failure never creates a second card.

**Connection scopes (#35).** The plugin SDK's only loopback-operator-
connection factory (`createOperatorApprovalsGatewayClient`) hardcodes
`scopes: ["operator.approvals"]`, which is insufficient for the
`operator.read`/`operator.admin` this source's RPCs actually need — on a
Gateway that enforces per-connection scopes strictly (token-mode auth),
every poll failed closed with `FORBIDDEN: missing scope: operator.read`.
Set `approvals.skillWorkshop.operatorScopes: ["operator.read",
"operator.admin"]` to fix this: the source then opens its connection via
`createOperatorGatewayClient` (`src/gateway-operator-client.ts`) instead of
the SDK factory. That module's doc explains exactly how it builds the
connection (loopback-only `resolveGatewayAuth` + `resolveGatewayPort`
bootstrap) and how it disclosably differs from the SDK's own factory (no
operator-approval-runtime-token shortcut, since that helper is not exported
from the public plugin SDK). Only known operator scopes
(`operator.read`/`operator.admin`/`operator.approvals`/`operator.write`)
are accepted — an unrecognized entry fails plugin startup with a clear
error. Defaults to `["operator.read", "operator.admin"]` when omitted or
`[]` (#53; set `["operator.approvals"]` to opt out): interim behaviour,
pending an upstream scope-parameterized loopback
factory (tracked as `openclaw/openclaw#TBD`) that will let
`gateway-operator-client.ts` be deleted entirely. A missing-scope error is
now logged exactly once per source instance (`createSkillWorkshopSource`'s
`warnMissingScopeOnce`), and `subscribe()`'s poll backs off afterward
(`MISSING_SCOPE_BACKOFF_MULTIPLIER`×) instead of repeating the same doomed
request every interval — still never crashing the bridge.

**Authority note.** `operator.admin` on this connection lets the plugin
apply/reject Skill Workshop proposals directly — this matches the source's
existing job (it is the thing `resolve()` already calls
`skills.proposals.apply`/`reject` through), not a widening of what this
source does; only the connection's DECLARED scope set changes, from a value
that made every one of its RPCs fail anyway to the value those RPCs already
required server-side. The scope is confined to this one loopback
connection. Since #53 it is the default for this source when
`approvals.skillWorkshop.operatorScopes` is omitted or empty (startup logs
the defaulted scopes); an explicit `["operator.approvals"]` opts out.

### gateway-exec source (#38)

`sources/gateway-exec.ts` maps pending `exec.approval.list` entries /
`exec.approval.requested` events (the plugin's OWN loopback Gateway
connection, scope `operator.approvals` only) to `ApprovalSourceRequest`s
with the namespaced kernel `kind: "gateway-exec:command"` (the same
`"<source>:<subkind>"` convention every other source uses; an earlier draft
published the bare literal `"exec.command"`, but `ima-jin/imajin-ai` PR
#2223 landed the kernel's real kind validator — which rejects a dot as an
invalid segment character — so this source now follows the standard
convention like every other one) and `detail: {command, host, cwd, agentId,
sessionKey, requestedBy, approvalId, expiresAt}`. `command` is NEVER
truncated — the Gateway itself already rejects an oversized command at
request time rather than truncating it, so this source never needs to
shrink it (unlike Skill Workshop's bounded `description`/`diffSummary`).
Since an exec approval record is immutable while pending (no RPC mutates
`command`/`cwd`/etc in place), `sourceRevision` is an identity pin
(`` `${id}:${expiresAtMs}` ``) rather than a content-revision pin, and
`onDriftPolicy` is `"leave"` (a mismatch here can only be a bug, never a
legitimate revision). `resolve()` maps `approve -> allow-once`,
`reject -> deny`, and is exhaustive over the bridge's decision vocabulary so
it can never reach `exec.approval.resolve` with `"allow-always"`. Outcome
reporting (`{proposalId, exitCode, durationMs, outputHash}`, posted after
the Gateway reports an approved exec finished, to the kernel's `POST
/notify/api/internal/operator-approvals/outcome`, `ima-jin/imajin-ai` PR
#2223) is a `gateway-exec`-specific side channel wired alongside the source
(`wireGatewayExecOutcomeReporting`), not part of the generic
`ApprovalSource` contract — see `gateway-exec.ts`'s module doc for the full
"which hook" rationale and the outcome-endpoint contract.

## Live lifecycle — entitlement preflight + catch-up (#53, #103)

The reconnect leg below also runs every five minutes. Before a new publish,
an entitlement check older than five minutes is refreshed. Renewal detection
immediately reconciles sources and catches up decisions without reconnecting.
Degraded cards carry signed `detail.bridge`; decision-time recomputation
preserves that publish-time marker while re-reading source-owned detail.

Both system-agent and gateway-exec publish the native record expiry as
`detail.expiresAt`. Persisted proposal metadata and warning dedupe live beside
the cursor in `approvals-bridge-state.json`, scoped to node, agent and operator.
Successful source lists retire locally tracked orphans; failed lists preserve
them. Expired, untracked and source-gone decisions never resolve.

Live auth/notify/jin specs expose neither grantee-readable lease expiry nor a
signer-scoped card expiry route. The current generic panel also ignores
`detail.bridge`. These explicit fallback gaps are children of imajin-ai#2084:
[#3018](https://github.com/ima-jin/imajin-ai/issues/3018) (ahead-of-expiry warnings),
[#3019](https://github.com/ima-jin/imajin-ai/issues/3019) (remote orphan outcome),
[#3020](https://github.com/ima-jin/imajin-ai/issues/3020) (visible marker).
The plugin logs these limitations and uses one in-process Telegram warning per
proposal; it does not guess a TTL or impersonate an operator withdrawal.

```
 WS connected (auth ok)      gateway-approvals-bridge.ts                Kernel
        |                              |                                  |
        |--onConnected---------------->|                                  |
        |                              |--GET /auth/api/events/           |
        |                              |  subscriptions/catchup?cursor=0  |
        |                              |  &limit=1  (as the agent itself)-->|
        |                              |<-- entitledEventTypes -----------|
        |                              |                                  |
        |            operator.approval.decided NOT in entitledEventTypes?  |
        |              -> ONE ERROR (agent DID, capability, exact grant),   |
        |                 bridge DEGRADED: every publish also logs + sends   |
        |                 "⚠ bridge cannot apply: agent lacks               |
        |                 operator:approvals" via wsNotifications.directSend |
        |                              |                                  |
        |            entitled -> reconcile() pending items, then:          |
        |                              |--GET .../catchup?cursor=<persisted>|
        |                              |<-- events (oldest first) ---------|
        |                              |   for each operator.approval.     |
        |                              |   decided: handleKernelDecision   |
        |                              |   (same path as the live frame)   |
        |                              |   -> cursor advances only across  |
        |                              |   terminal outcomes; persisted to |
        |                              |   <stateDir>/approvals-decided-   |
        |                              |   cursor.json                     |
```

## Request leg — proposal staged → kernel notification (system-agent, concrete example)

```
OpenClaw system-agent    OpenClaw Gateway         gateway-approvals-bridge.ts        Kernel (/jin)
       |                        |                          |                              |
       |--stage proposal------->|                          |                              |
       |  (restart / config     |--openclaw.approval.------>|                              |
       |   mutation)            |  requested (event, over   |                              |
       |                        |  the plugin's OWN loop-   |                              |
       |                        |  back operator.approvals  |                              |
       |                        |  connection)               |                              |
       |                        |                          |--build {proposalId, source,   |
       |                        |                          |  kind, summary, keysTouched:  |
       |                        |                          |  [], detail: {sourceRevision: |
       |                        |                          |  proposalHash}}; sign +       |
       |                        |                          |  sha256-hash the canonical    |
       |                        |                          |  JSON with agent DID keypair  |
       |                        |                          |  (#2084 digest, see above)    |
       |                        |                          |                              |
       |                        |                          |--POST /notify/api/send------->|
       |                        |                          |  scope: operator.approval.    |
       |                        |                          |  requested, to: operatorDid,  |
       |                        |                          |  x-webhook-secret             |
       |                        |                          |                              |
       |                        |                          |          (dedup by proposalId;|
       |                        |                          |           startup: reconcile  |
       |                        |                          |           via openclaw.approval|
       |                        |                          |           .list catches any   |
       |                        |                          |           proposal missed     |
       |                        |                          |           while the plugin was|
       |                        |                          |           down)               |
       |                        |                          |                              |--persist +
       |                        |                          |                              |  render /jin
       |                        |                          |                              |  confirm card
```

## Decision leg — operator decides → Gateway applies (system-agent, concrete example)

```
Kernel (/jin)                gateway-approvals-bridge.ts        OpenClaw Gateway       OpenClaw system-agent
       |                              |                                |                       |
  operator taps                       |                                |                       |
  Approve/Deny                        |                                |                       |
       |                              |                                |                       |
       |--kernel signs & publishes--->|                                |                       |
       |  operator.approval.decided   |  (delivered over the plugin's  |                       |
       |  {proposalId, decision,      |   EXISTING, already-           |                       |
       |   decidedBy, decidedAt,      |   authenticated kernel WS —    |                       |
       |   contentHash}               |   #1884 grant-bound event      |                       |
       |  via bus_event fan-out       |   subscription, capability     |                       |
       |  (#1884)                     |   operator:approvals)          |                       |
       |                              |                                |                       |
       |                              |--verify issuer == subject ==   |                       |
       |                              |  decidedBy == configured       |                       |
       |                              |  operatorDid                   |                       |
       |                              |  (else: reject, log, STOP —    |                       |
       |                              |   Gateway is never contacted)  |                       |
       |                              |                                |                       |
       |                              |--proposalId tracked by this    |                       |
       |                              |  bridge? no -> no-op, log,     |                       |
       |                              |  STOP (idempotent: unknown/    |                       |
       |                              |  already-resolved)             |                       |
       |                              |                                |                       |
       |                              |--check 1 (#2084): decided      |                       |
       |                              |  event's contentHash == the    |                       |
       |                              |  one this bridge staged?       |                       |
       |                              |  no -> drift (see below),      |                       |
       |                              |  STOP -----------------+       |                       |
       |                              |                         |     |                       |
       |                              |--check 1.5 (#44): verify       |                       |
       |                              |  operatorSignature directly    |                       |
       |                              |  against the operator DID's    |                       |
       |                              |  public key (GET /registry/    |                       |
       |                              |  api/identity/:did) -- NEVER   |                       |
       |                              |  the kernel witness sig above; |                       |
       |                              |  applies to `withdrawn` too.   |                       |
       |                              |  no -> reject, log, STOP ------+                       |
       |                              |                         |     |                       |
       |                              |--if decision == withdrawn:     |                       |
       |                              |  map to terminal reject, then |                       |
       |                              |  continue pending/hash checks |                       |
       |                              |  (no cancel analog: log no-op) |                       |
       |                              |                                |                       |
       |                              |--approval.get(proposalId)----->|                       |
       |                              |<--current snapshot-------------|                       |
       |                              |  {status, presentation.        |                       |
       |                              |   proposalHash}                |                       |
       |                              |                                |                       |
       |                              |--status != pending? no-op,     |                       |
       |                              |  log, evict, STOP (idempotent: |                       |
       |                              |  already applied/expired)      |                       |
       |                              |                                |                       |
       |                              |--check 2 (#2084): recompute    |                       |
       |                              |  "sha256:" + sha256hex(canon-  |                       |
       |                              |  icalize({proposalId, source,  |                       |
       |                              |  kind, summary, keysTouched,   |                       |
       |                              |  detail: {sourceRevision:      |                       |
       |                              |  currentHash}})) != the        |                       |
       |                              |  contentHash this bridge       |                       |
       |                              |  signed at request time? ------+------------------+    |
       |                              |                                |                  |    |
       |<--POST /notify/api/send------|                                |                  |    |
       |  scope: operator.approval.   |                                |                  |    |
       |  mismatch (best effort;      |                                |                  |    |
       |  no dedicated kernel         |                                |                  |    |
       |  handling in v1)             |                                |                  |    |
       |                              |  STOP — never call             |<-----------------+    |
       |                              |  approval.resolve (either      |                       |
       |                              |  check-1 or check-2 drift)     |                       |
       |                              |                                |                       |
       |                              |--both checks pass: map         |                       |
       |                              |  decision--> approve ->        |                       |
       |                              |  allow-once, deny -> deny;     |                       |
       |                              |  call approval.resolve         |                       |
       |                              |  {id, kind: "system-agent",    |                        |
       |                              |   decision}                    |                        |
       |                              |                                |--apply / discard------>|
       |                              |<--{applied, approval}----------|  proposal              |
       |                              |  (a resolve error/conflict is  |                        |
       |                              |   logged, never crashes the    |                        |
       |                              |   bridge)                      |                        |
```

For `skill-workshop`, check 2's recomputed `detail` also carries whatever
structured fields that source adds (`skillName`/`scan`/`description`/
`diffSummary`) alongside `sourceRevision` — so a proposal whose `detail`
changed after the operator decided is caught even when the underlying
`revisionHash` happened not to change.

## Trust chain summary

The operator signs `canonicalize({contentHash, decidedAt, decision, mode?,
replyMessage?})`: `contentHash` is the **bare lowercase 64-character hex
digest**, while the kernel bus event echoes the original `sha256:<hex>`
wire value. The bridge first checks that exact wire echo, then removes
exactly one `sha256:` prefix from its own staged hash for signature
verification. Optional `mode` and `replyMessage` are signed when present,
including an empty reply; they must never be dropped or rewritten during
verification. A supplied invalid signature is rejected regardless of the
`requireOperatorCountersignature` setting; that setting only controls
whether an absent signature is permitted.

`plugin-signed request` → `kernel recomputes + verifies contentHash` →
`operator decides + countersigns on /jin` → `kernel witnesses` → `plugin
verifies operator signature + hash (twice)` → `Gateway approval store`.

The kernel (`ima-jin/imajin-ai#2154`) recomputes `contentHash` over the
exact six-key canonical payload it received and rejects the request
(400) on mismatch — so the /jin card the operator sees is provably bound
to what this bridge published. It does NOT verify the plugin's Ed25519
*signature* on the REQUEST leg (`ima-jin/imajin-ai#2059`'s target-shape
ruling defers that to a follow-up); this bridge's own verification on the
decision leg — kernel-witnessed transport, exact operator DID match, the
decided event's own `contentHash` echoed back matching what was staged, a
fresh digest recomputed from the source's current state still matching,
AND (#44, `ima-jin/imajin-ai#2082`) a valid `operatorSignature` verified
directly against the operator DID's own registered public key — is what
establishes trust on the decision leg. That last check is the load-bearing
one: kernel-witnessed transport alone only proves the kernel *recorded* a
decision, never that the operator *made* it, so a compromised kernel alone
can no longer forge an approval once `operatorSignature` is required (see
README "Operator countersignature"). The bridge never bypasses a source's
own backing store: it only ever relays a verified decision to it
(`approval.resolve` for system-agent, `skills.proposals.apply`/`reject`
for Skill Workshop).
