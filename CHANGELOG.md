# Changelog

## Unreleased
- **Peer DM delivery recovery (#282).** Detach inbound work from retired gateway
  admission roots and reacquire the reply runtime after preparation/reload.
  Drain refusals retry after 1/2/4 seconds without recharging peer budgets;
  successful delivery is deduped before ack. Terminal failures stay unacked and
  publish a signed blocked loop for operators, without prompt/error contents.
- **Peer-session kernel history (#233).** Each admitted peer wake rebuilds bounded,
  provenance-labeled untrusted context from only its conversation, as the agent.
  Fresh/idle-reset sessions retain continuity without transcript reads; failed
  hydration adds a short unavailable note without blocking the verified wake.
- **Owner admission recovery (#237).** Gateway-token and paired TUI operators
  are admitted on webchat as the configured acting owner without the browser-only
  Control UI marker or a kernel membership call. Channel senders remain fail-closed;
  refusals name the existing private approval page. Personal-owner Telegram linking
  is blocked on ima-jin/imajin-ai#3676; use authenticated TUI/Control UI for recovery.
- Loop-event publish 401/403 warnings log status and principal once per process per pair, independently of the transient-failure throttle; no credentials or event/response bodies are logged (#132).
- **Control UI operator admission (#219).** Tailscale and trusted-proxy sessions bind to the gateway-validated device or verified policy identity without a device token; synthetic/runtime/tool callers and stale authority remain refused.
- **Stable identity refresh (#202).** Revalidating unchanged sealed keys keeps
  the existing identity generation, bound tools, catalog, session and socket
  instead of replacing them every minute. Changed configuration/keys, failed
  resolution and actual service disposal still retire the old generation.
- **Breaking: singleton authority retired (#155).** Plugin boot requires an
  `agents` map and reports the exact manual migration path otherwise. Tools,
  wakes and gateway publishers use resolved sealed map identities only;
  top-level identity/config keys remain inert and operator config is never
  rewritten. File-key support in `ImajinClient`, the legacy runtime/provider/
  router and legacy status identity are removed. Turn usage is signed only
  through the gateway agent's client, with its configured acting principal;
  internal bearer/config/environment fallback is removed. Approval notifications
  mint that same agent's own app-service token with operator-approved
  `notify:send`; shared-webhook notification/outcome authority is retired.
  The standalone vault-exec consumer bootstrap remains unchanged and narrow.
  Missing identities/auth fail closed; tenant publishing stays off under #154
  and status diagnostics retain their value-free projection.
- **Catalog pricing and legacy provider retirement (imajin-ai#3329).**
  `GET /infer/v1/models/usable` projects `data[].imajin.pricing.inputPer1M` /
  `outputPer1M` to runtime `cost.input` / `cost.output`, unchanged USD per
  1,000,000 tokens; connector metadata still selects routing. Only finite,
  non-negative numeric rates are accepted, independently per field. Missing or
  malformed rates remain zero (unpriced); cache read/write rates also stay zero
  because the kernel supplies none. No plugin price table or fabricated rates.
  `imajin` is now the only registered/manifest provider: `imajin-openai` /
  `imajin-xai` and their allow-list retirement-card lane are removed. Jin owns
  post-merge cleanup of leftover legacy allow-list refs and gateway provider
  blocks after replacements are allowed and lanes are repointed; the plugin
  does not automatically remove that configuration.
- Vault fetch preserves `grant_revoked` from bounded HTTP 403 bodies; all other error mappings stay unchanged (imajin-ai#3429).
- **Agent identity recovery (#178).** Failed sealed-key resolutions retry with
  exponential backoff capped at 30 seconds and a 20-second attempt deadline.
  Runtime snapshot observation and a 60-second same-snapshot refresh backstop
  re-read identities after secrets reload without restarting the gateway.
  Unavailable agents fail closed with agent-specific safe diagnostics; old
  sockets/resources retire, recovered agents regain their own resources, and
  admitted HTTP/inference requests retain their original identity.
- **Approval-only session reset (#115).** Each signed reset stages a request-bound /jin operator card. Only the acting operator's countersignature opens a one-shot admin connection; denied, expired, unavailable or mismatched grants retain a signed refusal. Shared session scopes never widen.
- **Corpus proxy tool (#130).** `imajin_corpus` searches, lists sources and
  reports freshness through the kernel with explicit corpus targets and
  verbatim scope denials; source add/remove remain kernel write-gated.
  Decision-kind search forwards the v0.8.42 kernel projection and provenance.
- **Agent-signed Anthropic doorway (imajin-ai#3198).** Kernel connector metadata
  selects OpenAI-compatible or Anthropic-messages passthrough routes in the
  `imajin/*` catalog. Discovery uses each agent's own app JWT and configured
  acting identity, with isolated caches and bounded kernel error diagnostics.
  Unconfigured tenant defaults follow their own kernel pick; main is unchanged.
  Missing identities and refused routes fail closed. `imajin/*` is the only
  family route. The legacy `imajin-openai` / `imajin-xai` providers and their
  catalog-card retirement lane are now removed (imajin-ai#3329); leftover
  allow-list refs and gateway provider blocks require Jin's post-merge operator
  cleanup, not an approval card.
- **Inference subject correction (PR #151).** App-token minting always uses
  the calling agent DID for both `azp` and `sub`; configured `actAs` stays
  solely in `x-acting-as`. Verifier/controller-shaped regressions for
  main→Ryan and artifact→@artifact refuse target-subject tokens without
  changing kernel authentication.
- **Calling-agent inference authentication (#150).** Originally `imajin`,
  `imajin-openai` and `imajin-xai` used each caller's sealed identity; only
  `imajin` remains registered after imajin-ai#3329. Each caller mints its own
  `app+jwt` and sends its configured `x-acting-as`. Inherited static credentials are
  removed. Missing agent identity/context fails closed; a credential 401
  refreshes once as the same agent, while 403 is not retried. Credentials
  are cached per identity/selector/audience and retired on service stop.
  Dynamic `imajin/<id>` models need not appear in the gateway's catalog.
  Automatic direct-provider break-glass routing is disabled, including during
  transport outages; the old config reference is compatibility metadata only.
- Calling-agent identity and source diagnostics in `imajin_status` (#147).

### Fixed
- **Wake grading and disclosure (#134).** Native ancestry tolerates missing
  OUTCOMEs and epic-less/closed terminals, retaining body/comment rulings and
  specific lookup/cycle/depth/timeout blockers. Literal Markdown approvals pass
  the resolved-block gate; reads bypass it, malformed commands name the parse
  failure, and all wake merge/enqueue paths are refused. Final outcome reports
  own disclosure; early status receipts cannot hide a child's blocked verdict.

### Added
- **Map-mode gateway principal (#139).** Explicit `gatewayAgent` selects a
  resolved sealed map identity for approvals and session commands. Tenant
  sockets have no gateway authority; missing selection fails closed without
  legacy fallback. Gateway rollout remains held on epic #138.
- **Kernel-picked default model (#106).** The catalog approval card can switch
  inherited defaults to `imajin/default`, retaining the old direct ref as
  transport-only break-glass and clearing ordinary fallback ladders. Discovery
  refreshes move the floating selector; explicit `imajin/<id>` sessions stay
  pinned. `imajin_status.defaultRouting` reports the pick, fallback count,
  last reason and timestamp. No provider credentials are added.

### Fixed
- **Decision-child grading safeguards (#101).** Resolve the epic yardstick in the plugin and fail closed on missing context or standing current-head change requests.
- **Session inventory replay after restart (#109 / PR #110 send-back).**
  Persist per-native-session history points and archive flags in the existing
  private plugin state directory; resume after the saved output block, and
  silently restore already-published archived rows. Unchanged sessions no
  longer replay backfill at each boot. Reset stays registered with a signed
  `missing_scope` refusal on production scopes; its approved-authority path
  waits on plugin#115 (child of #109). Admin-enabled fake happy paths removed.
- **`wsNotifications.injectScopes` now covers failed/timed-out Warp runs (#70).**
  The manifest default and README examples listed only `warp.run.completed`, so
  the terminal `warp.run.failed` / `warp.run.timeout` events never reached the
  agent session. Config-only; injector logic unchanged.

### Added
- **Live catalog allow-list reconciliation (#105).** One /jin operator card
  lists exact additions and removals; signed approval applies only that delta.
  Originally, legacy imajin-openai/* / imajin-xai/* exact refs retired only after
  their live replacements were allowed; that lane is now removed
  (imajin-ai#3329), leaving legacy config cleanup to the operator.
  Pending/rejected cards survive restarts; unchanged
  refreshes do not duplicate cards. Failed discovery never removes policy.
  imajin_status now partitions discovered refs by live policy coverage.
  The opt-in catalog source uses its own operator.admin config connection and
  requires an operator countersignature; lane defaults/provider blocks stay put.
- **Top-level session inventory and lifecycle/history commands (#109).** Boot,
  Gateway/kernel reconnect and `sessions.changed` publish signed session loops
  with labels/activity, child lineage, and bounded redacted #2406 history.
  Signed `session.archive`/`label` patch existing Gateway rows; archive retains
  record/transcript and finishes the loop. `session.reset` fails explicitly with
  `missing_scope` because it requires admin, never requested by this plugin.
  `session.history` reuses the signed WS command path on open. Kernel enum and
  controls: ima-jin/imajin-ai#3036 (native child of #2288).
- **Signed reach events for Jin (#68).** Verify kernel delivery signatures and
  principal reply signatures on the existing WebSocket path; enqueue bounded,
  escaped UNTRUSTED context with UNVERIFIED onBehalfOf claims. Optional
  `wsNotifications.reach.telegramEscalation` is off by default and reuses the
  existing Telegram destination. Principal reply socket delivery and delegated
  recovery remain tracked in ima-jin/imajin-ai#2859.
- **`imajin_usage` read-only tool + compact `imajin_warp list_runs` (#72).**
  `summary` reads the kernel usage service's `GET /usage/api/summary?window=`
  for a UTC range (`month` or `from`/`to`; default the current month): range
  totals plus — by default, max 31 days — one entry per day with usage, built
  from one single-day window call per day (the kernel has no per-day field).
  `incurred` (our meter, per provider) and `billed` (counterparty statement, per
  vendor and source) are kept separate and labeled, never summed; `drift` is
  passed through. `rollup` reads the public signed `usage.rollup` attestation
  (`GET /usage/api/rollup/{did}/latest`). Same auth as the other tools (agent
  DID session, `onBehalfOf` defaulting to `actAs`; no `did` is sent to
  `/summary`, so the kernel's own principal/actingFor rule applies and its
  401/403 surface as errors). `list_runs` gains `compact: true`, which drops
  each run's `statusMessage` and each artifact's `data` **plugin-side** (the
  kernel call is unchanged) and lifts the 20-run display cap to the kernel's
  500-run page ceiling.
- **Session command executor (#51).** Signed, DID-addressed `session.send` /
  `session.approve` / `session.deny` / `session.abort` / `session.spawn` commands
  arrive over the existing outbound kernel WS, are verified (pinned kernel
  signature, addressed to this agent DID, principal in `serviceOf`, principal
  countersignature, time window, replay), executed against the local gateway
  (`chat.send`, `exec`/`plugin.approval.resolve`, `chat.abort`,
  `sessions.create`), and attested back as signed `loop.session.<verb>.completed|failed`
  frames. Rejection is also an attestation — never silent. Opt-in via
  `sessionCommands.enabled` + `sessionCommands.kernelPublicKeyHex`. Adds
  `ImajinClient.getServiceOf`. Wire contract and kernel-side assumptions in
  `docs/session-commands.md`.
- **Approvals bridge marks the owning loop blocked (#64).** When a `gateway-exec`
  or `system-agent` approval card is published, the session that owns it is
  marked `loop.blocked` (`tracker.block`) until the approval is applied,
  settled at the source, or expires (`tracker.unblock` → `loop.progress`).
  Observe-only: a failing block/unblock never affects the approval flow, the
  reason names the card kind (never the command), and card `contentHash` and
  wire contract are unchanged.
- **`imajin_vault` `ack` action (#42).** After `fetch`, the agent signs what it
  did with the grant: `ack { grantId, outcome: 'used'|'failed'|'discarded',
  evidence?: { kind, ref }, note? }` -> `POST
  /api/vault/delegation/grants/{grantId}/ack` (kernel `imajin-ai#2235`). Same
  value-free error mapping as `fetch` plus `grant_not_fetched` / `ack_conflict`
  (409); inputs validated against the kernel limits; a note/evidence holding a
  live handle's value is refused. `withSecretEnv` gained an optional `ack` hook
  so the exec bridge can ack `used`/`failed` automatically once wired.
- **Loop lifecycle events to the kernel loops rail (#46).** Signed
  `loop.started|progress|blocked|finished` events (`POST /api/loops`,
  `imajin-ai#2295`) for visible primary sessions (`openclaw.session`), subagents
  (`openclaw.subagent`), cron runs (`openclaw.automation`) and keepers
  (`openclaw.keeper`), with `parentLoopId` lineage and a `cron_reconciled`
  backstop for runs orphaned by a gateway restart. Lifecycle metadata only (no
  transcript content), observe hooks only, failures logged and dropped. On by
  default when `nodeUrl` + `did` + `keypairPath` are set; `loops.enabled: false`
  opts out; `loops.keeperJobs` classifies keepers. Typed in-session events and
  `refs.sessionId` need a kernel change: `imajin-ai#2552`. See README "Loop
  lifecycle events".

### Fixed
- **Stale "blocked on you" loops after an approval settled outside /jin (#66).**
  An approval without `expiresAtMs` that was decided in the gateway UI / CLI left
  its loop `blocked` until the session ended (sources have no "resolved
  elsewhere" signal). The approvals bridge now sweeps every
  `approvals.loopBlockSweepIntervalMs` (new; default 60000, floor 5000, `0` =
  off) with `getCurrent` over the approvals it holds a block for and unblocks any
  no longer pending. Sweep failures are logged and dropped; the interval runs
  only while a block is held and is cleared on dispose.
- **Unblock→block flicker on drift restage (#66).** A restaged proposal
  (`onDriftPolicy: "restage"`) briefly released and re-took its loop block. The
  hold is now kept across the re-publish of the same `proposalId`, so the Runs
  lane sees one continuous block; it is still released if the item is gone or
  its re-publish fails. Observe-only, as in #64.
- **Skill Workshop proposals never reached /jin (#33).** `skills.proposals.list`
  is scoped to a single agent's workshop and, with several agents configured
  and no single default, fails every call ("Pass agentId to select a configured
  agent") — so the source never saw a proposal. It now lists every agent from
  `agents.list`, remembers each proposal's owning agent for `apply`/`reject`,
  and a failed publish to the kernel is logged and retried on the next poll
  (`ApprovalSource.onPublishFailed`). Needs a gateway restart to load the new
  plugin code; no config change.
- **Ask-gated `exec` card was rejected by the kernel, and the failure was
  silent (#52).** The `gateway-exec` card sent `detail.cwd` / `agentId` /
  `sessionKey` as `null` when the Gateway omitted them (OpenClaw sends
  `cwd: null` when no workdir is given), but the kernel's
  `validateExecCommandDetail` 400s unless `host`, `cwd`, `agentId` and
  `sessionKey` are non-empty strings — so no card ever appeared, the plugin
  only logged the 400, and the exec waited until its timeout and was SIGTERMed.
  Missing fields are now sent as the visible marker `unspecified`. A
  `gateway-exec` card that still cannot be published (after retrying
  network/5xx/408/429 failures) now denies the Gateway approval so the exec
  gets a clean refusal, logs an ERROR with the proposal id and reason, and
  notifies the operator via `directSend` (never including the command).
  The operator notice distinguishes denied / already resolved elsewhere (not
  denied by the bridge) / deny failed, left pending, and never awaits the notify
  CLI inside the publish reservation. With fail-closed, a kernel outage now
  denies every ask-gated exec within ~2.5s instead of leaving it pending.
  **Operator step:** reload/restart the plugin (gateway restart) to pick it up.
- **Ask-gated `exec` never surfaced as a /jin card (#52).** The `gateway-exec`
  source is opt-in and was skipped without a word when `approvals.sources`
  omitted it, and the plugin said nothing when the Gateway's own config could
  not raise an approval (sandbox exec host, or an `ask: off` baseline that
  makes OpenClaw ignore a per-call `ask`). The bridge now logs ONE loud
  warning at start naming the exact missing config, a malformed
  `exec.approval.requested` payload is logged once instead of dropped, and
  pending exec approvals are re-listed after every loopback Gateway reconnect
  (broadcasts raised while the socket was down are never replayed). README
  documents the required Gateway config under "gateway-exec source".
- **Model discovery never ran; `imajin/*` catalog was empty (#55).** The
  provider's catalog cache was purely lazy and pointed at the passthrough
  proxy's `/openai/v1/models` (404 — `imajin-ai#2453`) with no auth, so
  `imajin_status` reported `lastDiscovery.outcome: "never"`, `modelCount: 0`
  forever and models such as `grok-4` / `gpt-6-astra` only existed as
  hand-configured static `imajin-xai` / `imajin-openai` provider blocks.

### Changed
- Discovery now runs at plugin start and every `modelDiscovery.refreshIntervalMs`
  (default 5 min; `0` = start-up only), and immediately on the kernel's
  `connector.credential.sealed` / `.unsealed` / `connector.models.changed`
  notifications. It calls the kernel's `GET /infer/v1/models/usable`
  (`imajin-ai#2201`) through the plugin's existing agent-DID session — no static
  bearer — and registers each model as `imajin/<id>` with the existing
  passthrough `baseUrl`.
- Failures (kernel unreachable, route error, auth rejection, malformed body)
  are logged once, recorded in `lastDiscovery`, and keep the last good catalog;
  they never crash plugin start. (Previously an outage emptied the catalog.)
- `imajin_status` reports the catalog as `imajin/<id>` refs, `lastDiscovery`
  `{fetchedAt, outcome, modelCount, error?, httpStatus?, lastGoodAt}` with
  outcomes `ok | empty | unreachable | route-error | auth-error | malformed |
  unconfigured`, and the discovery URL/interval. The success outcome is now
  `ok` (was `live`).

### Added
- **Kernel MCP tools via the local passthrough `/mcp` (#50).** `imajin_status`
  gains an `mcp` block: reachability (`initialize` + `tools/list`, sent with no
  credential), tool count, whether an `mcp.servers` entry points at the
  passthrough (read-only check; flags `headers`), and send/write allowlist
  guidance (`allowlist.suggestedToolFilter`, `gatedToolsExposed`) for
  `google_*` tools. New optional config `mcpUrl` (default: proxy root + `/mcp`).
  README documents the one-line registration, the read-on / send-write-gated
  policy, and the two-agent-identity note. The plugin sends no credential to
  `/mcp` and never writes Gateway config. The registration one-liner carries
  `--exclude` globs (`GATED_TOOL_EXCLUDE_GLOBS`) so send/write tools are
  opt-in at registration time.
- **`wsNotifications.reportTo` (#47).** The isolated wake worker
  (`targetSession`, e.g. `agent:main:warp-events`) now discloses: after a wake
  turn ends, its final assistant output (or "no output" plus the Warp run
  state) is forwarded once per wake batch to each `reportTo` session, wrapped
  as an informational report from warp-events. Default empty = unchanged.
- Config: `modelDiscovery.refreshIntervalMs`, `modelDiscovery.modelsPath`.

### Operator notes
- #50: register the kernel MCP server once (no headers) and restart/reload the
  Gateway if hot reload is off: `openclaw mcp add imajin --url
  http://127.0.0.1:8787/mcp --transport streamable-http --exclude '<globs>'`
  (full glob list in the README; enabling a send tool means removing its glob
  or name from `exclude`); then tighten with a `toolFilter` from `imajin_status` → `mcp.allowlist.suggestedToolFilter`. The
  passthrough needs an `mcp` route configured (imajin-ai#2368). No plugin
  version bump is part of this change.
- The static `imajin-xai` / `imajin-openai` providers are now removed
  (imajin-ai#3329). Once replacements are allowed and lanes are repointed,
  Jin must remove leftover allow-list refs and provider blocks from Gateway
  config; see README "Retired static providers — operator cleanup".


