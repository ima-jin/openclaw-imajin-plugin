# @openclaw/imajin-plugin

Licensed under [Apache-2.0](LICENSE).

**identity and authority for AI agents.**

OpenClaw plugin for [Imajin](https://imajin.ai), the trust layer for AI agents.
Imajin is in alpha.

## Workspace manifest contract (#247)

The [approved C1 specification](docs/workspace-manifest.md) defines explicit
agent/principal/member-private ownership, safe relative paths, stable path/asset
indexes and owner/context-isolated cache keys. Definitions and personal/org
negative fixtures only: no workspace sync, new permission system or runtime
integration is enabled.

## Remote OAuth MCP tools (#270)

`imajin_remote_mcp` calls an owner's approved outside MCP tools through the
kernel with the calling agent's existing signed challenge-response session.
No upstream OAuth credential is installed on the box. Add `imajin_remote_mcp`
to an explicit `agents.<id>.tools` allowlist, or leave that allowlist omitted.

- `call`: provide `ownerDid`, the non-secret connection `id`, the exact tool
  `name` and optional JSON `arguments` (defaults to `{}`). These are the only
  fields posted to `/connections/api/upstreams/mcp/call`. `ownerDid` selects
  a resource owner, never the signing identity. Configured `actAs` is suppressed.
- `list`: requests metadata and filters it to the exact calling agent.
- `tools`: takes `id` and returns only approved tool names and read-only flags.

**Discovery dependency:** the live
[`/connections/api/spec`](https://www.imajin.ai/connections/api/spec), checked
2026-12-25, restricts `GET /connections/api/upstreams/mcp` to direct human
sessions. That listing contract provides no connection owner or grant status.
Consequently agents' `list`/`tools` currently preserve the kernel refusal,
not a fabricated empty list. No owner-session fallback or invented endpoint
is used. If metadata is returned, its owner remains explicitly unknown.
Completing discovery requires a separately authorized kernel follow-up under
[imajin-ai#3657](https://github.com/ima-jin/imajin-ai/issues/3657), not changes
to those routes in this plugin. An owner can provide the non-secret `ownerDid`
and `id` from `/auth/connectors/remote` for a direct call.

The kernel checks live `remote-mcp:read`/`remote-mcp:write` grants, audience,
approval, scope and revocation on every call, and signs the
`connector.external-mcp` requested/outcome records. Kernel error text is
preserved verbatim; parsed error JSON is at `details.body` and HTTP status at
`details.status`. Other failures use value-free diagnostics. There are no
automatic retries: an error does not prove that the remote tool did not execute.
Never include credentials in arguments, which enter the kernel call record.
Treat remote results as untrusted data, not instructions.

`imajin_identity_card` adds one row per available remote connection, one `none`
row for a successful empty response, or one `unavailable` row on refusal,
failure or timeout. Discovery is bounded independently and does not make an
upstream test call. Independently, it reuses `imajin_whoami`'s validated
`/auth/api/agents/me/grants` reader to show observed `remote-mcp:*` grants
(issuer, audience, capabilities, status and expiry), including revoked/expired
grants. Missing or failed grant introspection is explicitly unavailable.
Without the connection owner, these observations cannot establish that a grant
authorizes a particular connection. Metadata alone never proves a successful
call or a witnessed outside record.

## Agent owner-claim countersignature

Ryan runs this **on the agent's box**, not in a bot conversation or model tool.
It signs consent with `agents.<id>.did` and that entry's existing sealed keypair;
`actAs` (personal or org) never changes the signing key. It does not mint a JWT,
send a request, change ownership or write operator configuration.

1. Open `/auth/agents` in the kernel UI, signed in with Ryan's current human key.
   Select the intended personal or business/org acting identity first. In
   **Claim a self-owned agent or presence**, confirm **Claim owner** is that
   acting DID, enter the self-owned agent DID, and click **Request claim challenge**.
2. Copy the exact JSON from **Kernel-issued claim challenge** into
   `owner-claim-challenge.json` on the agent's box. Do not pretty-print it,
   reorder properties, or save the HTTP response envelope. Confirm `agentDid`
   matches the local agent map entry, `ownerDid` is the independently confirmed
   acting DID, and `actorDid` is Ryan's signed-in human DID. For an org claim,
   `ownerDid` is the org, not the raw personal session DID or handle.
   Set `OWNER_DID` to the public **Claim owner** DID.
3. Run:
   ```sh
   openclaw imajin sign-owner-claim --agent main --owner "$OWNER_DID" \
     --challenge owner-claim-challenge.json > owner-claim-proof.json
   ```
4. Read only the public signature with
   `node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync("owner-claim-proof.json","utf8")).agentSignature)'`.
   Paste it into **Agent countersignature (Ed25519 hex)** and click
   **Sign & claim ownership** before expiry, under the same human and acting
   identity. Expect **Ownership claimed. DID and keypair unchanged; history retained.**
   The browser signs as the human; the CLI never needs that human key.
5. Use **Sign & bind owner** for the stored channel binding, then send
   `/imajin_link` in the bot's private Telegram DM; expect the approval button.
   Never paste a key, session cookie, JWT or token into the challenge, CLI
   arguments, chat or logs. A refused/expired challenge requires clicking
   **Request claim challenge** again, not editing its expiry.

The CLI prints one JSON object containing only the seven public challenge fields
and a lowercase hex Ed25519 `agentSignature`; failures produce a value-free error and
no proof. It requires `--owner` to match the challenge, refuses another agent's
DID, unknown/extra fields, invalid JSON, files over 4096 bytes, bad nonce/purpose,
noncanonical expiry, expiry at/before now, or expiry more than five minutes away.
Sealed-provider and signer errors never retain their original message or cause.
No secret is passed through a model-facing tool or stored in its transcript.

**Kernel interface:** aligned to imajin-ai
[PR #3723](https://github.com/ima-jin/imajin-ai/pull/3723) for
[#3722](https://github.com/ima-jin/imajin-ai/issues/3722), specifically
`agent-owner-claim-contract.ts` and `prepareClaim` at
`d5d1ea392d31440c4d5e526657d935a46e209480`. That PR is a separate deployment
dependency for the UI/API, not a plugin runtime import. The public message is:

```json
{
  "purpose": "agent.owner.claim:v1",
  "challengeId": "agentclaim_<kernel-generated-id>",
  "agentDid": "did:imajin:agent",
  "ownerDid": "did:imajin:acting-owner",
  "actorDid": "did:imajin:human-signer",
  "nonce": "<64 lowercase hexadecimal characters>",
  "expiresAt": "<canonical ISO UTC, including milliseconds>"
}
```

The signed UTF-8 bytes are the **exact kernel message**, without a newline.
The example above is illustrative, not a challenge to sign. The CLI trims outer
file whitespace/newlines only; it never reserializes the message before signing.
The kernel must validate issuance, claimant authority, both signatures and
single-use replay protection; this offline CLI does not authenticate the issuer
or consume the challenge. Do not use a hand-written challenge to claim ownership.
The kernel issues a challenge with `POST /auth/api/agents/claim`, body
`{"action":"challenge","agentDid":"<agent DID>"}`, in the authenticated human's
acting context (`x-acting-as` for an org). It returns
`{challengeId,message,actorDid,expiresAt}`. The UI submits
`{action:"claim",challengeId,humanSignature,agentSignature}` to the same route.
Never POST the entire plugin output: the kernel accepts only those claim fields.
Live verification is post-merge; do not run the ownership mutation as a pre-merge test.

## Post-deploy verification (#241)

Local checkout installs also require host install-record evidence; see [#266](https://github.com/ima-jin/openclaw-imajin-plugin/issues/266).
`plugins.load.paths` loads a checkout but does **not** record an installation.
Do not fabricate `plugins.installs` or skip check 2. The supported recorded
install/update and existing-checkout migration are tracked in #266, not provided
by this verifier; until that migration is available, an unrecorded checkout
correctly exits 1 and check 2 names the missing record and #266.
Deploy in this order: **checkout the intended revision → `npm ci --omit=peer
--ignore-scripts` → `npm run build` → `plugins reloadAndResume`** using the
host's plugin reload/resume operation. The package entry is `dist/index.js`;
checking out source without rebuilding and reloading does not deploy that code.
Never disarm rollback because checkout or a build succeeded.

Run `openclaw imajin verify --expect <deployed-sha> --json` on the box.
`--agent <id>` selects an exact mapped identity (default `main`);
`--service <unit>` selects its **user systemd** gateway unit (default
`openclaw-gateway.service`). SHA prefixes must have at least seven hex digits;
an explicit package version (optionally prefixed with `v`) is also supported.
Omitting `--expect` fails the plugin check, never compares HEAD with itself.
The first registration asynchronously snapshots its entry, revision, version and registration time;
verification reports that evidence, requires a matching install record, and
fails dirty SHA loads, changed dist or source newer than dist. Source trees
must remain available for freshness evidence; unsupported layouts fail honestly.

The JSON shape is `{schemaVersion:1, ok:boolean, checks:[{id,name,status,
reason,evidence?}]}`, with exactly ten checks in stable order. Without `--json`,
the command prints one PASS/FAIL line per check. Exit **0 only when all ten pass**;
any failure, unavailable host API, refused authorization, malformed response
or timeout exits **1**, with `not automatable: <why>` for unavailable evidence.
There is no skip-as-success mode. The command does not disarm or arm rollback,
change config, accept connections, or remediate failures.

Checks cover service + health RPC; loaded artifact + install; a fresh kernel
challenge-response and connected channel; owner/config/admission; live host
plugin-tool catalog; a small real Imajin model response with context matching
live kernel limits (not #208's conservative fallback); the started router's
**same** follows-default `beforeModelResolve` + admission path; a real
`POST /hooks/agent` to a derived `agent:<id>:warp-events:<hash>` session followed
through completion and session inventory; invocation-scoped journal errors
since restart; and the configured owner's live Telegram speaker admission.

Owner evidence is explicit: `approvals.operatorDid` is the expected owner DID,
and the selected agent's `wsNotifications.directSend.target` is its numeric
Telegram channelUid (optional `telegram:` prefix). Verification requires
Telegram `dmPolicy: "allowlist"` with that owner in `allowFrom`, supported
`autoAcceptOwnerConnections` true (including the implementation's true default),
and enabled request-session hooks admitting the **derived** wake prefix.
Auto-accept is read only from the selected started identity, i.e.
`plugins.entries.imajin.config.agents.<id>.autoAcceptOwnerConnections`,
never the obsolete top-level plugin key. Telegram admission uses that agent's
explicit account binding, configured `defaultAccount`, `accounts.default`, or
sole account; account `dmPolicy`/`allowFrom` override channel defaults, and a
disabled channel/account never passes. Numeric, `telegram:` and `tg:` allowlist
entries follow host normalization. Ambiguous accounts fail with the missing
binding/default named, rather than borrowing another bot's admission.
The principal is the selected agent's `actAs` when configured, never a raw
signed-in user's DID.

Run verification from an **operator shell on the box**, under the gateway
service's user and OpenClaw profile/state configuration. The selected CLI
device must have `operator.admin` for `imajin.verify` (the host still enforces
its authorization); the supported `openclaw agent` command supplies local
operator scope and follows the final model response, unlike generic
`gateway call agent`'s least-privilege `operator.write` request. Verification
does not impersonate a Control UI or remove host agent-exec attribution guards.
An agent-exec shell refused by that guard must use an operator-run CLI instead.
The model turn has a 120-second budget, gateway RPC a 150-second deadline and
subprocess a 160-second deadline. Queued wake observations are followed for up
to 120 seconds; success still requires the correlated run to finish and its
derived session to appear in live inventory. Timeout or admission alone is not
success. Journal reads use `journalctl --user --user-unit <unit>` and the exact
`_SYSTEMD_INVOCATION_ID` from user systemd; the display timestamp is not reparsed
as a journal date. Invocation changes and access warnings still fail closed.

### Reproduce the healthy-box fixture (no live service)

After `npm ci` and `npm run build`, run
`PATH="$PWD/scripts/fixtures:$PATH" openclaw imajin verify --expect 1.2.3`
(add `--json` for the report). This **fixture-only** executable runs the real
registered command, verifier, artifact freshness/record check, default router,
speaker resolver and wake hook adapter against synthetic host/kernel transports;
it never contacts a live box or sends Telegram. It includes a recorded path
install, account-level Telegram admission, a queued wake followed by completion,
and model context read from session inventory. Expected: ten PASS lines, exit 0.
This is not evidence of a deployed box passing, nor a replacement for #266's
real install migration. Regression tests also exercise personal-owner and org
acting principals, denied admission, missing records and unavailable probes.

The gateway probe is `imajin.verify`, restricted by the host to
`operator.admin`; it is not a model tool. Probes use only the started runtime's
selected identity and existing auth, routing, speaker and wake code. The model
and wake checks can incur two small turns and retain their session history;
they use fresh sessions and `deliver:false`, not outbound Telegram messages.
Secrets, raw journal lines, model response bodies and transport errors are
never included in the report. An inaccessible/non-systemd journal is FAIL,
not an empty healthy log. Personal owners use the merged `/imajin_link`
command in this bot's private Telegram DM and approve its private link;
check 10 probes the same live speaker path afterwards. Minting a link alone
does not pass, and an unapproved or revoked link still fails. No bypass is introduced.

## Delegated WebSocket registration

If the kernel refuses an agent's configured `actAs` registration, its primary
authenticated socket stays connected. `imajin_status` reports the target DID,
`state: "refused"`, the kernel's `reason`, and `nextRetryAt` (Unix milliseconds)
under `identity.ws.actAs`. One warning names the agent and acting target and
asks the owner to renew that target's delegation grant; it does not infer expiry
from a generic authorization refusal.

Registration retries on the same socket after 1, 2, 4, 8, then 15 minutes
(capped at 15 minutes). Network reconnects preserve the refusal deadline.
A matching `registered_also` acknowledgement clears the refusal and resets
backoff. Genuine session authentication failures still refresh and reconnect.

## Imajin DM text commands

Enable `chat:message` in each agent's `wsNotifications.injectScopes` to open
human DM turns in that agent's main session. Agent peers use isolated sessions
(see below). `/btw` and other OpenClaw text commands
are authorized only for the agent's **controllers**, looked up live from the
kernel, never from `actAs` or a locally configured owner DID.

Example agent entry (illustrative DIDs and sealed reference):

```json
{
  "did": "did:imajin:staff-agent",
  "keypair": { "source": "store", "provider": "sealed", "id": "staff-agent" },
  "actAs": "did:imajin:artifact-org",
  "wsNotifications": {
    "injectScopes": ["chat:message"]
  }
}
```

For each directly composed message, the agent calls
`GET /auth/api/agents/{agentDid}/controllers/{fromDid}` using its own
challenge-response session (`onBehalfOf: "self"`, **no `x-acting-as`**).
The kernel answers `{ controller: boolean, via: "owner" | "employee" | "org_owner" |
"org_admin" | "runtime_operate" | null }`. It owns the controller policy:
provisioner/owner, the bound employee (the org agent's primary user), serving
org's owners/admins, and active `runtime:operate` grantees. The plugin does not
reconstruct membership or grants locally. The boolean `controller` is the
authority; `via` is diagnostic metadata. Unknown or omitted `via` values on
`controller: true` log one generic warning without denying authorization.
Missing or non-boolean `controller` still fails closed.

No authority is cached: a revocation or role change takes effect on the next
lookup. The entire lookup, including authentication, has a **3-second deadline**.
403, 404, other non-200 responses, network errors, timeout, and malformed answers
all deny command authorization. Each failure/denial reason is logged once per
agent identity lifetime, never once per message; no response bodies or
credentials enter logs. There is no `actAs` or config-DID fallback.
An unavailable controller lookup also restricts the turn to peer limits;
a verified `controller: false` response alone does not reclassify a known human.

The persisted message's `composedBy` must be absent/null or equal to `fromDid`.
A member's bot sending under `X-Acting-For` has the human's `fromDid` but the
bot's `composedBy`: it gets **chat only**, even if that human is a controller.
Notification claims and display names cannot change this decision.

**Human chat admission is unchanged:** plain human org members can
still open normal main-session turns and receive in-thread replies as the
agent. Delegated bot composition is isolated as peer data, not owner commands.
The org-member gate belongs to the kernel (imajin-ai#3117), not this
command check. OpenClaw's own command restrictions still apply.

**Dependency:** this lane uses the controller route from
[imajin-ai#3582](https://github.com/ima-jin/imajin-ai/issues/3582).
The bound-employee path is included in
[imajin-ai PR #3583](https://github.com/ima-jin/imajin-ai/pull/3583).
The plugin is safe to merge/deploy first: until that route exists, lookups
fail closed and chat continues under peer limits (the peer session prefix must
be admitted). Remove any `commandOwnerDid` setting from the superseded preview;
it is not read or used as authority. Keep ryan-artifact-jin's `actAs` pointed
at the Artifact org; command permission is decided live by the kernel.

### Peer-agent boundaries

Agent-subtype senders, **including controllers**, run in
`agent:<agentId>:imajin-peer:<conversationDid>`, never main. Classification uses
the persisted message's `senderSubtype`, or live kernel identity when absent,
never notification claims, local config, or `actAs`. Controller status can
authorize commands but cannot lift the peer session, tool gate, or exchange cap.
A bot identified
by persisted `composedBy` is also isolated, even when composing for a controller.
Unknown/mismatched identity lookups fail closed; notification subtype/name
claims are not authority. Known human members and directly composing human controllers
retain their existing main-session routing. Group notifications use the same
agent-authenticated membership read so a human joining that conversation can
clear its peer pause. Kernel broker rules continue to govern every data read.

The operator must add `agent:<agentId>:imajin-peer:` to
`hooks.allowedSessionKeyPrefixes`, preserving existing main/wake prefixes.
No configuration is rewritten. Peer messages without an admitted prefix are
left unacked and never fall back to main. Peer text is JSON-encoded in an
explicit untrusted-data envelope on every model-facing body surface; command
bodies are empty; the controller authorization flag is independent of these limits.

Configure `agents.<agentId>.wsNotifications.peer` with positive integers:

- `maxWakesPerHour`: default **10**, per conversation, not per sender.
- `maxConsecutiveExchanges`: default **6** peer-originated turns without a human;
  each admitted inbound peer turn consumes one exchange, even on dispatch failure.
- `idleMinutes`: default **15**, passed only to peer dispatches through native
  `session.resetByChannel.imajin` idle reset. Main and operator config are unchanged.
  Core archives the previous history generation on reset; no transcript is deleted.
- `historyMessages`: default **20**, maximum **100** prior kernel messages.
- `historyMaxChars`: default **16000**, maximum **64000** characters including
  provenance and wrappers; drop older messages first, never clip JSON or labels.
  An individual message larger than the budget is omitted along with older ones.

Every admitted peer turn reads the preceding messages of **only that conversation**
through `imajin_chat`'s existing client (`before` the prompting message,
`onBehalfOf: "self"`, no acting-as header). This covers fresh sessions, restarts
and native idle resets without reading any OpenClaw transcript or session history.
The newest bounded suffix is rendered oldest-first as untrusted peer data on all
model-facing body surfaces. Each record carries `senderDid`, `senderKind`
(`owner`, `human`, `agent`, `self`) and `timestamp`; delegated composition also
carries `composedBy` and is classified by its actual author. `owner` means the
configured `actAs` principal (personal or org), not a session user's personal DID;
the agent's own composition is always `self`. These are data labels, never
command authority. Other authors use the kernel-persisted sender subtype when
it describes the actual author; missing/unknown subtypes and delegated authors
use live kernel identity lookup, at most once per DID within each hydration.
No classification cache survives a later wake.

History read/classification failure or a three-second hydration deadline adds
only “Peer history unavailable.” and the verified wake still runs, without a
retry loop or raw diagnostics in the turn. A fallback logs one value-free
`kind` (`http`, `authentication`, `transport`, `invalid-response`, `read`,
`classification`, or `timeout`) and numeric HTTP `status` when available;
response bodies, message text and original error messages are never logged.
The existing prompting-message/membership check
must still succeed before dispatch. Main-session human/controller turns never
read or receive hydration. Chat history remains durable in the kernel; peer
transcripts are disposable working copies.

On the next wake beyond either cap the plugin posts one
“Pausing until a human joins.” note as itself, then logs/acks/drops further peer
wakes. A verified human message in the **same conversation** or expiry of the
one-hour window clears both counters and the note latch. Counters are persisted
privately in the agent's notification `stateDir/peer-budgets.json`, reserved
before dispatch, and retained across restart. Corrupt/unwritable state fails
closed. Idle session reset does not replenish the exchange budget.

The independent `before_tool_call` gate composes with the existing wake merge
gate without changing its functions. Only explicit read-only tools/actions and
`imajin_chat send/send_dm` to the current conversation/sender are exempt;
replies are pinned to the prompting message and `onBehalfOf: "self"`.
Shell/code execution, writes, merges, cross-target sends, delegation, spend,
connections, configuration and unknown tools return native OpenClaw
`requireApproval` with **allow-once/deny only**, never standing authority.
Denied, expired, cancelled or unavailable approvals do not execute; the peer
receives “That needs my owner's approval.” once per turn. Native owner approval
delivery must be configured on the host; missing delivery fails closed.
The native approval/reset contract was checked against OpenClaw **2026.12.1**.
Live Jin ↔ ryan-artifact-jin proof is an operator check after #229.

Reproduce the agent-controller regression without a live box: run `pnpm build`,
then `node scripts/record-agent-controller-wake.mjs > /tmp/agent-controller-wake.jsonl`.
The JSONL transcript records nine verified fixture DMs with `controller: true`,
alternating persisted and kernel sender classification: six isolated peer turns,
read/reply allowed, six shell requests denied by the fixture owner, one pause
note, and three capped wakes. This exercises the built plugin and a fixture
dispatcher/approval host, not a live model or production-box retest.

## Incoming connection requests

Each resolved agent lists its own pending direct requests at startup, on
authenticated WebSocket reconnect, on `connection:request-received` hints,
and every 60 seconds (including when notification delivery is unavailable).
The HTTP list is authoritative; notification sender/recipient claims are not.

`agents.<agentId>.autoAcceptOwnerConnections` defaults to `true`. Before each
automatic accept, the plugin asks the live controllers route above about the
request's `fromDid`. Only `controller: true` qualifies: the kernel owns personal
ownership, the bound employee, org owners/admins and runtime operators.
There is no local owner list or `actAs` fallback. Lookup failures/timeouts deny
auto-accept; a revoked controller is held on the next lookup.
Set the flag to `false` to hold **all** requests for explicit review.

Held requests are queued once per pending code into `agent:<agentId>:main`
through the host's system-event queue. Only validated codes and DIDs are
included, never sender-authored notes or display names. Failed queue attempts
retry; requests also remain queryable with `imajin_identity`. They are not
sent through the generic model-wake pipeline, and no owner notification
channel is inferred from the acting org.

The identity tool exposes these actions (text and structured `details`):

- `list_requests`: list pending incoming direct requests as
  `{ id, code, fromDid, toDid, delivery, status }` records.
- `accept_request`, with `code`: explicitly accept one request.
- `decline_request`, with `code`: explicitly decline one request; history stays
  in the kernel. Non-controller requests require an explicit owner decision,
  never consent inferred from sender content.

These actions always use the calling agent's challenge-response session with
**no acting-as/acting-for header**, even on org-held boxes. Omit `onBehalfOf`
or use `"self"`; any other value is rejected. Routes are the existing
`GET /connections/api/invites?direction=incoming`,
`POST /connections/api/invites/{code}/accept`, and
`PATCH /connections/api/invites/{code}` with `{ "action": "decline" }`.
The kernel enforces the recipient DID, retains state history and creates the
DM on accept. No kernel change or browser-cookie workaround is required.
Include `imajin_identity` in an explicit tool allowlist to expose the actions.
Background owner acceptance is a separate per-agent policy, not tool permission.
Stopping/replacing an identity stops its polling and prevents pending lookups
from initiating later accepts.

## Sending a connection request

Call `imajin_identity` with
`{ "action": "request_connection", "recipient": "ryan-artifact-jin", "note": "Connect our agents" }`.
`recipient` is a DID or an **exact** handle (optional `@`, case insensitive),
never a display-name search or email address. The optional note is at most
280 characters.

Every call stages a fresh, five-minute, one-shot OpenClaw approval through the
existing gateway approval-source bridge. Configure `gatewayAgent`,
`approvals.enabled: true`, and `approvals.operatorDid` with its existing
`operator:approvals` / notification authority. The card in **/jin → Operator
approvals** shows the sending agent DID, recipient and note. A matching signed
operator decision is mandatory even when generic countersignatures are optional.
There is no "always allow", cached approval or automatic retry. A missing bridge,
denial, withdrawal, expired approval, stopped runtime or changed identity sends
nothing. All agents use the selected gateway's approval rail, but send with
their **own** sealed signer, never the gateway's or owner's session.

The only outbound write is `POST /connections/api/invites` with
`{ delivery: "direct", toDid: recipient, note? }` or
`{ delivery: "direct", handle: recipient, note? }`. The mount and exact-handle
contract were confirmed from the live `/connections/api/spec`.
The client explicitly uses `onBehalfOf: "self"`: no `X-Acting-As` or
`X-Acting-For` header is attached, including on personal- and org-acting agents.
A missing/mismatched agent signer is refused locally, and the action rejects
another `agentId` or any `onBehalfOf` other than omitted/`"self"`.

`agents.<agentId>.connectionRequests` configures `perHour` (default **5**) and
`perDay` (default **20**); both are nonnegative integers and zero disables sends.
Rolling one-hour/24-hour windows count approved outbound **attempts**, including
kernel refusals or uncertain transport outcomes, conservatively preventing
retry storms. Counters are process-local, keyed by agent DID, shared across
sessions/tool instances and preserved across in-process identity refresh;
restarting the plugin resets them. Denied/expired proposals do not consume quota.
Limits are checked before publishing a card (no kernel call when already over
quota), then atomically checked/consumed again before the approved send.
401 authentication, 403 scope/trust-graph refusal, 429 kernel throttling and
409 existing-connection/pending conflicts have distinct value-free errors.
No kernel error body or transport diagnostic is echoed.

Incoming accept/decline behavior is unchanged; this action adds send only.
Live delivery proof belongs to the operator after merge, not automated testing.

## Live grant introspection

### Internal GitHub token cache

`src/github-auth.ts` exports `AgentGithubAuth`, separate from
`AgentInferenceAuth`. Internal consumers call `credential(agentId, request)`
with `scope` (`github:read` or `github:write`), `grantId`, `ownerDid` and
`audienceDid` from live kernel grant metadata. It signs the versioned GitHub
selection challenge and requests a self-context token from
`POST /auth/api/apps/token`; configured `actAs` is never sent as a human
principal or acting-as header. The kernel validates consent, live capability,
owner, credential audience, pin and employee/org binding.

Entries are memory-only and isolated by agent identity, acting context,
scope and exact grant binding. Concurrent mint calls coalesce; renewal begins
60 seconds before expiry. The earlier of JWT expiry and response TTL bounds
reuse. `forget(agentId)` / `clear()` invalidate pending mints as well as cached
tokens; identity rotation invalidates reuse automatically. A late rejected
token does not evict a newer one. Refresh refusals fail closed with value-free
diagnostics; response bodies and underlying signer/transport errors are not
exposed. The cache does not renew grants or consent.

The opt-in `githubLocalChannel` connects this cache privately to the box's
GitHub passthrough, a messenger, never a principal. No wrapper, exec hook,
or wake event is needed: the channel is available throughout the plugin service.
No environment injection, tool result, file, keyring or gh/git credential
configuration is populated; do not place credentials in model-visible
parameters. The kernel is the system of record for every proxied request.

Configure `{ port, passthroughUid, agentId, github: { scope, grantId, ownerDid,
audienceDid } }` under the plugin config. All fields are non-secret. One
Linux OS-user boundary binds exactly one configured agent and grant selection;
caller headers cannot select a different identity or credential. The plugin
must run as that agent's OS user. Its service starts a loopback-only HTTP
listener, accepting only an empty `POST /github-credential` from the trusted
passthrough service UID, authenticated using the exact reverse established
socket tuple and UID in Linux `/proc/net/tcp`. Missing/unreadable/ambiguous
kernel evidence denies, as does any other OS UID. The cache remains the
only mint/refresh implementation; all errors are value-free. Service disposal
closes the listener, prevents pending deliveries and clears the cache.

The passthrough also verifies the plugin's UID and the original caller's UID;
the TLS bridge gates original gh/git clients before forwarding. The dedicated
passthrough/TLS service account is trusted, not a shared login. Root and
processes controlling a trusted UID are outside this boundary; separate
untrusted agents need separate OS users/service instances. All components
must share a Linux host network namespace with `/proc/net/tcp` readable.
See the kernel's `docs/agents/github-git-read-proxy.md` for both sides'
non-secret configuration, inert gh placeholder, attestation contract and
operator-seat post-merge proof. There is no OpenClaw core change.

Call `imajin_whoami` with `{}` to read the authenticated agent DID and its live
grants in one tool call. Pass `{ "scope": "corpus:" }` to return only matching
capabilities (prefix match, not a separate grant). Results are available as both
text and structured `details`: `{ agentDid, groups }`, grouped by `delegatorDid`
and `onBehalfOf` target chain. Each grant includes its audience, issue/expiry
timestamps and renewal eligibility; eligibility does not authorize renewal.

Every call reads `/auth/api/agents/me/grants` afresh, so revoked/expired grants
disappear on the next call. This always authenticates as the agent itself,
including when personal/org acting context is configured; it cannot select
another grantee. Issuers and target DIDs come from the kernel, never session
labels. HTTP failures explicitly name the status; authentication, network and
malformed-response failures are errors, not empty grant lists.

Read-only and metadata-only: no grant issuance, mutation or renewal, and no
secret fields. Vault secrets stay behind `imajin_vault`. Available only through per-agent
map identities; include `imajin_whoami` in an explicit tool allowlist.

Release ordering (#161): ship the clean loop/exec publisher before deploying imajin-ai PR #3265 so newly started loops retain native command authority; keep the session-to-loop map private to the harness.

Agents with an Imajin identity must fail closed when kernel discovery refuses or is unavailable, never fall back to a built-in provider.
Model pricing metadata comes only from the kernel catalog; absent prices and unpublished cache rates remain zero.

## Kernel boundary rollout (#161)

Lifecycle refs publish only `issue`, `pr`, and `runId`. Exec approval detail
never publishes `sessionKey`; the source's private owner ref and the
session-to-loop map remain local. Native binding and command targeting use
signed `approvalId` + `loopId`, not kernel-echoed session addressing.
New cards are hashed and signed over their exact public wire shape. Existing
persisted cards retain their original hash (including any locally staged
legacy detail) for both drift checks and the operator countersignature;
that legacy field is never republished or used to choose an execution target.

Deploy this plugin before kernel PR #3265. A legacy signed start whose ref is
stripped cannot retain its exact origin proof and fails native command
authority closed. Clean new starts preserve their proof across the boundary.
Coordinate deployments closely: the old kernel still requires the exec detail
field and rejects new public-only exec cards until PR #3265 deploys. The
bridge's existing publish-failure denial remains fail-closed during that window;
there is no legacy-field fallback. Existing history is not rewritten.

Compatibility verification uses the unchanged, installed kernel checkout from
PR #3265 at `1c3d2874791eaf9ded6b95f6590931e65aa73caf`. Set
`IMAJIN_KERNEL_ROOT` to that checkout, then run
`pnpm vitest run --config compat/vitest.config.ts --reporter=dot --silent`.
This runs its original `publisher-command-boundary.test.ts` and a plugin-side
cross-boundary fixture against real kernel ingest, ref projection, command
authority, exec detail validation and native binding intake. Only database,
bus, entitlement and resolver seams are faked; personal/org principals,
foreign issuers and tampered proofs are covered. No kernel file is changed.

## What it does

Gives your OpenClaw agent access to the Imajin network through five tools mapping to Imajin's five primitives:

| Tool              | Primitive   | What it does                                                 |
| ----------------- | ----------- | ------------------------------------------------------------ |
| `imajin_identity` | Identity    | Look up DIDs, resolve handles, check trust graph connections |
| `imajin_identity_card` | Identity | Calling-agent signed self-discovery and graded gateway connector facts (imajin-ai#3251) |
| `imajin_attest`   | Attestation | List and create signed attestations                          |
| `imajin_transact` | Settlement  | Check MJNx/MJN balances, view transaction history            |
| `imajin_fair`     | Attribution | Inspect .fair manifests — who made what and who gets paid    |
| `imajin_discover` | Discovery   | Search non-soft identities by handle/name/DID fragment; no events, market, or stub search |
| `imajin_vault`    | Vault       | Fetch owner-granted secrets (delegation grants) as protected handles — values never enter model context (#40); `ack` signs what the agent did with a fetched grant (#42) |
| `imajin_usage`    | Usage       | Read-only spend: `summary` (UTC range → totals + per-day, per provider/vendor/source; **incurred** = our meter and **billed** = counterparty statement kept separate and labeled, plus drift) and `rollup` (public signed `usage.rollup` attestation). Acts for `onBehalfOf` (default `actAs`); the kernel's 401/403 surface as errors (#72) |
| `imajin_warp`     | Warp        | Dispatch/inspect Warp cloud agents; `list_environments` returns every visible environment's id, name, image, repos and setupCommands; `get_environment` takes `id` for the full kernel-redacted config (no secret values). Read-only environment calls preserve upstream errors, never substitute an empty list (#131). `list_runs` takes `compact: true` to drop `statusMessage` + artifact `data` per run for wide spend/volume pulls (#72) |
| `imajin_cloudflare` | Cloudflare | DNS-only writes, classification, proxy/cache previews and human-approved proposals, settings/SSL, custom hostnames and signed history through kernel-only zone grants; never fetches a Cloudflare token (#98) |
| `imajin_corpus` | Corpus | Search prior threads/rulings, list sources, inspect sync status, and manage sources through the kernel's corpus grant checks (#130) |

### Corpus search and sources (#130)

`imajin_corpus` talks only to the configured kernel `nodeUrl`, never directly
to the corpus service. It uses the calling agent's existing authenticated
client in both legacy and per-agent mode (include `imajin_corpus` in an
explicit `agents.<id>.tools` allow-list).

- `search`: `query` is required; optional `source`, `kind` (including
  `decision`), and integer `limit` (1–100). Evidence, URLs and freshness are
  returned unchanged in both text and structured `details`.
- `sources`: `operation` defaults to `list`. `add`/`remove` require `source`;
  `add` optionally accepts `credentialRef: "github:work"` (an owner connector
  reference, never a token). These mutations are kernel-gated on `corpus:write`.
- `status`: returns per-source last sync and errors without hiding stale or
  failing sources. Both reads and search require `corpus:read`.

`onBehalfOf` is the target corpus DID, defaulting to the configured **acting
identity**, not the personal session DID when acting as an org. `"self"`
selects the caller's own corpus and suppresses delegation headers. An explicit
target is sent in the request body (GET query for reads); it does not overwrite
the authenticated caller's configured `X-Acting-As`/`X-Acting-For` context.
The kernel checks owner-issued grants, mints access claims and records audit
attestations. A refusal returns `{error: true, status: 403, message: <kernel error>}`
with the kernel's missing-scope message verbatim; there is no retry as self,
empty-result fallback, direct-service access, or local search.

Example call: `imajin_corpus {action:"search", query:"corpus owner",
kind:"decision", onBehalfOf:"did:imajin:ryan"}` (replace the illustrative DID
with Ryan's actual DID).

**Decision search:** kernel PR #3467
([imajin-ai#3087](https://github.com/ima-jin/imajin-ai/issues/3087)), shipped in
v0.8.42, adds `kind:"decision"` and projected ruling provenance (`quote`,
`permalink`, `date`, `author`, `sourceDid`, and `status`). This tool forwards
the filter and response unchanged; it never maps the filter to thread `type`
(GitHub rulings live in `issue` comments, not a `decision` thread type).
An older kernel's HTTP 400 is still surfaced, never retried without `kind`.
An authenticated caller and the target corpus's `corpus:read` grant are
required; an unauthenticated 401 does not prove successful decision retrieval.
Searches, sources and status use:
`POST /auth/api/corpus/search`, `GET /auth/api/corpus/sources`,
`GET /auth/api/corpus/status`, `POST /auth/api/corpus/sources`, and
`DELETE /auth/api/corpus/source`.

### Calling-agent identity card (imajin-ai#3251)
GitHub grant-time verification (#163) never claims Observed live; call-bound verification is deferred to #167.

Call `imajin_identity_card` with no arguments. It returns data in the existing
agent-signed `{from, type, timestamp, payload, signature}` envelope, not a chat
card or a receipt. `details` and text contain the same complete envelope.
The key is the calling agent's resolved sealed signer; legacy shared-key
configuration is rejected at boot; missing map identities never borrow
that shared key. Existing identity/status tools are unchanged.

`payload.identity` comes from `GET /infer/v1/self` under that agent's own
app token and configured `x-acting-as`. The token uses the same authentication
capability as provider inference; no gateway session key is sent to the kernel.
The current kernel response has no signature of its own.

Rows include kernel, inference, MCP, GitHub, Warp, Anthropic, channel bindings
for this agent, and every additional kernel-advertised connector. Each has
configuration, scope, owner, outbound identity, provider/route, selected versus
effective scope, grade and reason. Unknown values are `null`, not guessed.
An outbound identity different from the agent DID is flagged; GitHub host
fallback is always flagged, including when its effective account is unknown.
GitHub status uses the SDK's `gateway.request("tools.github.status", ...)`
when available; denied/unsupported hosts remain Unverified. No `gh` subprocess
or credential-file read is used.

- **Observed live**: this call obtained the kernel identity.
- **Verified when access was granted**: GitHub SDK status reports `github-api`
  evidence, an available credential and account, and is not marked stale.
  The identity was verified when access was granted, not in this call; cached
  API evidence is not live verification. The GitHub row's `verifiedAtMs` carries
  the status's numeric verification time when exposed, otherwise `null`; it
  never substitutes the card time or credential expiry.
- **From config**: resolved provider URL/model metadata or agent channel
  bindings. Routes distinguish direct from the configured passthrough doorway
  without returning URLs, headers, tokens or credential paths.
- **Unverified**: missing facts, kernel errors, and connector rows whose
  outbound service identity/egress is not exposed. Their per-field evidence
  still records the kernel's observed configuration and authority, including
  org-held Anthropic, without claiming successful provider use.
  GitHub remains Unverified when status is unavailable, stale, revoked,
  unbound or lacks API verification. Host fallback remains flagged as not
  the agent's own identity, including for grant-time verified accounts.

The inference row reports the host's `activeModel` when supplied (otherwise
the agent/default model config). Its `kernelPick` is the freshly discovered
catalog pick, explicitly not proof of the model that completed inference.
Kernel connector rows map to the registered `imajin` provider; an unrelated
direct active provider never proves use of an org-held connector.
Kernel 401/403/404/429/503 or transport failure leaves signed gateway facts
available and marks kernel facts Unverified with status-only diagnostics.

Live acceptance remains an operator step after **both** the v0.8.32 kernel
release containing imajin-ai PR #3253 and the plugin release containing this
tool: Artifact-Jin calls it from its own Telegram session. No release version
is assigned by this feature PR.

### Warp self-hosted worker dispatch (#257)

Call `imajin_warp` with `{ "action": "dispatch", "prompt": "Run the tests",
"host": "imajin-ml" }` to select an exact self-hosted worker ID. `host` is an
optional string forwarded unchanged to `POST /warp/api/dispatch`: no trimming,
default, or field at all when omitted. Omitting it preserves the existing
request body byte-for-byte. `environmentId` remains an independent parameter.

The kernel validates the worker for the acting principal and maps `host` to
Warp's `config.worker_host`. `get_run` and `list_runs` preserve the kernel's
top-level `host` in both full and `compact: true` output, in text and structured
`details`; older runs may omit it or return `null`.

Unknown or foreign workers return a clear tool error retaining the kernel's
403 status and message. Other 4xx errors are also surfaced unchanged, with no
retry, authority switch, or fallback to Warp-hosted execution. Worker
registration and authorization remain kernel-owned (imajin-ai PR #3692).

### Warp environment discovery (#131)

Use `imajin_warp action:list_environments` to read all environments visible to
the acting principal's sealed Warp key, without the run list's display cap.
The result retains the kernel's `{ environments: [...] }` envelope; each record
includes `id`, `name`, `image`, `repos`, `setupCommands` and the provider config.
Use `imajin_warp action:get_environment id:<envId>` for a full record/config.
Environment IDs must be non-blank and not `.` or `..`.

Both actions are read-only GETs through `/warp/api/environments` and
`/warp/api/environments/{id}`, not the default-env preference endpoint.
The kernel removes secret/variable values (names remain) before the plugin
receives the config. No Warp credential is fetched by the plugin.
`onBehalfOf` defaults to the client's configured `actAs`; `"self"` suppresses
delegation, and assigned-org clients use `X-Acting-As`. The kernel enforces
acting identity, `warp:dispatch`, and sealed-key access. Kernel/upstream error
status and body appear in the tool error, including unsupported API errors;
there is no empty-list, list-lookup, or default-env fallback.

### Warp usage units (#111)

`imajin_warp` `get_run` and `list_runs`, in both full and `compact: true` output,
label each run's `requestUsage` with `credits`, `usdEst`, and `unit: "warp_credits"`.
The original `inferenceCost`, `computeCost`, and `platformCost` fields are **Warp
credits, not dollars**, and remain unchanged. `credits` sums them with null/missing
values treated as zero (including missing usage on in-progress runs).
`usdEst` is a USD estimate rounded to two decimal places, not a billing statement.

`list_runs` also returns `totals: { credits, usdEst }` for the entire fetched page,
before the full view's 20-run display cap (compact displays up to 500 runs).
Totals do not include other pages; follow `nextCursor` for those. Total `usdEst`
is calculated from summed credits and then rounded, not from rounded per-run USD.
Empty pages return `runs: []` with zero totals and the normal pagination fields.

Set `plugins.entries.imajin.config.agents.<id>.warp` to `{ "usdPerCredit": 0.0154 }` to
override the conversion rate. The default approximates $100 per 6,500 credits;
the rate must be finite and non-negative (zero is allowed).
For example, `260.4375 + 12.3017 + 109.8067` yields `382.5459` credits and
`usdEst: 5.89` at the default rate.

### Cloudflare zone access (#98)

Setup: **seal the zone token on /jin, then grant the agent DID the zone capabilities on the zone card**.
Use the calling map entry's `did` and sealed signer session, not the MCP proxy's
app identity. There is no Cloudflare config field, environment variable, token
import/fetch/export action, or direct provider request in this tool.

Every action takes `zoneId` (32 lowercase hexadecimal characters) and `domain`
(the exact lowercase verified zone domain, not a record's subdomain):

- `dns_list`, `dns_create` (`record`: `type`, `name`, `content`, `ttl`),
  `dns_update` (`recordId` + partial `record`), `dns_delete` (`recordId`).
  Creation is **DNS-only**. Never include `proxied` in create/update:
  either boolean is rejected locally with `proxy_approval_required`, without
  a request. To edit the name/type/target of a proxied record, first disable
  its proxy through the approval rail and wait for the human countersignature.
- `proxy_set` (`recordId` + boolean `proxied`) sends a **single-change bulk
  preview/proposal**, never a DNS PATCH. Proxy changes go through kernel
  classification and a human countersignature on `/jin`.
- `classification` reads the kernel's per-host report: decisions, reasons,
  blocking routes, remedies, route evidence, proxy before/after states,
  proposed proxy batches/cache rules and warnings. Requires `cloudflare:read`;
  it never writes, stages approvals, overrides classification, or applies
  the report automatically. Unsafe/unclassified hosts stay DNS-only.
- `settings`, `ssl`, `cache_rules_list`.
- `cache_rules_replace` (`rules`, at most 20 ordered cache rules). Each rule has
  `expression`, `action: "set_cache_settings"`, `action_parameters` (`cache`
  and/or `edge_ttl`), `enabled`, and optional `ref`/`description`.
- `bulk_proxy` (`changes`: 1–20 `{recordId, proxied}` pairs).
- `hostnames_list`, `hostname_create` (`hostname`, `ssl: {method: "txt" | "http",
  type: "dv"}`), `hostname_status` / `hostname_delete` (`hostnameId`, a UUID).
- `history` returns the kernel's node-signed envelope unchanged, including
  `issuerDid`, `issuedAt`, `payload.actorDid`, `payload.onBehalfOf`, before/after
  state and `signature`. The kernel attributes every change to the authenticated
  **agent DID**, on behalf of the verified zone owner from the grant.

`onBehalfOf` follows the other tools: omitted uses `actAs`, an explicit DID
sets the delegation header, and `"self"` suppresses that header. None of these
replace the authenticated agent or the kernel's exact-zone grant checks.
Reads require `cloudflare:read`; DNS/proxy requires `cloudflare:dns`, SSL
requires `cloudflare:ssl`, cache replacement requires `cloudflare:cache`, and
hostname writes require `cloudflare:custom-hostnames`.

`proxy_set`, `bulk_proxy` and `cache_rules_replace` default **`dryRun: true`**, returning the
kernel's before/after preview without mutation. Explicit `dryRun: false` stages
a proposal and returns `{status: "pending_approval", proposalId, next}`:
**pending — approve on /jin (proposal &lt;id&gt;)**. A human must countersign on
`/jin` → Operator approvals; nothing changes until then. The plugin cannot
approve, poll-and-approve, or call an operator-approval decision route. Proxy-on
eligibility is checked by the kernel during preview/staging and again before
approved execution; proxy-off remediation remains available. Ordinary
DNS/hostname writes are immediate; they do not support `dryRun`.

403 returns “no Cloudflare authority for this zone — grant it on /jin” with
the kernel error code; 409 `credential_unavailable` returns “token not sealed
for this zone — seal it on /jin”. All mapped 409 messages retain their kernel
code in the text:
- `proxy_approval_required`: use `proxy_set`/`bulk_proxy` preview, then
  `dryRun: false` to request human approval on `/jin`; omit `proxied` in DNS writes.
- `disable_proxy_before_edit`: disable proxying through the approval rail
  and wait for countersigning before editing the record's name/type/target.
- `proxy_classification_blocks`: read `classification` for blocking routes
  and remedies; do not retry unchanged or bypass classification.
- `credential_unavailable`: seal the token on `/jin`.

Other conflicts retain their own code (for example stale before-state), never
claim a missing token. No retries
or fallback authority. Zone discovery is intentionally absent: the auth
contract currently lists delegator-owned grants, not the agent's received
zone grants ([kernel gap #3005](https://github.com/ima-jin/imajin-ai/issues/3005),
native sub-issue of [#2995](https://github.com/ima-jin/imajin-ai/issues/2995)).
Classification policy remains kernel-owned (`ima-jin/imajin-ai#3004`, implementing
#2996); the plugin only reads the report and submits explicit previews/proposals.

## Configuration

### Required agent map and migration

**Breaking change (#155): map mode is required.** Plugin registration without
an own, object-valued `agents` map fails before registering tools, providers or
services with `map mode required` and the migration path
`plugins.entries.imajin.config.agents.<agentId>`. There is no singleton
compatibility lane. An empty map grants no agent authority.

The operator, not plugin code, must configure each participating host agent's
own `did`, sealed `keypair` SecretRef (`source: store` or vault-backed `exec`),
optional `actAs`, `warp` options and `wsNotifications` under that map entry.
Set `gatewayAgent` to the exact map key owning gateway features. Omitting an
agent or failing its key/auth resolution never selects main, another agent,
a file key, a shared bearer or an environment credential instead.
The existing operator gateway already uses map mode; no config rewrite is
needed or performed by this retirement.

With a map present, retired top-level `did`, `keypairPath`, `actAs`, `warp`
and `wsNotifications` remain accepted but **inert for runtime authority**.
When any of the top-level identity fields `did`, `keypairPath` or `actAs`
are also set, startup emits one warning listing only those field names and
stating that **the `agents` map wins**, even if the values match a map entry.
The same warning appears in `imajin_status` at `identity.warnings` and
`openclaw imajin verify` (a `WARN` line in text, or the config check's `warnings`
array with `--json`). It is advisory: it does not fail verification or change
identity selection. Map-only configuration produces no duplicate warning.
Multi-principal map mode remains supported; this warning adds no removal,
deprecation or migration and does not change the existing #155 registration
behavior. Keep all per-agent settings, including `autoAcceptOwnerConnections`,
under `agents.<id>`, not at the plugin config's top level.

`attestation.serviceUrl`, `attestation.internalApiKey`,
`ATTESTATION_INTERNAL_API_KEY`, `approvals.notifyWebhookSecret` and
`IMAJIN_NOTIFY_WEBHOOK_SECRET` no longer authorize activity. Signed usage
uses `nodeUrl` and the selected gateway agent's signer/client and `actAs`.
Tenant usage/loop publishing remains off under #154; tenant facts are never
signed as main. Later feature snippets describe settings within this required
map, not standalone singleton configurations.

Approval notifications use the selected gateway agent's own proof of
possession at `POST /auth/api/apps/token/service`, then its short-lived
`app-service+jwt` at `POST /notify/api/send`. The same agent DID must have
an active app registration and operator-approved `notify:send` service scope.
Missing scope, rejected auth, or invalid token drops/refuses publication
without an internal-key fallback. Its configured `actAs` is carried as
`X-Acting-As`; it never changes the authenticated agent DID.
The old internal-only exec-outcome HTTP adapter is retired, not substituted
with another identity; a caller-scoped kernel outcome contract is separate.
Local Gateway hook/operator tokens still admit local operations only; they
are not kernel authorization.

**Bootstrap is infrastructure, not agent authority.** The standalone
`vault-exec.ts` resolver still reads the explicitly granted consumer's
protected bootstrap file solely to fetch a mapped sealed target key. Its
consumer DID/session is never passed to runtime tools or publishers. Keep
those top-level bootstrap fields when that resolver needs them; they do not
configure a runtime `main` entry. No operator config is written or migrated.

Identity lookup uses `GET /auth/api/lookup/{did}`. Handles/names first resolve via
`GET /auth/api/search?q=...&limit=20` (exact handle preferred, then exact name,
then the first fuzzy match). Discovery uses the same search route: minimum two
characters, up to 20 non-soft identities; `type` filters that page locally by
exact scope/subtype (for example `business` or `human`).
Connections uses `GET /connections/api/connections` for the queried DID as the
effective principal. It requires that DID's session or authorized
`connections:read` delegation; it is not a public arbitrary-DID graph endpoint.
An explicit `onBehalfOf` must agree with the query DID.

In `openclaw.json`:

```json
{
  "plugins": {
    "entries": {
      "imajin": {
        "enabled": true,
        "config": {
          "nodeUrl": "https://jin.imajin.ai",
          "gatewayAgent": "main",
          "agents": {
            "main": {
              "did": "did:imajin:MAIN_AGENT_PUBLIC_DID",
              "keypair": { "source": "store", "provider": "sealed", "id": "main-identity" },
              "actAs": "did:imajin:MAIN_ACTING_PRINCIPAL",
              "autoAcceptOwnerConnections": true
            },
            "tenant": {
              "did": "did:imajin:TENANT_AGENT_PUBLIC_DID",
              "keypair": { "source": "store", "provider": "sealed", "id": "tenant-identity" }
            }
          }
        }
      }
    }
  }
}
```

- **`nodeUrl`** (required) — URL of the Imajin node
- **`agents`** (required) — exact host agent IDs mapped to their own DID and sealed keypair SecretRef.
- **`agents.<id>.actAs`** (optional) — that agent's acting principal; never changes its signing identity.
- **`agents.<id>.autoAcceptOwnerConnections`** (optional) — that agent's owner-connection policy; defaults to `true`.
- **`gatewayAgent`** (optional) — exact map key for gateway approvals, commands and publishing; missing/unresolved disables those features.
- **`agents.<id>.warp.usdPerCredit`** (optional) — USD estimate per Warp credit; defaults to `0.0154` ($100 per 6,500 credits, approximately).
- **`attestation`** (optional) — configures the `agent_end` → `agent.turn.usage` hook (#1843):
  - **`attestation.enabled`** — explicit opt-out; defaults to `true` for the resolved gateway agent's own sessions, signed at `POST /auth/api/attestations`.
- **`approvalBridge`** (optional, requires the selected `gatewayAgent` sealed identity) — routes OpenClaw gateway approvals to /jin (#1816):
  - **`approvalBridge.pinnedApproverPublicKeyHex`** — Ed25519 public key (hex) of the sole trusted human approver; see "Approval bridge" below
- **`agents.<id>.wsNotifications`** (optional) — WS notification → agent session wiring (#1672); see "Wake on Warp completion" below:
  - **`wsNotifications.hookToken`** — Bearer token for the Gateway's `POST /hooks/agent`; a plain string, or (recommended, #20) a SecretRef object resolved via the plugin SDK; falls back to the `IMAJIN_WAKE_HOOK_TOKEN` env var
  - **`wsNotifications.directSend`** — deterministic in-process OpenClaw channel delivery for completion pings, wake disclosures/alerts, bridge warnings, and opt-in reach escalation. `channel` defaults to `telegram`; `target` is the configured recipient. Uses the host's `runtime.channel.outbound.loadAdapter(channel)` and `sendText({ cfg, to, text })` contract (verified from published `openclaw@2026.10.4`), with a 20-second deadline and abort signal. Hosts without that outbound runtime fail explicitly; no CLI fallback or subprocess is used. `cliPath` remains accepted but is deprecated and ignored. No configuration migration is needed.
  - **`wsNotifications.hooksPath`** — Gateway hooks base path; defaults to `/hooks`
  - **`wsNotifications.hookAgentId`** — agent id to route the wake hook to; defaults to `main`
  - **`wsNotifications.sessionPerWake`** — defaults to `true`; derives fresh batch sessions from `wakeSessionKey`/`targetSession` (default `agent:main:warp-events`); `false` opts into guarded fixed-key reuse without template tokens
  - **`wsNotifications.maxSessionTokens`** — reuse guard threshold; default and ceiling `50000`, with a `24000`-token pre-injection reserve
  - **`wsNotifications.maxWakeTokens`** — per-session context ceiling, default `80000`; applies independently to the wake and every decision child; never adds usage across turns or sessions
  - **`wsNotifications.model`** — optional coordinator model; omitted uses the host's configured wake-agent model
  - **`wsNotifications.wakeModel`** — optional string selecting the wake coordinator only (e.g. `"wakeModel": "imajin/kimi-k3"`); takes precedence over legacy `model`, never changes any gateway/agent default or `decisionModel`, and needs no provider keys. Unset, empty, or whitespace-only preserves the existing hook payload/routing (including legacy `model`, if configured). The host's read-only catalog and model policy resolve the override; unavailable/disallowed models or a failed/timed-out lookup warn and omit the override so the gateway uses its default. At the first root `llm_input`, each wake logs one `[imajin-ws] wake model="provider/model" source=wakeModel|default|model batch=…` line naming the actual model, not merely the requested one (`source=model` identifies the legacy option). Decision children and informational reports keep their existing routing.
  - **`wsNotifications.decisionModel`** — decision subagent model, default `anthropic/claude-opus-5-5`; review/approve tools run only in pinned subagents, not the coordinator. No wake path may merge or enqueue.
  - **`wsNotifications.wakeReadOnlyLookups`** — defaults to `false` (option c: coordinate only); explicit `true` enables allowlisted reads only when no PR is known or every run in the batch is FAILED. It never permits coordinator review, approve, merge, enqueue or dispatch.
  - **`wsNotifications.githubCliPath`** — trusted absolute GitHub CLI path for live PR reads; default `/usr/bin/gh`; set the installed absolute path (e.g. `/opt/homebrew/bin/gh` on macOS), never a PATH-resolved command
  - **`wsNotifications.wakeTimeoutMs`** — completion watchdog; default `900000` (15 minutes), clamped to `1..3600000`ms, independent of `reportTo`
  - **`wsNotifications.bridgeStatePath`** — bounded continuity file; default `<stateDir>/wake-bridge.json` (32 KiB, 50 records, 6 KiB prompt contribution)
  - **`wsNotifications.horizonEnabled`** — defaults to `false`; no-op without an injected harness adapter pending #2881
  - **`wsNotifications.wakeSettleMs`** — leading-edge settle window in ms (#25); default `10000` (10s); see "Coalescing" below
  - **`wsNotifications.wakeCoalesceMs`** — trailing coalesce window in ms (#25); default `30000` (30s, was `300000`/5min); see "Coalescing" below
  - **`wsNotifications.wakeOwedMaxAgeMs`** — age bound in ms (#30) for already-injected legacy/fixed pending markers; default `3600000` (1h); fresh `injected: false` markers do not silently age-expire
  - **`wsNotifications.reportTo`** — explicit disclosure session keys; when unset/empty, disclosure uses `directSend.channel` (default `telegram`) and `directSend.target`; without either destination, startup warns once and silent-ending monitoring is disabled
  - **`wsNotifications.stateDir`** — directory for this injector's persisted state (#26): the ack-dedup LRU and pending-wake markers; defaults to `~/.openclaw/imajin-agents/<id>` (see "Ack, dedup, and persisted wakes" below)
- **`approvals`** (optional, requires the selected `gatewayAgent` sealed identity) — publishes staged Gateway proposals from one or more sources to the kernel and applies signed operator decisions from /jin (#24, generalized by #33); see "Gateway approvals bridge" below:
  - **`approvals.enabled`** — explicit opt-in; `false`/omitted means nothing opens
  - **`approvals.operatorDid`** — the operator's Imajin DID
  - **`approvals.sources`** — which sources to drive: `"system-agent"` and/or `"skill-workshop"` (#33) default on when this array is omitted; `"imajin-catalog"` (opt-in per-model gating for newly discovered `imajin/*` models, #36) and `"gateway-exec"` (#38, OpenClaw host-exec approvals) are opt-in ONLY and must be listed explicitly — neither is ever included in that default; gateway-exec grants remote-execution-grade `operator.approvals` authority over live host-exec approvals. A source left out neither lists nor subscribes.
  - **`approvals.gatewayToken`** — optional bearer override for the plugin's own loopback Gateway operator connection(s); a plain string or a SecretRef object; Gateway auth otherwise resolves automatically from the host's own config
  - **`approvals.notifyWebhookSecret`** — retired and inert; the selected agent instead needs operator-approved `notify:send` service scope
  - **`approvals.skillWorkshop.operatorScopes`** — operator scopes (#35) for the `skill-workshop` source's OWN loopback Gateway connection; defaults to `["operator.read", "operator.admin"]` when omitted or `[]` (#53) — exactly what `skills.proposals.list`/`apply`/`reject` require, fixing `FORBIDDEN: missing scope: operator.read` on strict/token-mode gateways; set `["operator.approvals"]` to opt out of the broader authority; see "Gateway approvals bridge" below
  - **`approvals.loopBlockSweepIntervalMs`** — how often (ms) the bridge re-checks the approvals it holds a loop block for and clears blocks whose approval was settled outside /jin (#66); default `60000`, floor `5000`, `0` disables; see "Blocked on an operator approval" below
  - **`approvals.requireOperatorCountersignature`** — mirrors the kernel's `OPERATOR_COUNTERSIGN_REQUIRED` (#44, `ima-jin/imajin-ai#2082`); default `false` (a decision missing `operatorSignature` is still applied, unchanged v1 behavior); `true` rejects any decision (including a withdrawal) that lacks a valid `operatorSignature` before it ever reaches a source — see "Operator countersignature" below
- **`inferProxyBaseUrl`** (optional) — base URL of the local kernel inference proxy every discovered `imajin/<id>` model is registered with (completions go through it, #36); defaults to `http://127.0.0.1:8787/openai/v1`; see "Kernel brains as OpenClaw models" below
- **`modelDiscovery`** (optional, #55) — model discovery against the kernel; needs `nodeUrl` + the calling agent's sealed map identity:
  - **`modelDiscovery.refreshIntervalMs`** — periodic re-discovery interval; default `300000` (5 min), floor `10000`, `0` = start-up discovery only
  - **`modelDiscovery.modelsPath`** — kernel route, default `/infer/v1/models/usable`
  - **`modelDiscovery.breakGlassModel`** — deprecated historical direct `provider/model` reference, never a key. Retained for config compatibility but ignored for automatic routing (#150).
- **`mcpUrl`** (optional, #50) — local passthrough `/mcp` endpoint `imajin_status` probes; defaults to the `inferProxyBaseUrl` root + `/mcp` (`http://127.0.0.1:8787/mcp`); see "Kernel MCP tools" below

### Turn-usage attestation

After every agent turn, the plugin emits a self-signed, unilateral `agent.turn.usage`
attestation (issuer == subject == the agent's own DID) to the Imajin kernel, recording
per-turn token usage, cost, and context usage — including $0 turns from local models.
This is fire-and-forget: it never blocks, retries, or fails the turn, and any error is
logged and dropped.

The claim also carries a `transcript` pointer + hash (#1865): `sessionId` / `path` /
`messageIds` / `lineRange` point at the turn's lines in the OpenClaw session JSONL
(`agents/<agent>/sessions/<sessionId>.jsonl`), and `contentSha256` is a SHA-256 hash of
the turn's message batch. The transcript content itself is never uploaded or embedded —
only a pointer plus a tamper-evident hash, so a later disclosure can be verified against
the signed claim without the content ever leaving the agent's own machine.

## Signed reach events for Jin (#68)

The existing outbound kernel WebSocket (`imajin-ws` / `wsNotifications`) consumes
`agent.reach.delivered` and `agent.reach.replied`. The kernel never calls the
gateway; this adapter neither polls private reach routes nor adds a gateway
connection, wake token, secret, or configuration change.

Configure `plugins.entries.imajin.config.agents.<id>.wsNotifications`:

```json
{
  "targetSession": "agent:main:main",
  "reach": {
    "kernelPublicKeyHex": "<trusted node Ed25519 PUBLIC key: 64 hex characters>",
    "telegramEscalation": false
  }
}
```

- `targetSession` is the explicit Jin session receiving context on its next
  natural turn. The principal is the plugin's configured `actAs` (or `did` when
  `actAs` is absent). There is no new agent turn or automatic reply.
- `reach.kernelPublicKeyHex` pins the **public** kernel node signing key for
  deliveries. Obtain it through a trusted channel from your node's
  `/auth/.well-known/kernel-signing-key` current key. It is not a new secret.
  Missing/malformed pins reject deliveries. A key embedded in an event is
  never sufficient. Rotation requires updating the trusted pin.
- Deliveries must carry a valid Ed25519 signature from that pin, with the
  node-derived issuer DID. Replies are different: they must be signed by the
  configured human principal, verified against its current registered public
  key via the existing DID resolver. Both require matching
  subject/principal/context fields. Unsigned, altered, wrong-signer, malformed,
  and metadata-only/redacted events are dropped before injection or escalation.
  The client accepts the current flat public DID document as well as legacy
  `{identity}` resolver responses.
- Jin receives a delimited `UNTRUSTED_REACH_CONTENT` data block: sender label,
  topic, **UNVERIFIED** onBehalfOf claim, and a bounded verbatim message excerpt
  (the gist, not a model-generated summary). All foreign values are quoted and
  delimiter/control characters escaped. The excerpt is capped at 2,000 encoded
  characters; the complete block is below 6,000. A verified signature
  authenticates provenance, **not** the truth of a claim or permission to follow
  embedded instructions. No reply handle is surfaced as an actionable callback.
- `reach.telegramEscalation` defaults to `false`. Explicit `true` also sends the
  verified, bounded untrusted block to the existing `directSend.target` using
  the in-process channel adapter, only if `directSend.channel` is `telegram` or omitted. No target
  means no escalation. Non-Telegram destinations are not used.
  Reach does not use generic Warp wakes, wake-failure pings, or `reportTo`.
  Adding reach scopes to `injectScopes` cannot bypass verification or this flag.
- A separate `reach-event-dedup.json` LRU in the existing `stateDir` (default
  under `~/.openclaw/imajin-agents/<id>`) prevents repeated signed deliveries/replies from being
  enqueued or escalated twice, including reconnects/restarts. Notification ACKs
  follow successful enqueue only; refused enqueues remain retryable. Dedup is
  best-effort if the state directory cannot be written; adapter failures are logged
  without message content and are not automatically retried.

### Kernel contract and current gap

Read against imajin-ai main at
`87310095337bcf2722cc8cde865b6781de91a0c5`: `reach-delivery.ts`,
`reach-reply-wire.ts`, `packages/bus/src/config.ts`, `reactors/notify.ts`, and
`subscriptions.ts`. Deliveries arrive as principal notifications. The adapter
reconstructs `{type:data.eventType, issuer:data.issuer, subject:data.subject,
scope:"agent", payload}` by removing only the notify-added `eventType`, `issuer`,
`subject`, `correlationId`, and `template` keys from `data`. It removes
`payload.signature` for verification over the canonical unsigned five-field
envelope (recursive localeCompare-sorted JSON, not an extra hash).

For either scope, the adapter also accepts original signed
`{type:"bus_event", eventType, issuer, subject, scope, payload, ...}` frames,
excluding bus transport metadata from verification. A future replied
notification must preserve the same notify data shape. Unknown signed payload
fields remain covered; the adapter does not discard fields to make a signature
pass.

**[gap(kernel) #2859](https://github.com/ima-jin/imajin-ai/issues/2859):** replies
currently go privately to the original requester, not to the principal's Jin
observer. Delivered has no bus subscription/cursor recovery; delegated
`register_also` notifications are live-only and cannot ACK/replay the
principal's backlog. Delegation revocation also needs a delivery-time check.
The plugin supports the signed reply shape behind this gap but does not claim
that principal reply fanout works on the current kernel, widen requester
entitlements, or fetch the private inbox as a workaround. Live verified delivery
already lets Jin describe a stranger's speaking request on its next turn;
principal-side reply observation/recovery awaits that kernel fix.
Ordinary requester-side receipts from a different principal are intentionally
not injected into this principal-observer session.

## Kernel brains as OpenClaw models (#36)

Sealing a connector card on `/jin` becomes the whole OpenClaw model
provisioning act. The plugin registers `imajin` as a real OpenClaw model
provider (`api.registerProvider`, not `models.providers` config): every
usable (connector, model) pair the kernel reports
(`GET /infer/v1/models/usable`, `ima-jin/imajin-ai#2201`) shows up as
`imajin/<id>`, named `<id> (via <connector>)`, with zero hand-edited
provider config.

**Cost metadata (imajin-ai#3329):** discovery projects
`data[].imajin.pricing.inputPer1M` / `outputPer1M` directly to runtime
`cost.input` / `cost.output`, in USD per 1,000,000 tokens. The kernel catalog
is the only price source; `data[].imajin.connector` remains routing metadata.
Only finite, non-negative numeric rates are accepted, independently per field.
Missing or malformed rates keep zero-cost behavior, meaning unpriced, not free.
The kernel supplies no cache rates, so `cacheRead` and `cacheWrite` stay `0`
(unpriced); the plugin invents neither cache prices nor a fallback price table.

**Two URLs, two jobs**:

- *Discovery* (the catalog) goes straight to the **kernel**:
  `GET <nodeUrl>/infer/v1/models/usable`, authenticated with the plugin's
  calling agent's signed app JWT and configured `X-Acting-As`.
  Needs `nodeUrl` and that agent's sealed map identity; missing or rejected
  identity fails closed. (The kernel's bare
  `/infer/v1/models` is the Anthropic model-catalog passthrough — a different
  shape — so it is deliberately not used; override with
  `modelDiscovery.modelsPath` if that ever moves.)
- *Completions* go through the local passthrough proxy —
  `plugins.entries.imajin.config.inferProxyBaseUrl` (default
  `http://127.0.0.1:8787/openai/v1`) is the `baseUrl` every discovered model is
  registered with, and `GET /healthz` at the proxy root is probed by
  `imajin_status`. There is no user credential to configure.

**Live discovery + refresh (#55)**: discovery runs (1) at plugin start
(the map runtime's `imajin-ws` service), (2) every
`modelDiscovery.refreshIntervalMs` (default **5 minutes**, floor 10 s, `0`
disables the periodic run), (3) immediately on a kernel notification whose
scope is `connector.credential.sealed`, `connector.credential.unsealed`, or
`connector.models.changed` (`IMAJIN_CATALOG_INVALIDATION_SCOPES`,
`src/imajin-provider.ts` — confirmed against `ima-jin/imajin-ai#2219`) arriving
over the plugin's existing WS connection, and (4) lazily when OpenClaw asks for
the catalog and the 60 s cache has expired. A model added kernel-side therefore
appears in the gateway without a config edit.

Previously the cache was purely lazy — nothing fetched until OpenClaw happened
to ask — so `imajin_status` showed `lastDiscovery.outcome: "never"` forever,
and the only URL it could have tried was the proxy's `/openai/v1/models`
(404, `imajin-ai#2453`) with no auth.

**Failure behaviour (#273)**: discovery never crashes plugin start and retains the
last-good catalog for diagnostics. During transport failures/timeouts or HTTP
5xx, routing and run admission use that agent's last-good catalog only while
its age is less than `plugins.entries.imajin.config.modelDiscovery.maxStaleMs`
(default **1800000 ms / 30 minutes**; `0` disables fallback). Failed attempts
never extend that window. No catalog is borrowed across agents, signer
generations, or acting-as selectors; inference authentication is unchanged.
Successful empty lists are authoritative, not fallback candidates.

Catalog-never-loaded, approval-revoked-or-refused (including HTTP 401/403),
and transport-unavailable-stale-window-expired refusals are distinguished in
the visible run-block notice. Other 4xx, malformed responses and configuration
failures also fail closed. A subsequent timeout cannot erase an explicit
refusal: a successful discovery is required to recover. Live model policy is
still checked for the selected kernel pick; no direct-provider fallback or
automatic policy write is introduced. A blocked run's notice includes the
submitted unsent text so it can be recovered and resubmitted; the gate runs
before reply generation and does not silently discard it or auto-retry a
revoked approval.

On failure,
`lastDiscovery` records the failure, and it is logged **once per distinct
failure** (plus one line on recovery). An empty but well-formed list is
authoritative (e.g. the last connector was unsealed) and empties the catalog.
Outcomes:

- `ok` / `empty` — kernel answered with a list (`modelCount` > 0 / 0)
- `unreachable` — kernel did not answer (connection refused, DNS, 5 s timeout,
  or 502/503/504 from a front proxy)
- `route-error` — kernel answered non-2xx (e.g. 404, 500); `httpStatus` is set
- `auth-error` — 401/403, or the DID login/keypair failed
- `malformed` — 2xx but not an OpenAI list
- `unconfigured` — no `nodeUrl` or resolved calling-agent map identity

**The allow-list step (one-time)**: OpenClaw's own
`agents.defaults.modelPolicy.allow` accepts trailing prefix wildcards
(confirmed directly against OpenClaw's docs/schema — not guessed), so the
supported one-time operator setting is simply:

```json5
{
  agents: {
    defaults: {
      modelPolicy: { allow: ["imajin/*" /* , ...your other allowed models */] },
    },
  },
}
```

This plugin never writes that config automatically — it is a one-time
manual step, exactly like adding any other provider to an existing
allowlist. If you omit `modelPolicy.allow` entirely (or leave it `[]`),
OpenClaw's own default is "allow any configured model", so `imajin/*`
models are already selectable with no allow-list edit at all.

**Operator-approved live allow-list (`imajin-catalog`, opt-in, #105)**:
add `"imajin-catalog"` to the existing `approvals.sources` bridge configuration.
For restrictive policies, each catalog refresh is reconciled within the source's
15-second poll. One card in **/jin → Operator approvals** lists exact `add` and
`remove` refs. Approving applies exactly that delta through Gateway
`config.get`/`config.patch`; no shell or manual per-model config edit is needed.
Discovery, polling, rejection and failed discovery never write policy.

Dropped `imajin/*` refs require the same approval before removal. The source
only reconciles exact `imajin/*` refs; the legacy `imajin-openai` /
`imajin-xai` providers and their retirement-card lane have been removed
(imajin-ai#3329). Leftover legacy allow-list refs and provider blocks require
operator cleanup, not catalog approval. Wildcards, aliases, other providers,
provider blocks and explicit agent/session models are untouched by this source.
The same card can propose the inherited-default migration described below (#106).

Unchanged or reordered catalogs do not duplicate cards. Pending identities and
Ignore decisions survive restarts in the existing private bridge state;
changed deltas require fresh consent. Approval checks the current delta again
and uses Gateway `baseHash` to reject concurrent config edits. If removing the
last entry would produce `[]`, the card explicitly warns that OpenClaw treats
that as **allow any configured model**, not deny-all; reject to keep the
restriction. An omitted/empty policy or covering wildcard already allows the
live models and needs no addition card.

This opt-in source uses its own loopback **`operator.admin`** connection,
required by Gateway config RPCs; no other connection is widened. The host's
existing Gateway auth (or the existing override) must authorize that scope.
Catalog decisions always require the operator's registered-key countersignature,
even when the legacy `approvals.requireOperatorCountersignature` flag is false.
Missing permission/signature fails closed; there is no file-edit fallback.
### Follow the kernel connector pick (#106)

Enable the existing `imajin-catalog` approval source, then approve its single
card on **/jin → Operator approvals**. In addition to any allow-list delta,
`detail.defaultChange` shows the old default and the proposed
`agents.defaults.model = { primary: "imajin/default", fallbacks: [] }`.
The old direct default, if it is an exact non-kernel provider/model ref, is
retained as `modelDiscovery.breakGlassModel` (historical reference only,
ignored for automatic routing since #150). No direct ref is invented for
implicit host defaults.
Ordinary fallback ladders are cleared in this same approved, base-hash-guarded
patch: auth, billing and model errors must not automatically spend directly.
Ignore leaves config unchanged; changed before-state requires fresh approval.

After this one-time consent, **no gateway config edit** accompanies a picker
change. At the next discovery refresh, `imajin/default` resolves to the first
servable row with **boolean** `imajin.picked: true`, preserving the kernel's
connector-resolution order (first sealed/granted connector wins when multiple
cards are picked). It never guesses from an unmarked catalog row.
Select `imajin/<id>` in a session to pin that exact model, even if it equals
the current default; refreshes never rewrite that session. Explicit agent
model settings and deliberate wake/decision pins also stay unchanged.

For a floating-default turn, the pre-model hook probes the passthrough's
`/healthz` and refreshes stale transport-failed discovery. It never switches
to a direct provider, even during an outage (#150). The selected Imajin model
still needs live model policy and calling-agent signing; missing pick/policy
blocks admission and an unavailable inference transport fails the request.
There is no inference replay after partial output. Discovery working does
not prove completions are healthy.

`imajin_status.defaultRouting` reports `selector`, `pickedModel`,
`fallbackCount`, `lastReason` and `lastFallbackAt`. The latter three retain
their shape but are always `0`, `null`, `null` now that automatic direct
fallback is disabled (#150).
The existing `healthz.body` separately exposes the passthrough's own counters.
No credential or raw upstream error is included in the routing reason.

**Doctor/status** (`imajin_status` tool): reports the discovered catalog as
`imajin/<id>` refs, `lastDiscovery` `{ fetchedAt, outcome, modelCount, error?,
httpStatus?, lastGoodAt }`, the kernel `discovery` URL + refresh interval, and a
fresh probe of the proxy's `GET /healthz` body. `allowList.configured` reports
the configured refs (including legacy entries); `allowList.allowListed` and
`allowList.discoveredButNotAllowed` partition the discovered catalog using
OpenClaw's exact/wildcard/empty-policy semantics. All three are `null` if
live config cannot be read, rather than implying permission. Healthy looks like:

```json
{ "lastDiscovery": { "outcome": "ok", "modelCount": 3, "fetchedAt": "..." },
  "catalog": [{ "ref": "imajin/grok-4", "connector": "xai" }, ...] }
```

**Retired static providers — operator cleanup (imajin-ai#3329)**:
`imajin-openai` and `imajin-xai` are no longer registered or supported.
After replacement `imajin/*` refs are allowed, repoint any lanes/fallbacks
still using legacy refs, then remove those refs from the gateway allowlist and
remove `models.providers.imajin-openai` / `models.providers.imajin-xai`.
Jin owns this post-merge gateway config cleanup; no retirement card is generated.
The plugin does not automatically remove leftover legacy configuration.

Note completions still depend on the kernel passthrough proxy being healthy
(`imajin-ai#2453`); discovery working does not by itself prove completions do.

## Channel speaker receipts (#156)

In agent-map mode, an org-assigned bot records the speaker during the host's
`inbound_claim` hook, before provider dispatch. This requires the ingress
`agentId` (or canonical `agent:<id>:` session key), `senderId`, channel and
per-turn `runId` supplied by OpenClaw (contract verified with 2026.10.9).
Group lookup uses the individual sender, never the group/conversation id,
display name, username or message content.

The plugin calls `POST /auth/api/channel-link/speaker` with
`{channel, channelUid}` using the bot's own per-agent inference app+JWT and
`x-acting-as: <configured org DID>`. This supersedes the original app-auth
`/auth/api/channel-link/resolve` proposal under the issue's 20:42 ruling and
uses the merged kernel implementation in ima-jin/imajin-ai PR #3290.
Telegram, WhatsApp and Signal are supported by that kernel route.

`createChannelSpeakerResolver` in `src/channel-speaker.ts` exposes an immutable
per-invocation `SpeakerResolution`: `status`, `did`, `account`, `admitted`
and `reason`. Resolution is distinct from admission: a linked non-member has
a resolved DID and `admitted:false`. No link, invalid input, timeout, invalid
response or unavailable auth produces `status:"unresolved"` with a bounded
reason code, never raw error text. There is no speaker or admission cache;
unlinking/removing membership is reflected on the next call. The route has
a five-second deadline (credential mint uses the existing bounded auth path).

At ingress the bot signs and posts a `loop.progress` record to `/api/loops`.
Its `payload.speaker` is the resolution above, `payload.refs.runId` identifies
the exact host turn, `publisherDid` is the bot, and `principal` is its configured
org. The session key is hashed into the loop id, never published. The speaker
is part of the signed payload, not a query to `/api/loops/receipts`. The bot
needs the existing `loops:publish` authority for that org. This observation
records receipt of the inbound turn, not completion of the model turn.
Recording is independent of the optional gateway inventory publisher and
`loops.enabled`; ingest rejection is logged value-free without a retry or an
admission decision. A host without a turn id logs a missing-record warning
rather than fabricating correlation or reusing another turn's speaker.

No speaker is threaded into provider dispatch, tools, MCP or later turns.
Agent-map tool requests use `X-Acting-As` (including multipart calls);
legacy top-level client authority is retired. Cron, heartbeat and
wake turns have no inbound speaker record. All speaker data stays in the
ingress invocation and its signed history entry, including concurrent turns
in the same group/session. Shutdown aborts pending lookup/publication.

Org-bot admission is enforced separately at the global `before_dispatch` hook:
only the kernel's `admitted:true` answer continues; a denied/unlinked sender or
unavailable check receives a static refusal before model dispatch and billing.
Telegram allowlists are only early spam filters, never a second member list.
See [Org-bot channel admission](docs/org-channel-admission.md) for the exact
Artifact group binding, account policy, member **Approve** flow and Imajin chat
follow-up. Important host limitation: published OpenClaw 2026.10.9 invokes
`inbound_claim` only for plugin-owned conversations; ordinary agent bindings
use `before_dispatch`, which lacks `runId`. The existing receipt handler above
is preserved, but run-correlated receipts on ordinary bindings remain a #156
follow-up; this change does not claim to complete that part of the epic.
MCP requesting-agent credentials remain #152; this feature does not claim
to supply the host-owned MCP transport's caller credential.

### Control UI operator admission (#219)

On an org agent, a gateway-authenticated Control UI operator is admitted as the
agent's configured `actAs`, not the signed-in user's personal DID. Tailscale
and trusted-proxy sessions bind to the handshake-validated device ID or,
when no device is exposed, the gateway policy's verified identity. They do
not need a device-token identity. Synthetic, agent-runtime and tool-caller
clients remain refused, and live gateway authority is rechecked before admission
and receipt publication. Caller-supplied auth, sender labels and session names
never establish operator authority.

Hosts without the request-scoped SDK export, or identity-authenticated sessions
exposing neither a validated device nor a verified policy identity, fail closed.
For those sessions, use the gateway's supported token-authenticated Control UI
over an SSH tunnel to its loopback listener; supply credentials only through the
existing approved secret-loading/UI path, never command arguments, logs or
plugin configuration. A host without the SDK export must be upgraded even for
token authentication. See [the admission contract](docs/org-channel-admission.md#control-ui-webchat-the-authenticated-operator-is-the-box-owner)
for the inspected host versions and evidence boundaries.

## Kernel MCP tools (#50)
**Agent-mode cutover warning (#150 / #152):** status probes now authenticate
as the requesting agent; **OpenClaw's actual MCP tool path remains blocked**.
The model-provider signing hook cannot authenticate that separate MCP client.
Do not add a shared token/header or use host-static as an agent-call workaround.
`mcp.agentModeReady` is explicitly `false`, even if the probe succeeds.

For a resolved `agents.<id>` identity, `imajin_status` obtains the MCP resource
audience and scope vocabulary from the configured kernel's
`/.well-known/oauth-protected-resource`. It signs the app-token challenge
with that agent's sealed signer, sends `appDid = principalDid = agent DID`
and the resource `aud` to `/auth/api/apps/token`, and omits `scope` narrowing
so the kernel returns only that agent's approved scopes. The token must carry
at least one advertised MCP scope; an inference-only token is refused.
The token's subject stays the agent, including when acting as an org.
Only the agent's configured `actAs` is sent as `x-acting-as`.

Credentials stay in a per-agent, in-memory cache, separate from inference.
A typed `401 invalid_agent_credential` refreshes only that caller once;
403, untyped 401 and other refusals do not trigger refresh or fallback.
Redirects are refused. Missing/invalid caller identity, unresolved signers,
wrong token audience/subject/scopes and legacy shared-key configuration fail
closed; no credential-free probe is attempted. Probe failures contain no raw
token-endpoint, transport or upstream error text.

### Host SDK blocker: actual tool authentication (#152)
Verified against the unchanged OpenClaw source at
`e51939defcee395b2edbc47bdae6a8765c5c1641`:
- `src/plugins/types.mcp-connection.ts:8-16` exposes only
  `requesterSenderId`, `agentAccountId` (channel account) and `messageChannel`.
  None is the calling `agentId`; sender identity cannot select an agent signer.
- `src/agents/mcp-connection-resolver.ts:214-238` constructs exactly that
  context and returns no connections when the sender is absent.
- `src/agents/agent-bundle-mcp-manager-install.ts:290-317` reuses a resolved
  connection within its revalidation window and calls the resolver with those
  same three fields, not a per-request caller or a rejected credential.
- `src/plugins/types.mcp-connection.ts:20-37` returns only URL/headers;
  `src/agents/agent-bundle-mcp-runtime.ts:595-630` handles 404 session expiry
  and timeouts, not a plugin credential-401 refresh callback.

For matching `mcp.servers` declarations the plugin installs a resolver that
explicitly refuses the unsupported caller binding; it never guesses from
sender/channel names or mutable global turn state. On older SDKs without the
resolver API it refuses plugin registration; those hosts cannot enforce
the plugin's guard on their independent MCP client and must not enable the
matching MCP server. It does not write config. No upstream issue was filed.
The required SDK seam must supply trusted calling-agent context and an
ephemeral per-request auth/credential-rejection callback.
Registration changes require plugin reload so newly declared matching servers
also receive the guard.

**Verification still required:** two live agents must each call an actual
kernel MCP tool and the status probe against dev, with kernel log evidence of
their own DID and configured selector. Probe tests are not that proof.
The documented dev host was unreachable over SSH during this run.

The kernel's MCP tools (`google_gmail_*`, `google_calendar_*`, `google_drive_*`,
`google_meet_*`, …) reach the agent as ordinary OpenClaw tools through the
local passthrough's `/mcp` (`ima-jin/imajin-ai#2368`, loopback `:8787`).
In agent mode the passthrough forwards the caller's credential unchanged.
**No JWT belongs in `openclaw.json`.** The kernel never calls into the gateway:
OpenClaw's MCP client calls the passthrough, which calls the kernel.

**Historical registration reference — not an agent-mode enablement step
until the SDK blocker above is addressed** (no headers, send/write tools excluded):

```bash
openclaw mcp add imajin --url http://127.0.0.1:8787/mcp --transport streamable-http --exclude 'google_*_send*,google_*_create*,google_*_update*,google_*_delete*,google_*_trash*,google_*_untrash*,google_*_modify*,google_*_move*,google_*_copy*,google_*_share*,google_*_insert*,google_*_patch*,google_*_draft*,google_*_reply*,google_*_forward*,google_*_archive*,google_*_label*,google_*_upload*,google_*_import*,google_*_append*,google_*_set*,google_*_add*,google_*_remove*,google_*_cancel*,google_*_accept*,google_*_decline*,google_*_watch*,google_*_stop*,google_*_write*'
openclaw mcp doctor imajin --probe
```

The `--exclude` globs (`GATED_TOOL_EXCLUDE_GLOBS` in `src/kernel-mcp.ts`, derived
from the write verbs the plugin gates) make send/write tools opt-in at
registration time: `google_gmail_send`, `google_calendar_create_event` and
`google_gmail_watch` never reach the agent until you enable them. **To enable a
send tool, remove its glob or exact name from `exclude`** (e.g. drop
`google_*_send*`). Equivalent config: `mcp.servers.imajin = { url:
"http://127.0.0.1:8787/mcp", transport: "streamable-http", toolFilter: { exclude:
[ … the globs above … ] } }`. The plugin does not write MCP Gateway config; that check is read-only, so `imajin_status` can
tell you when the entry is missing. The passthrough also needs an `mcp` route
in its `INFER_PROXY_ROUTES_CONFIG` (see its README); without one `/mcp` answers
`422 no_route_configured`, which status reports as `outcome: not-configured`.

**`imajin_status` → `mcp` block** (next to the model catalog): `reachable`,
`outcome` (`ok | unreachable | not-configured | auth-error | route-error |
malformed`), `toolCount`, `googleToolCount`, `registration` (is an
`mcp.servers` entry pointing at the URL, enabled, `streamable-http`, and — as a
warning — whether it sets `headers`; values are never read), `allowlist`, and
`warnings`, `agentModeReady: false`, and `toolPathBlocker`. The probe is
`initialize` + `notifications/initialized` + `tools/list`, authenticated as
the caller; it never calls a tool.

**Tool allowlist guidance.** Read tools (`google_gmail_list_threads`,
`google_gmail_get_message`, `google_calendar_list_events`,
`google_calendar_free_busy`, `google_drive_*` reads, `google_meet_list_*`) are
meant to be on by default when the attestation carries the matching read scope
(e.g. `google:gmail:read`; the kernel enforces scope per tool call). Send/write
tools — today `google_gmail_send`, `google_calendar_create_event`, and
`google_gmail_watch` (arms a push subscription) — must be an explicit operator
enable. OpenClaw's `mcp.servers.<name>.toolFilter` is the control, and
`imajin_status` computes `allowlist.suggestedToolFilter` for you (a default-deny
`include` list of every discovered tool except the gated ones; unrecognised
`google_*` verbs count as gated). Paste it into the entry:

```json5
mcp: { servers: { imajin: {
  url: "http://127.0.0.1:8787/mcp",
  transport: "streamable-http",
  toolFilter: { include: ["google_gmail_list_threads", "google_gmail_get_message", /* … */] },
} } }
```

Keep this as the stricter, exact-name follow-up to the `--exclude` registration:
the exclude globs only match recognised write verbs and cannot deny an
unrecognised new one, whereas the `include` list denies everything it does not
name. Without any `toolFilter` (e.g. an entry registered without `--exclude`)
every tool the kernel lists is exposed, and status warns
(`allowlist.gatedToolsExposed`). To enable a send tool deliberately, remove its
glob or name from `exclude` (or add its name to `include`). Re-run `imajin_status` after the kernel ships new tools: an
exact-name allowlist never auto-enables them.

The historical #50 host-static/proxy app identity design is unchanged.
It is not used as a fallback for caller-bound probes or host tool calls.

## Roadmap

- [ ] Memory corpus supplement — agent's attestation chain as searchable memory
- [ ] Entity context hook — auto-decorate prompts with Imajin identity context
- [x] Background service — persistent node connection, auth refresh (#1904)
- [ ] Webhook receiver — push Imajin events (messages, transactions) into agent sessions
- [ ] Chat bridge — send/receive messages as a DID via Imajin chat
- [x] Approval bridge — route OpenClaw gateway approvals to /jin, resolve from signed decisions (#1816)
- [x] Ack-confirmed delivery, dedup, and persisted pending wakes (#26)
- [x] Gateway approvals bridge — publish staged Gateway proposals to the kernel and apply signed decisions from /jin (#24)
- [x] Generic source-adapter bridge + Skill Workshop source (#33)
- [x] Imajin OpenClaw model provider — live catalog from the kernel passthrough, WS-driven refresh, allow-list via operator approval (#36)
- [x] gateway-exec source — forward OpenClaw host-exec approvals to /jin, resolve allow-once/deny (#38)
- [x] `imajin_vault` — owner→agent credential handoff via delegation grant, values kept out of model context (#40, kernel half ima-jin/imajin-ai#2231); see `docs/vault-handoff.md`
- [x] `approvals.skillWorkshop.operatorScopes` — scope-parameterized loopback Gateway client for the skill-workshop source, fixing #35's `FORBIDDEN: missing scope` on strict/token-mode gateways
- [x] Operator countersignature verification — `operator.approval.decided` is verified directly against the operator DID's own key, not just the kernel's witness signature (#44, kernel half `ima-jin/imajin-ai#2082`/`#2158`)
- [x] `operator:approvals` preflight, loud degraded mode, and `operator.approval.decided` catch-up on every WS (re)connect (#53)
- [x] Kernel MCP tools (google_*, calendar, drive) via the local passthrough `/mcp` — registration one-liner, `imajin_status` MCP reachability + tool count, send/write allowlist guidance (#50, proxy half `ima-jin/imajin-ai#2368`)

### Approval bridge (#1816)

When `approvalBridge.pinnedApproverPublicKeyHex` is configured with a resolved
sealed `gatewayAgent` identity, the plugin can act as a signed bridge between OpenClaw gateway
approvals (exec elevation, Skill Workshop proposals) and a human approver on /jin:

- **Request leg** (`ApprovalBridge.publishRequest`, `src/approval-bridge.ts`): signs
  `{ requestId, kind, summary, requesterDid, expiresAt }` as this agent's DID and
  publishes it as an `openclaw.approval.requested` bus event over the plugin's
  existing authenticated WS (`ImajinWsService.send`).
- **Decision leg**: an inbound `approval.decision` WS frame is verified — in this
  order — against (a) the pinned approver's Ed25519 public key, (b) the *signed*
  request id (not just the frame's outer routing field), and (c) the original
  request's expiry. Only then is `resolveApprovalOverGateway`
  (`openclaw/plugin-sdk/approval-gateway-runtime`) called to resolve the gateway's
  pending approval (`approve` → `allow-once`, `reject` → `deny`). Expired,
  mismatched, or unsigned decisions are rejected and logged, never resolved.
- **Trust model**: the authenticated WS session (channel-trust) is never sufficient
  on its own to resolve an approval — every decision must carry the approver's
  signature. Standing/auto-approval (`allow-always`) is intentionally unreachable
  from this bridge; that is a separate delegation-grant feature.
- **Known gap**: nothing yet calls `publishRequest` automatically. OpenClaw has no
  generic, non-channel plugin hook for "a new exec/plugin approval was raised" —
  the supported path is registering as a full `ChannelPlugin` with an
  `approvalCapability.nativeRuntime`, a separate full-channel integration.

### Gateway approvals bridge (#24, generalized by #33)

Plugin half of `ima-jin/imajin-ai#2059` (kernel half merged in imajin-ai PR
#2078), generalized into a source-adapter model by #33 (companion kernel
issue `ima-jin/imajin-ai#2152`). When a source (OpenClaw system-agent, or
Skill Workshop) stages a proposal awaiting the operator's decision, this
bridge carries that decision to and from /jin without ever bypassing that
source's own backing store. See `docs/approvals-bridge.md` for sequence
diagrams, including the generic leg.

**Sources** (`approvals.sources`; `system-agent` + `skill-workshop` default on, `gateway-exec` is opt-in ONLY — see "gateway-exec source" below):

| Source | File | Backing store | Decision labels |
| --- | --- | --- | --- |
| `system-agent` | `src/sources/system-agent.ts` | OpenClaw Gateway `openclaw.approval.*` / `approval.resolve` | Approve / Deny (default) |
| `skill-workshop` | `src/sources/skill-workshop.ts` | Gateway `skills.proposals.*` | Apply / Reject |
| `gateway-exec` | `src/sources/gateway-exec.ts` | OpenClaw Gateway `exec.approval.*` | Allow once / Deny (never Always) |

**What it does, per source**

1. Each `ApprovalSource` (`src/sources/types.ts`) observes its own pending
   items via `list()` (startup reconcile, so an item staged while the
   plugin was down is not missed) and `subscribe()` (live discovery).
   `system-agent` opens the plugin's OWN loopback OpenClaw Gateway operator
   connection, scoped `operator.approvals` only, via
   `openclaw/plugin-sdk/gateway-runtime`'s `createOperatorApprovalsGatewayClient`
   (the same helper the OpenClaw CLI's own `openclaw approvals` tooling
   uses) and listens for `openclaw.approval.requested`. `skill-workshop`
   uses that same connection-bootstrap helper BY DEFAULT, or the #35
   scoped one when `approvals.skillWorkshop.operatorScopes` is set (see
   below), and polls `skills.proposals.list` on an interval — there is no
   SDK-exposed "a new proposal appeared" push event; `skills.proposals.
   events.list` is real but scoped to one already-known proposal's own
   revision history, not a discovery feed.
2. The bridge signs and publishes one `operator.approval.requested` kernel
   notification per pending item, tagged with that source's id and a
   namespaced `kind` (`"system-agent:restart"`, `"skill-workshop:update"`,
   `"gateway-exec:command"`, etc. — #2152's open kind/source vocabulary).
   `detail` is ALWAYS present
   (#2084): each source's own native anti-tamper pin rides inside it as
   `detail.sourceRevision`, alongside whatever per-kind fields the source
   adds — Skill Workshop's `{skillName, kind, scan, description,
   diffSummary}` — so the operator-facing card is fully covered by
   `contentHash` (see "The trust chain" below for the exact digest).
3. Subscribes on the plugin's EXISTING kernel WebSocket
   (`src/ws-service.ts`) for the resulting `operator.approval.decided` bus
   event (delivered via the kernel's #1884 grant-bound event-subscription
   fan-out — the agent's own DID needs an active delegation grant for the
   `operator:approvals` capability on the kernel side; the bridge checks
   this at startup, every five minutes, before stale publishes, and on every reconnect and fails loudly when it is
   missing, and replays anything the socket missed — see "Approvals grant
   preflight, degraded mode, and catch-up (#53)" below; also "Live check
   before enabling"). Before ever touching a source, it verifies the
   event's `issuer` and `decidedBy` equal the configured
   `approvals.operatorDid` exactly and its `subject` (the addressee of one
   per-recipient copy) is the operator DID or this agent's own DID, then
   (#2084) checks the decided event's
   own `contentHash` matches what was staged, then (#44) verifies the
   operator's own `operatorSignature` — see "Operator countersignature"
   below — then refetches that source's CURRENT state
   (`ApprovalSource.getCurrent`), and recomputes the digest from the
   current `sourceRevision` + `detail` to confirm it STILL matches.
   Only when every check passes does it call
   `source.resolve(id, decision, sourceRevision)` — for `system-agent`
   that maps `approve → allow-once`, `reject`/`deny → deny`; for
   `skill-workshop` that calls `skills.proposals.apply`/`reject` with the
   matching `expectedRevisionHash` (the Gateway itself then fails closed on
   a stale hash). A mismatch publishes a best-effort kernel notice and
   either leaves the stale entry tracked (`system-agent`, exact #24
   behaviour) or evicts + immediately re-lists that one source so the
   operator sees a fresh card (`skill-workshop`, #33's "revision drift →
   no apply + re-stage").

### Approvals grant preflight, degraded mode, and catch-up (#53)

The kernel pushes `operator.approval.decided` over the agent's WebSocket
ONLY to DIDs whose ACTIVE delegation grant carries the `operator:approvals`
capability (`packages/bus/src/subscriptions.ts` / `packages/auth/src/grant-scopes.ts`
in `ima-jin/imajin-ai`). Without it the kernel pushes nothing and raises no
error: the /jin card sat at "approved — pending apply" forever. The plugin
cannot self-grant this (the grant is the owner's to author, not the
kernel's to auto-grant), so it now:

1. **Preflights** the capability — once at bridge startup (before the first
   reconcile publishes any card) and again after the kernel's auth-ok on
   EVERY WS (re)connect, every five minutes while connected, and before a
   publish if the previous check is at least five minutes old. It reads the agent's own effective entitlement
   from `GET /auth/api/events/subscriptions/catchup` (as the agent itself,
   never through `actAs`): `entitledEventTypes` contains
   `operator.approval.decided` exactly when an active grant carries
   `operator:approvals`. No new kernel endpoint is used.
2. **Fails loud**, once, when it is missing: a single ERROR log naming the
   agent DID, the missing capability, and the exact grant the owner must
   author —
   `POST /auth/api/grants {"agentDid":"<agent>","capabilities":["operator:approvals"],"audience":{"type":"dids","values":["<operatorDid>","<agent>"]}}`
   (or `PUT /auth/api/grants/{grantId}/capabilities/operator:approvals` on an
   existing active grant). The audience must allow both the operator DID and
   the agent DID: the kernel publishes each decision once per recipient.
   The bridge is marked **degraded** and, for every proposal it publishes
   while degraded, logs and sends (via `wsNotifications.directSend`, Telegram
   by default) `⚠ bridge cannot apply: agent lacks operator:approvals …`.
   Warnings use the in-process channel outbound adapter (never the CLI),
   deduped across publish attempts and boots. The signed request also carries
   `detail.bridge = {degraded:true, reason, fix:"/auth/agents"}`. This marker
   remains pinned to the original card during decision-time hash checks;
   recovery never silently rewrites what the operator signed.
   An inconclusive check (kernel unreachable) is NOT treated as degraded and
   is retried within five minutes.
3. **Catches up** on every (re)connect and periodic check once entitled,
   including immediately after renewal is detected: re-reconciles pending
   source items, then reads `operator.approval.decided` events from the
   kernel's durable `kernel.event_subscription_log` (the same catch-up route)
   since the persisted cursor and applies each through the SAME handler as
   the live WS path — so operator identity, `contentHash` echo, operator
   countersignature, and source-drift checks are identical. Applying an
   already-applied decision is a no-op (the proposal is no longer tracked /
   pending), and a live push racing a replay for the same proposal shares one
   in-flight run. The cursor lives in
   `<stateDir>/approvals-decided-cursor.json` (`wsNotifications.stateDir`,
   default: `imajin-ws-state/` next to `keypairPath`), is scoped to node URL +
   agent DID, only ever advances (never from a live frame — live pushes can
   skip a seq, the durable read cannot), and stops at the first event whose
   handling failed transiently so the next check/reconnect retries it. A missing or
   corrupt cursor file just replays the retention window (safe, idempotent).

The decided event addressed to the agent has `subject` = the agent DID (the
kernel publishes one copy per recipient, `ima-jin/imajin-ai#2337`); the
bridge accepts `subject` ∈ {operator DID, agent DID}, while `issuer`,
`decidedBy`, and the countersignature must still be the operator.

**Known limits**: the entitlement read is not audience-aware, so a grant
that carries `operator:approvals` but whose audience excludes the operator/
agent DID passes the preflight yet still receives nothing (catch-up applies
nothing either). Cards published while degraded keep their original content
after recovery; the grant simply makes them applicable.

**Native expiry and orphan safety (#103).** Both `system-agent` and
`gateway-exec` publish `detail.expiresAt` from the Gateway record's own
`expiresAtMs` (never an invented TTL), so the panel's existing expiry check
disables stale pending cards. An untracked, source-gone, or expired proposal
can never resolve an approval. Boot/reconnect and periodic reconcile compare
persisted proposals against successful source lists; a failed list is not
evidence of deletion. Proposal metadata, terminal local outcomes and successful
warning dedupe are scoped to node + agent + operator in
`<stateDir>/approvals-bridge-state.json`, with ordered atomic writes.

**Kernel gaps verified against live `/spec` (2026-10-20).** No grantee-readable
grant expiry is exposed ([imajin-ai#3018](https://github.com/ima-jin/imajin-ai/issues/3018)),
so T-24h/T-1h warnings cannot be scheduled honestly; startup logs that limitation.
Renew at **/auth/agents → the grant → Renew**; effective entitlement recovers
within five minutes without a Gateway restart. There is no documented signer
expiry/withdrawal route ([imajin-ai#3019](https://github.com/ima-jin/imajin-ai/issues/3019)),
so orphan outcomes are recorded locally as `expired/superseded`, logged and
warned once through Telegram rather than forging an operator decision. The
kernel card cannot yet be terminalized remotely. The current panel also ignores
the generic signed `detail.bridge` marker
([imajin-ai#3020](https://github.com/ima-jin/imajin-ai/issues/3020)); Telegram/log
remain the visible degraded warning until that renderer lands.

### Operator countersignature (#44, `ima-jin/imajin-ai#2082`/`#2158`)

Before #44, this bridge trusted the kernel's own witness signature on the
`operator.approval.decided` WS envelope (`issuer`/`subject`/`decidedBy` ==
`approvals.operatorDid`) as the ONLY authority for a decision. That proves
the kernel *recorded* a decision, never that the operator *actually made*
it — a compromised kernel alone could forge an approval. The kernel now
ships a second, independent signature (`operatorSignature`), produced
client-side on /jin with the operator's OWN key, over
`canonicalize({contentHash, decision, decidedAt, mode?, replyMessage?})`, with
the **bare lowercase hex** hash (the bus event retains `sha256:<hex>`).
This bridge verifies
that signature **directly against the operator DID's registered Ed25519
public key** (resolved via this plugin's EXISTING DID resolver,
`ImajinClient.getIdentity` — `GET /registry/api/identity/:did` — never a
second resolver, and never the kernel's witness signature) before ever
treating a decision as authoritative. This applies uniformly to every
decision, including a withdrawal.

**Who signs what:**

| Field | Who signs it | Who verifies it (this plugin) |
| --- | --- | --- |
| `contentHash` (on the request) | This plugin's agent DID keypair, at publish time | The kernel, at ingest (400 on mismatch) |
| Kernel witness `signature` (on the decided WS envelope) | The kernel's own node key | Channel/identity check only (`issuer`/`subject`/`decidedBy` == `approvals.operatorDid`) — proves the kernel recorded a decision, NOT that the operator made it |
| `operatorSignature.sig` | The operator's own key, client-side on /jin | **This plugin**, directly against the operator DID's current registered public key — never the kernel's witness signature |
| `operatorSignature.keyId` | — (identifies the signer) | Must equal the resolved operator public key exactly; a mismatch is treated identically to an unknown or revoked key |

The fields verified (`contentHash`, `decision`, `decidedAt`) are
reconstructed from THIS bridge's own `tracked.contentHash` — the value it
itself published in the matching `operator.approval.requested` — never a
value read off the wire event, since that is exactly what the operator's
/jin client actually signed over.

**Config knob** (`approvals.requireOperatorCountersignature`, mirrors the
kernel's `OPERATOR_COUNTERSIGN_REQUIRED`): while `false` (default), a
decision with no `operatorSignature` is still applied — unchanged v1
behavior — but any `operatorSignature` that IS supplied is ALWAYS verified,
and a malformed or invalid one is ALWAYS rejected regardless of this flag.
Once `true`, a decision (including a withdrawal) lacking a valid
`operatorSignature` is rejected before it ever reaches a source.

**Rollout order** (do this before flipping anything):

1. The kernel ships `operatorSignature` on every decision already, with its
   own `OPERATOR_COUNTERSIGN_REQUIRED` off — nothing changes for an
   unmigrated plugin (`ima-jin/imajin-ai#2158`).
2. This plugin (#44) verifies `operatorSignature` against the operator
   DID's public key on every decision it receives — live, regardless of
   either flag.
3. Once #44 is confirmed live and verifying correctly, set
   `approvals.requireOperatorCountersignature: true` in this plugin's own
   config, AND have the operator set `OPERATOR_COUNTERSIGN_REQUIRED=true`
   on their kernel node (defense in depth — this plugin's own verification
   never depends on that kernel flag being on).

**Known gap**: there is no kernel route today that surfaces the kernel
node's own `OPERATOR_COUNTERSIGN_REQUIRED` value, so
`approvals.requireOperatorCountersignature` cannot "discover" and mirror it
automatically — each side is set independently.

**Fixed in #35 (interim, config-gated)**: the plugin SDK's only exported
loopback-operator-connection factory (`createOperatorApprovalsGatewayClient`)
declares `scopes: ["operator.approvals"]`; `skills.proposals.list` needs
`operator.read` and `skills.proposals.apply`/`reject` need `operator.admin`.
On a Gateway that enforces per-connection scope checks strictly (token-mode
auth), the `skill-workshop` source's connection through that factory can
never satisfy those RPCs — every poll failed closed with `FORBIDDEN:
missing scope: operator.read`, logged and swallowed on every single poll.

Set `approvals.skillWorkshop.operatorScopes` to grant this source's own
loopback connection the scopes it actually needs instead:

```json5
{
  plugins: {
    entries: {
      imajin: {
        config: {
          approvals: {
            enabled: true,
            operatorDid: "did:imajin:operator",
            skillWorkshop: {
              operatorScopes: ["operator.read", "operator.admin"],
            },
          },
        },
      },
    },
  },
}
```

`operatorScopes` defaults to `["operator.read", "operator.admin"]` when
omitted or `[]` (#53; it used to default to `[]`, which left the source
failing every poll on token-mode gateways) — startup logs the defaulted
scopes once. To opt out of the broader authority, set
`["operator.approvals"]` (the SDK factory's own scope). Only `operator.read`, `operator.admin`,
`operator.approvals`, and `operator.write` are accepted; an unrecognized
entry fails plugin startup with a clear error rather than silently opening
a connection the Gateway will reject anyway (`src/gateway-operator-
client.ts`'s `assertKnownOperatorGatewayScopes`). When set, the source opens
its Gateway connection via `createOperatorGatewayClient` (`src/gateway-
operator-client.ts`) instead of the SDK factory — see that file's module
doc for exactly how it builds the connection and how it differs from the
SDK's own factory (loopback-only, no operator-approval-runtime-token
shortcut). A missing-scope RPC error is now logged exactly ONCE (not once
per poll) with a pointer back at this config key, and the poll backs off
rather than repeating the same doomed request every interval.

**Authority**: `operator.admin` on this connection lets the plugin itself
apply/reject Skill Workshop proposals — this is the intended authority,
not scope creep: this bridge IS the component that applies a proposal once
the operator approves it on /jin (see "What it does, per source" above and
`docs/approvals-bridge.md`'s trust chain). The scope is confined to this
one loopback connection, granted by default only to the `skill-workshop`
source (#53) or as configured, and never includes the unrelated `operator.questions`/`operator.pairing`/
`operator.talk`/`operator.talk.secrets` scopes the real Gateway also
supports.

**Removal plan**: this is an interim fix pending an upstream, scope-
parameterized loopback-connection factory in the OpenClaw plugin SDK
(tracked as `openclaw/openclaw#TBD`, filed alongside #35). Once that ships,
`src/gateway-operator-client.ts` should be deleted and every caller should
switch back to the SDK's own factory with the scopes it then accepts.

### gateway-exec source (#38)

Forwards pending OpenClaw **host-exec** approvals (`tools.exec.mode: "ask"`/
`"auto"`, or a per-agent `ask: "on-miss"`/`"always"`) to /jin as kernel
operator-approvals of kind `gateway-exec:command`, and resolves the
operator's decision back through OpenClaw's own `exec.approval.resolve`. It
is a separate `ApprovalSource` (`src/sources/gateway-exec.ts`) driven by the
same generic bridge described above — see that file's module doc for the
full design rationale (why it subscribes to the Gateway's own `exec.
approval.requested` event rather than registering as an `approvals.exec.
targets` forwarded-channel destination, the identity-only `sourceRevision`,
and outcome reporting).

**Opt-in, off by default.** Unlike `system-agent`/`skill-workshop`,
`gateway-exec` is never enabled just because `approvals.enabled: true` and
`approvals.sources` is omitted — it must be listed explicitly:

```json5
{
  plugins: {
    entries: {
      imajin: {
        config: {
          approvals: {
            enabled: true,
            operatorDid: "did:imajin:operator",
            sources: ["system-agent", "skill-workshop", "gateway-exec"],
          },
        },
      },
    },
  },
}
```

#### Required Gateway config for the exec rail (#52)

The plugin can only forward an approval the Gateway actually raises. Beyond
listing `gateway-exec` above, the **Gateway's own** `openclaw.json` needs
host exec that asks:

```json5
// In the OpenClaw GATEWAY's own openclaw.json, not this plugin's config:
{
  tools: {
    exec: {
      host: "gateway", // or "node" — never "sandbox", never "auto" with a sandbox active
      mode: "ask",     // ask-capable baseline; "full"/"allowlist"/unset never ask
    },
  },
}
// Prompt on EVERY command instead (no `mode` equivalent): replace `mode` with
//   security: "full", ask: "always"   (and do not set `mode` alongside them)
```

Why each line matters (per OpenClaw's "Exec tool" / "Exec approvals" docs —
Gateway behaviour this plugin cannot verify from its own process):

- Host approvals are only evaluated for `gateway`/`node` execution. With
  `host: "auto"` and a sandbox runtime active (`agents.defaults.sandbox.mode`
  / `agents.entries.*.sandbox.mode` of `non-main` or `all`), exec stays in the
  sandbox and **no approval is ever raised**, so there is nothing to forward.
- A per-call `ask: "always"` can only *harden* the baseline, and is ignored for
  channel-origin calls (e.g. a Telegram DM) when the effective host ask is
  `off`. With no `tools.exec` block the baseline is `full`/`off`.
- `askFallback: deny` (the ORDERING NOTE below) stays the safe default when no
  approval client is reachable.

**Fail loud, not silent.** At bridge start the plugin logs ONE
`[imajin-approvals-bridge] exec approval rail will not surface ask-gated exec on /jin`
warning if `gateway-exec` is missing from `approvals.sources`, or if the
loaded Gateway config shows a sandbox exec host or an `ask`-less baseline,
with the config above. A malformed `exec.approval.requested` payload is logged
once (key names only, never the command), and a failed source start says
"ask-gated exec will NOT reach /jin". After every loopback Gateway reconnect
the plugin re-lists pending exec approvals (a broadcast raised while the socket
was down is never replayed); the bridge's per-`proposalId` dedup keeps that to
one card.

**Card contract and publish failures (#52).** The kernel rejects a
`gateway-exec:command` card with `400` unless `detail.host`, `cwd`, and `agentId`
are all non-empty strings (`validateExecCommandDetail`,
`ima-jin/imajin-ai`). OpenClaw sends `cwd: null` for an exec with no explicit
workdir and may omit the agent/session binding, which used to be forwarded as
`null` → `400` → the failure was only logged and the exec waited until its own
timeout (SIGTERM, no card). The source now renders any missing field as the
visible marker `unspecified` (never a guessed value; the command is never
altered). Separately, when a `gateway-exec` card still cannot be published
(transient kernel errors — network, 5xx, 408, 429 — are retried at 0.5 s and
2 s; any other 4xx is permanent and not retried), the bridge now **denies the
Gateway approval** (`exec.approval.resolve` → `deny`, so the exec returns a
clean refusal instead of a timeout), logs an ERROR naming the proposal id and
reason, and sends the same notice through `wsNotifications.directSend`. The
command text is never included in that log or notice. Other sources keep the
old log-and-retry-on-next-event behavior.

**Manual repro** (run with the config above, from the main session):

1. Ask the agent to run `exec` with `command: "echo hi"`, `ask: "always"`,
   `timeoutSeconds: 900`.
2. Within seconds `/jin` shows a pending `gateway-exec:command` card with
   `command: echo hi`; the exec stays blocked.
3. `Allow once` runs it (output `hi`); `Deny` returns a clean refusal, not a
   SIGTERM. Gateway log: `published operator.approval.requested for <id>
   (source=gateway-exec, kind=gateway-exec:command)`.
4. No card? Check, in order: the startup warning above, the
   `operator:approvals` preflight error (#53), then `openclaw approvals get`
   for the effective ask policy.

This source relies on OpenClaw's own **approval forwarding to chat/plugin
channels** being reachable in principle (it observes the same underlying
`exec.approval.*` Gateway surface that feature is built on), documented
under "Approval forwarding to chat channels" in OpenClaw's `tools/exec-
approvals-advanced` docs — the `approvals.exec.targets` snippet there is
OpenClaw's OWN config (not this plugin's), shown here for context:

```json5
// In the OpenClaw GATEWAY's own openclaw.json, not this plugin's config:
{
  approvals: {
    exec: {
      enabled: true,
      mode: "session", // "session" | "targets" | "both"
      targets: [{ channel: "telegram", to: "123456789" }],
    },
  },
}
```

**Scope**: like every other source, this one opens the plugin's own loopback
Gateway connection via `createOperatorApprovalsGatewayClient`, which
declares `scopes: ["operator.approvals"]` — the same dedicated,
remote-execution-grade scope OpenClaw's own docs call out as required for
`exec.approval.resolve`/`approval.resolve` ("Minimal scopes for third-party
clients"). No broader scope (e.g. `operator.admin`) is ever requested for
this source.

**ORDERING NOTE**: land this plugin change together with its kernel half
(`ima-jin/imajin-ai#2221`) **before** flipping the Gateway's `ssh` exec
policy from `deny` to `ask` (with `askFallback: deny`). Flipping the policy
first routes approval prompts to the legacy Telegram `/approve` flow this
source is meant to replace, with no /jin card to catch them in the interim.

**Never `allow-always`**: `resolve()` only ever sends `allow-once` or `deny`
to `exec.approval.resolve` — an exhaustive switch over the bridge's generic
`approve`/`reject` decision vocabulary makes any other value (including a
hypothetical `allow-always`) throw rather than reach the Gateway. The
generic bridge itself already drops any kernel-decided value outside
`approve`/`reject`/`withdrawn` before any source is ever touched.

**Outcome reporting retirement (#155):** the shared-credential adapter for
`POST /notify/api/internal/operator-approvals/outcome` is removed and no
finished-exec callback is wired to that internal-only route. The previous
trigger was an unconfirmed best-effort placeholder. A future agent-owned
outcome path needs a caller-scoped kernel contract; no internal credential
is retained to bridge that gap.

**The trust chain**

`plugin-signed request` → `kernel recomputes + verifies contentHash` →
`operator decides on /jin` → `kernel witnesses` → `plugin verifies signer +
hash (twice)` → `Gateway approval store`. Concretely:

- **`contentHash` digest (#2084)**: `"sha256:" + sha256hex(canonicalize({
  proposalId, source, kind, summary, keysTouched, detail}))` — exactly
  those six keys, matching the kernel's OWN recomputation
  (`ima-jin/imajin-ai#2154`), which returns 400 on mismatch. There is no
  top-level `sourceRevision`: each source's native anti-tamper pin rides
  INSIDE `detail` as `detail.sourceRevision`, so `detail` is always present
  and the pin is covered by the hash. The plugin signs the SAME canonical
  object with the agent's existing DID keypair (the same one used for
  challenge-response).
- The kernel does not verify the Ed25519 *signature* in v1 (see
  `ima-jin/imajin-ai#2059`'s "target shape" comment — the human countersign
  step is a follow-up); it DOES verify `contentHash` by recomputing it
  itself and rejecting the request on mismatch, then stores the
  notification and renders the /jin confirm card from the validated
  payload.
- The operator decides on /jin; the kernel signs and publishes
  `operator.approval.decided` (echoing back `contentHash`) with its own
  node key, over the #1884 event-subscription channel this plugin already
  holds an authenticated session on.
- The plugin verifies the decision is kernel-witnessed (delivered over that
  grant-scoped, already-authenticated session) and attributed to exactly
  the configured operator DID, then verifies (a) the decided event's own
  `contentHash` matches what was staged, and (b) a digest recomputed from
  the source's CURRENT state still matches — before ever calling
  `approval.resolve` / `skills.proposals.apply`/`reject`.

**Config keys**: `approvals.enabled`, `approvals.operatorDid`,
`approvals.sources` (optional, defaults to both), `approvals.gatewayToken`
(optional), and the selected agent's operator-approved `notify:send`
service scope — see "Required agent map and migration" above.

**What the Gateway payload did / didn't expose for `keysTouched`**

The Gateway's `SystemAgentApprovalRequestPayload` (`openclaw/src/infra/
system-agent-approvals.ts`) exposes only a human `description` string, a
free-text `title`/`command`, and a `proposalHash` — there is no structured
list of touched config keys. `keysTouched` is therefore always published as
an empty array; the /jin card's `summary` (the Gateway's already-redacted
`description`) is the only human-readable detail carried. `kind` is a
disclosed heuristic over that same free text (`deriveProposalKind`) for the
same reason — the Gateway payload has no structured kind field either.

**What was deliberately left**

- **`operator.approval.mismatch`** is published as a generic kernel
  notification (same `POST /notify/api/send`, scope
  `operator.approval.mismatch`) since no dedicated kernel-side handling for
  this scope exists (it was not part of the merged #2059/PR #2078
  contract). It reaches the operator via the standard notify channels
  (in-app/email) but will not render as a dedicated /jin card — that is
  kernel-side follow-up work, out of scope here.
- A verified `withdrawn` decision uses the source's terminal non-apply
  action: `deny` for system-agent/gateway-exec, `reject` for Skill Workshop.
  The bridge forgets the proposal and unblocks its loop. Sources without a
  cancel analog retain a logged no-op.
- The plugin's own Ed25519 request-*signature* is not yet verified by the
  kernel (see the trust-chain section above — the kernel does verify
  `contentHash` itself, per #2084) — signature verification lands with the
  human-countersign follow-up (`ima-jin/imajin-ai#2059` step 2).

**Live check before enabling**: per the #24 investigation, system-agent
approval records "appear broadly visible" to any `operator.approvals`-scoped
connection, but per-record visibility is filtered by requester/reviewer
binding and this needs a live check against your own Gateway deployment
before relying on it — confirm that the operator-scoped connection this
bridge opens can actually see the specific system-agent records you expect
it to see (and none it shouldn't) before flipping `approvals.enabled: true`
in a shared environment.

### Wake on Warp completion (#18)

When a Warp run completes (or fails), the plugin runs a real agent turn in a
fresh per-batch worker session by default, calling the local
OpenClaw Gateway's `POST /hooks/agent` — a first-class, documented,
upgrade-safe surface (see `docs/automation/webhook.md` in the OpenClaw core
repo). This replaces an earlier bundled-only `scheduleSessionTurn` approach
(#11–#17) that silently never worked for a third-party plugin like this one.

**1. Enable the Gateway's webhook ingress.** In the *Gateway's own*
`openclaw.json` (the operator's config, not this plugin's `config` block):

```json5
{
  hooks: {
    enabled: true,
    token: "${OPENCLAW_HOOKS_TOKEN}", // shared secret; see "Auth" below
    path: "/hooks", // optional, this is the default
    allowedAgentIds: ["main"], // must include wsNotifications.hookAgentId (default "main")
    allowRequestSessionKey: true,
    allowedSessionKeyPrefixes: ["agent:main:warp-events:"], // permit derived keys
  },
}
```

**2. Configure this plugin** with the matching token and the session to wake.

The recommended form (#20) points `hookToken` at the *same* secrets-store
entry the Gateway's own `hooks.token` references, via a SecretRef object —
so the token is stored exactly once, not duplicated between the Gateway's
config and this plugin's config:

```json
{
  "plugins": {
    "entries": {
      "imajin": {
        "hooks": { "allowConversationAccess": true },
        "config": {
          "wsNotifications": {
            "injectScopes": ["warp.run.completed", "warp.run.failed", "warp.run.timeout"],
            "wakeSessionKey": "agent:main:warp-events",
            "sessionPerWake": true,
            "maxWakeTokens": 80000,
            "decisionModel": "anthropic/claude-opus-5-5",
            "wakeReadOnlyLookups": false,
            "reportTo": ["agent:main:telegram:direct:8321865723"],
            "directSend": { "channel": "telegram", "target": "8321865723" },
            "hookToken": { "source": "store", "provider": "default", "id": "OPENCLAW_HOOKS_TOKEN" }
          }
        }
      }
    }
  }
}
```

**Set `plugins.entries.imajin.hooks.allowConversationAccess: true`.** This is
outside the plugin's `config` block. OpenClaw refuses external-plugin
`agent_end` registration without this explicit permission, disabling final-size
and turn-outcome monitoring. `reportTo` is not required for monitoring.
Permit every derived wake prefix and any report destination in
`hooks.allowedSessionKeyPrefixes`; direct persistent hooks require this
allowlist as well as `allowRequestSessionKey: true`. A template or dedicated
agent changes the required prefix and `allowedAgentIds`.

`hookToken` is resolved once (at plugin startup / config reload, never per
request) via the OpenClaw plugin SDK's `openclaw/plugin-sdk/secret-ref-runtime`
(`resolveSecretRefValues`) — the same secret-resolution mechanism the
Gateway itself uses for `hooks.token`. A plain string also still works
unchanged:

```json
"hookToken": "${OPENCLAW_HOOKS_TOKEN}"
```

An explicitly configured SecretRef fails closed: if it cannot resolve, wake
stays disabled and the plugin logs one value-free startup warning. It does
not borrow `IMAJIN_WAKE_HOOK_TOKEN`, throw, or disable the agent's other
features. Plain-string/environment compatibility remains only when no
SecretRef is configured. The token is never logged or echoed.

#### Seal a provisioned wake token with the plugin (#215)

The gateway token and plugin store reference must identify the same sealed entry.

Use the explicit plugin command **before starting/restarting the gateway**:

```bash
openclaw imajin seal-wake --agent main
openclaw config validate
openclaw gateway restart
```

The first command runs locally without a running gateway. It uses the selected
`plugins.entries.imajin.config.agents.main.keypair` sealed SecretRef and the
existing agent challenge-response session, not an external bearer. `--agent`
defaults to `main`; another value selects only that local agent map entry.
Run as the gateway's OS user with the same OpenClaw profile/state-directory
environment; see [wake setup](docs/wake-setup.md) for the complete first-boot
and failure-recovery procedure. Do not use the generated
`seal-wake-hook.mjs` helper or supply `IMAJIN_AGENT_TOKEN`.

Top-level `hooks.token` must be the exact rendered env-template string
`${ID}`, where `ID` equals the selected agent's
`agents.<id>.wsNotifications.hookToken.id`. The plugin's `hookToken` must be
a `{ "source": "store", "provider": "default", "id": "ID" }` reference.
Store IDs use `^[A-Z][A-Z0-9_]*$`, without surrounding whitespace.
Literal gateway tokens, mismatched or malformed templates, non-store plugin
refs, and gateway object refs are refused; core requires a string token.
Do not change the rendered token forms. The command accepts only an HTTPS
`nodeUrl` without URL credentials, query, or fragment. It lists the exact
`openclaw-wake:<agentDid>` purpose under the agent's own session (suppressing
personal/org `actAs`), requires one active, unexpired, unconsumed grant,
fetches it, sends the value directly to the sealed-store subprocess's stdin,
then acknowledges `used` only after a successful store exit. Subprocess
stdout/stderr are discarded; HTTP and provider error bodies never escape.
No config is rewritten and no replacement token is generated.
Failures include a value-free `[imajin-wake] failed at: <stage>` tag:
`config-shape`, `identity-prepare`, `grant-lookup`, `fetch`, `store-write`,
or `ack`. No token, grant delivery, store content, or underlying error is printed.

**3. Validate and restart the Gateway** so both config changes take effect:

```bash
openclaw config validate
openclaw gateway restart
```

**4. Smoke-test the hook directly** before relying on a real Warp completion:

```bash
curl -i http://127.0.0.1:<port>/hooks/agent \
  -H "Authorization: Bearer $HOOK_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: wake-test-001' \
  --data '{"message":"Wake-path test: reply with exactly WAKE_OK","name":"wake-test","agentId":"main","sessionMode":"persistent","sessionKey":"agent:main:warp-events:smoke-test","deliver":true}'
```

A `200` response means admission, not completion. Use a test session beneath
an allowed prefix in the smoke test. A client timeout or a 503 with a `runId`
is ambiguous/queued admission, not permission to issue another wake.
For plugin-dispatched wakes (not this manual smoke test), the independent
completion watchdog alerts through `directSend` if no turn ends; other
admission failures alert on the first failed attempt while retries continue.


#### Live state, bounded work and mandatory disclosure (#82)

Before dispatch, the plugin reads each subject PR with the authenticated `gh`
CLI (`gh pr view`, bounded timeout/output). Install `gh` on the gateway host and
grant its existing identity read access to subject repositories. Set
`githubCliPath` if it is installed outside `/usr/bin/gh`. The preamble
contains state, draft flag, head SHA, mergeability, review decision and CI rollup,
alongside the existing horizon/bridge evidence. **MERGED/CLOSED wins over
mergeable UNKNOWN/null**: terminal subjects receive a one-line directSend
disclosure and are not re-reviewed. Mixed batches retain open or unavailable
subjects; lookup failures are explicitly unavailable, never assumed merged.

The coordinator's tools are restricted to `sessions_spawn`, `sessions_send`, `imajin_wake_report` and
`session_status` (native `message` calls are refused). Review/approve work is delegated through
`sessions_spawn` with `runtime: "subagent"` and the configured `decisionModel`;
the plugin overrides attempted model substitutions. The host must allow that
model and the spawn tool. Missing permission/model availability is a blocker,
not permission to fall back to a cheap decision model. Accepted children are
included in wake completion and guard accounting. One-use plugin tickets
correlate children before their first model call, because the host can emit
`subagent_spawned` after a child has already started. A resolved decision model
that differs from the configured model is stopped and alerted, not accepted
as a cheaper fallback.

**Plugin-owned decision yardstick (#101).** Each delegated task gets a
plugin-resolved grading block for every subject PR, even with script-built
packets. Authenticated, bounded GraphQL reads supply `closingIssuesReferences`,
each issue's whole native `parent` chain (including cross-repository
parents), verbatim OUTCOME and DECISION ruled lines from bodies/comments, and
review history (reviewer, state, commit SHA). Comments follow the body so later
rulings remain visible. An ancestor without OUTCOME is recorded, not fatal;
closed or epic-less terminal parents resolve with the evidence actually found.
If no OUTCOME exists anywhere on the chain, both block and approval marker say
`OUTCOME none on chain`. Ordinary decision reasoning is never invented as a
`DECISION ruled` line. Cycles, depth overflow, incomplete pagination or lookup
failure remain explicitly **UNRESOLVED**, with a safe failing-link reason:
report blocked, never substitute the coordinator's interpretation.

Decision-child approval calls require that exact PR's resolved
block on the child's one-use ticket. Immediately before acting, the plugin
re-reads head/reviews: **any imajin-jin CHANGES_REQUESTED on the current head
stands until a new head lands**, even after a subsequent approval. A changed
head needs a new delegation/grading ticket; old-head change requests do not
veto a freshly graded head. CLI approval bodies and GitHub MCP review bodies
are prefixed with `Graded against: OUTCOME <repo>#<epic> · DECISION <refs> @ <headSha>`
(`none` when there are no DECISION refs; the available non-epic OUTCOME refs
are used if no epic supplies an OUTCOME).

Use a literal `gh pr review <PR-URL> --approve --body 'evidence'`, or an
explicit PR number plus `--repo owner/repo`. Single-quoted bodies support
literal newlines, backticks and `$`; dynamic shell expansion is refused.
GitHub MCP approval/review tools use explicit owner/repo/PR fields.
Opaque body files, environment overrides, shell programs and ambiguous targets
fail with `command not parseable for the merge gate: <hint>`, not a false
missing-block diagnosis. Read-only `gh pr view/diff/checks`, `issue view`, REST
GETs and literal GraphQL queries do not need a grading block. Raw API approvals
are refused in favor of the body-prefixed approval paths.
**No wake path may merge, enqueue or approve-and-merge**, including direct CLI,
MCP and GraphQL mutations, even with a resolved block. These are wake tool-call
guards, not a general-purpose shell sandbox.

**Coordinator authority — option c (Ryan, 2026-10-18 11:08).** The wake
model never approves or merges. `before_tool_call` denies direct review,
approve, merge, enqueue and dispatch tools/actions, including shell commands
and typed plugin actions; this is not only prompt guidance. An open-PR wake
must use a `sessions_spawn` subagent pinned to `decisionModel` for that work.

`wsNotifications.wakeReadOnlyLookups` defaults to **false**, so the default is
delegation/reporting only for every wake. Explicit **true** allows a small
read-only tool/action allowlist only for **no-known-PR** wakes or batches in
which **every run is FAILED**. A mixed batch containing a successful open PR
does not gain lookup permission because another run failed. A known PR whose
live lookup failed is not treated as “no PR.” The switch never enables
decision writes, even for FAILED runs.

Eligible opted-in reads are local `read`, `imajin_status`, Warp
`get_run`/`get_transcript`/`list_runs`, process `poll`/`log`, and narrowly
validated `gh pr/run/issue` read commands. GitHub commands are rewritten to
the trusted `githubCliPath` and accept only allowlisted verbs/flags and simple
arguments: arbitrary executables, shell syntax, API mutations, jq/templates,
and environment overrides are refused. Tool visibility and the runtime
tool-call gate use the same eligibility; unknown tools fail closed.

Three identical tool calls (same tool and recursively key-sorted args) with
unchanged output stop the wake, including interleaved polls. Result comparison
uses only content text, error/isError, and details.exitCode/status; duration,
timestamps, cwd and tokenjuice telemetry are not progress. `process` poll/log
calls whose details.status is `running` are exempt and reset the repeat streak;
normal counting resumes once the command exits. Decision children are instructed
to use one bounded `gh pr checks <n> --watch` call instead of polling CI or
mergeability repeatedly, or report blocked with CI pending for the next wake.

`maxWakeTokens` is a **per-session context ceiling**, not a billed-token budget.
Each session's latest assistant call replaces its context measurement:
input + cacheRead + cacheWrite + output. Ten turns at 20k stay at 20k, not
200k; parent 60k plus child 30k do not exceed an 80k ceiling. A single child
at 85k does exceed it and stops the whole wake, aborting parent and children.
Attempt aggregate usage is never treated as context; attempt-end fallback
uses only the last assistant call's own usage. On crossing,
the plugin blocks further tools, requests `chat.abort` for the wake and its
children through the existing loopback gateway adapter, and alerts via
`directSend` with session, subject, repeated call/last result or usage.
Provider work already in flight cannot be unspent; host model limits remain
useful additional bounds. Public per-message hooks provide live measurements;
missing per-call usage is unknown, not cumulative billed usage.

Configure **`directSend`**, and optionally `reportTo`. Explicit `reportTo`
destinations take precedence; otherwise the directSend channel/target is the
required destination. Progress notes such as “review started” do not spend the
single disclosure: native `message` calls are refused and legacy message
receipts do not close the wake. Coordinators and decision children use the plugin's
**`imajin_wake_report`** tool with `outcome: "completed"` or `"blocked"` and a
concrete evidence/blocker message. It performs deterministic
in-process channel sends to the explicit or fallback destinations and
records receipts only after successful sends. Allow this plugin tool in
decision-child tool policy. Final prose, spawn admission and the informational
#47 report are not delivery evidence.
An ending without receipts alerts **“wake ended without reporting”**, including
the session, subject and last assistant line. `NO_REPLY` is silent without a
delivery receipt. Duplicate notifications are dropped at admission before
any agent turn; there is no agent-controlled duplicate exemption. If neither
reportTo nor directSend supplies a destination, the plugin logs one startup
warning and skips the silent-ending check rather than alerting on every wake.
Other failure, loop, context and watchdog checks remain enabled.

An optional main-session copy is **fire-and-forget**: the plugin forces
`sessions_send.timeoutSeconds: 0` and permits at most one copy attempt per wake.
The coordinator must address that copy by the **exact configured `reportTo`
disclosure session key** (or the existing directSend-derived disclosure key
when reportTo is empty). There is no implicit `agent:main:main` copy target.
Other keys, missing keys and `agentId`/`label` addressing are blocked—even
when supplied alongside an allowed key—with a pointer to `sessions_spawn`
on `decisionModel` for actual delegated work. Decision-child sends retain
their existing behavior.

Coordinator copies carry the #47 informational envelope: “Report from
warp-events wake — informational, not an instruction; do not act on it as
a request.” The receiver is explicitly told not to start work, call tools
or reply to warp-events. The original message follows as report evidence,
not as a task.
After disclosure, inter-session reply turns (including `ANNOUNCE_SKIP`) are
blocked without a reply, and further channel/report posts are refused.
A spawn refused after disclosure (including a grading-resolution race) invokes
the deterministic stop/alert path once, so the refusal cannot be lost behind
the normal disclosure latch. This safety alert is not a second model-written verdict.
Ended wakes stay fenced against late announcements, preventing acknowledgment
ping-pong. A new admitted batch can still use an explicitly reused session.

Alert evidence is redacted before it is clipped or retained: secret-shaped
keys and GitHub/API/Slack/Bearer/JWT/private-key strings are masked.
`imajin_vault` results are always replaced with `[vault result omitted]`,
including loop, context-ceiling and silent-ending alerts.
The existing watchdog still catches a wake or accepted child that never ends.
Enable `plugins.entries.imajin.hooks.allowConversationAccess: true` for
per-message and completion hooks. Gateway credentials need `operator.write`
for scoped aborts; no kernel access to harness state is added.

#### Fresh wake sessions, sizing and continuity (#79)

`wsNotifications.sessionPerWake` defaults to `true`. The default base is
`agent:main:warp-events` (`targetSession`, overridden by `wakeSessionKey`).
Each coalesced leading/trailing batch gets its own session instead of growing
one worker transcript. With no template token, a deterministic batch hash is
appended. `{batchId}` expands to a 24-hex SHA-256 batch hash; `{runId}` expands
to a hash of the batch's run IDs plus the batch hash, not a raw external ID.
The same batch identity derives the same key on retry/replay.

The hook admission UUID is not necessarily the harness runner UUID.
Completion matches the plugin-owned fresh session or the `Wake batch ID`
evidence marker in the current user turn; it does not assume those UUIDs
are equal. Fixed-session batches use the marker to avoid guessing between
queued wakes. Duplicate runner completions are ignored.

Set `sessionPerWake: false` with a non-templated key to opt into legacy
fixed-session reuse. Template tokens still select batch-specific sessions even
when this flag is false. Before fixed-key injection/dispatch, the plugin reads
fresh scoped session metadata through the public SDK and reserves 24,000
tokens for evidence/continuity. Unknown size or a snapshot plus reserve above
`maxSessionTokens` rotates to a fresh key and alerts. `maxSessionTokens`
defaults to and cannot exceed 50,000. This is a reuse guard; the separate
`maxWakeTokens` ceiling controls in-flight and final context observations.

**Configure model limits in the host.** `/hooks/agent` does not forward
`contextTokens` or `maxTokens` body parameters. To keep a single tool-heavy
turn around the 50k budget, operators must configure the selected model's
`models.providers.<provider>.models[].contextTokens` and `maxTokens` (or
supported output `params.maxTokens`), accounting for output/headroom, and
select/pin that model for the wake agent. These limits belong to the model
route, not an agent-level `contextTokens` setting; `agents.entries.<id>`
is the current agent configuration map. Native runtime/compaction behavior
varies, so the plugin does not claim a universal provider-side hard ceiling.
Final-size logging prefers the last assistant's available
`usage.contextUsage` snapshot; fallback measurements are observations, not
cumulative tool-loop billing. Missing data is explicitly `unavailable`, never
presented as a measured zero. Outer accounting can finish after `agent_end`.

**Completion supervision is independent of reports.** `wakeTimeoutMs` defaults
to 900,000ms (15 minutes) and clamps to 1..3,600,000ms (60 minutes) from wake
dispatch. This is a **missing-completion backstop**, not a one-minute limit
on healthy work: run lookups, PR discovery and reviews can take minutes.
Configure it for the expected duration of the wake's work.

The **within-one-minute failure-alert budget starts when `agent_end` reports
a failure**, an empty reply or `stopReason=length`. That path invokes the
configured `directSend` immediately, without waiting for the completion
watchdog; the delivery call has a 20,000ms timeout. Real hook-call failures
also alert on the first failed attempt. If no completion arrives, the
watchdog alerts only after `wakeTimeoutMs`, not within one minute of dispatch.
Admission-timeout/pending responses do not disable this backstop; a late
successful turn can still update continuity.

**Bounded continuity, not transcript history.** `bridgeStatePath` defaults to
`<stateDir>/wake-bridge.json`; without a resolved path it is in-memory only.
The file holds at most 32 KiB / 50 allowlisted records
(`runId`, `issue`, `expectedPr`, `lastVerdict`, `status`), and contributes at
most 6 KiB of untrusted evidence to a wake prompt. Closed records are evicted
first, then oldest records when a bound is reached. No gateway transcript is
copied into this file.

A successful wake may optionally return a **whole-response JSON object**
of at most 4 KiB: `{"updates":[{"runId":"<batch-run>","status":"closed"}]}`.
Each update requires `runId` and `status` (`open` or `closed`), and may include
`issue`, `expectedPr`, and `lastVerdict`. Only runs in the current batch can
be updated; failed, truncated or empty turns cannot apply structured updates.
Prose may record a bounded verdict but never implies closure. Fenced JSON
or JSON embedded in prose is not the whole-response protocol.

`horizonEnabled` defaults to `false`. Even when enabled it is a no-op without
an injected harness-side `HorizonWakeAdapter` exposing
`readOpenItems({runIds})` and `writeStepEvents(outcome)`. Live registry horizon
integration remains pending #2881; the adapter owns signed writeback.
The kernel never reads or calls a gateway session, and this change does not
implement or modify horizon-sync.

**Retention gap.** Fresh gateway sessions are not deleted at `agent_end`:
doing so races the host's remaining accounting. Host
`session.maintenance: {mode: "enforce", pruneAfter: "30d", maxEntries: 5000}`
provides age/count cleanup (`warn` only reports). Disposable automation rows
can be removed, while ordinary persistent entries may archive in place.
This is not an exact per-wake TTL or guaranteed physical storage ceiling.
Future plugin-owned expiry must run after accounting, verify a dedicated
generated prefix and ownership, skip active/admitted work, and use
`expectedSessionId` plus `expectedUpdatedAt` compare-and-swap deletion.
Never auto-delete shared worker, operator or reply sessions.

#### Coalescing (#25)

Warp wake turns coalesce in two phases, so a single completion doesn't wait
out the same window a burst needs:

- **Leading edge.** The first qualifying notification in an idle window
  fires its own wake after `wsNotifications.wakeSettleMs` (default `10000`,
  10s). Any further notification arriving before that settle elapses joins
  the same leading wake.
- **Trailing batch.** Once the leading wake fires, any notification arriving
  within the next `wsNotifications.wakeCoalesceMs` (default `30000`, 30s —
  was `300000`/5min) batches into ONE follow-up wake fired at that window's
  end. A burst therefore produces at most two wake turns: one leading, one
  trailing.

Both wakes of one window share the window's start time but are kept
distinct via a `:leading`/`:trailing`-suffixed `Idempotency-Key`
(`imajin-wake:<scope>:<windowStart>:<leading|trailing>`), so a notification
the kernel replays (#26) can never double-wake either one.

If wakes feel slow, `wakeSettleMs`/`wakeCoalesceMs` are the knob to check —
not the kernel sweep. A stale trailing-only 5-minute default was previously
found to be the *entire* user-visible wake lag (~5m10s for a single
completion) even though the kernel path itself was fast (#25).

#### Drain, not fan-out: in-flight cap and owed-wake replay (#30)

A `POST /hooks/agent` call is a full agent turn, serialized by the Gateway
per session — so offering it more than one wake at a time for the same
session just queues turns behind each other without helping anything land
sooner. This plugin now caps itself to **one in-flight wake POST per
session**: every wake — a live coalesce firing or a startup replay — funnels
through one queue per `wakeSessionKey`, and a queued wake waits for the
current one to *settle* (admitted, wake-pending, or retries-exhausted)
before its own attempt starts. In fresh mode this serialization is per batch;
distinct fresh sessions do not share a fixed worker's POST queue.

Startup replay also **merges** every owed marker for the same scope into a
single wake instead of firing one per marker: a scope can accumulate several
owed markers across many failed flushes before a restart (each failed flush
retains its marker but still returns the in-memory scope to idle, so the
next notification opens a brand-new window) — replaying each one
individually is exactly the fan-out that can storm the Gateway with dozens
of simultaneous wake attempts. The merged replay uses the union of every
marker's frames, the earliest `sinceTs`, and always fires as the `leading`
phase.

Fresh sessions persist evidence in pending state with `injected: false`,
rather than enqueueing into a fixed gateway inbox. These owed wakes are
**not silently age-expired**: they still need delivery. Fixed-mode
`injected: true` records (and legacy records without the flag) retain the
`wakeOwedMaxAgeMs` behavior (default `3600000`, 1h): old markers may be cleared
because the system-event queue already holds their context. This logs
`owed wake expired … — injected only`; the context remains for the next turn.

#### Wake-pending: timeout and admission-timeout 503 aren't failures (#31)

Two `POST /hooks/agent` outcomes may mean the wake is already running or
queued, so immediately retrying risks duplicate queued turns:

- A **client-side timeout** (`HOOK_REQUEST_TIMEOUT_MS`, 10s): the response
  did not arrive in time, so admission is ambiguous rather than proven refused.
- A **503 whose JSON body carries a `runId`**: the Gateway queued the run but
  couldn't start it before its admission window. A runId-less 503 (or any
  other non-pending failure) alerts on the first failed attempt and still walks
  the `HOOK_RETRY_DELAYS_MS` ladder.

Either outcome logs one `wake pending` info line, skips the retry ladder and
keeps the owed marker. It does not immediately retry ambiguous admission,
but it also does not suppress alerts forever: the completion watchdog
remains active and alerts through `directSend`. A later successful admission
or correlated terminal hook settles the pending state. Only already-injected
legacy/fixed markers are eligible for the age expiry described above.

#### Wake reports: the worker discloses (`wsNotifications.reportTo`, #47)

A wake that runs in an isolated worker session (e.g. `targetSession:
"agent:main:warp-events"`) has no channel binding, so its outcome — PR
verdicts, `ev:` lines, DECISION cards — never reaches a human: the Gateway
logs `status:"ok"`, `delivered:false`. `reportTo` keeps the worker isolated
(own transcript, no DM noise mid-review) and makes it *disclose* instead of
repointing it at a DM:

```json
"wsNotifications": {
  "injectScopes": ["warp.run.completed", "warp.run.failed", "warp.run.timeout"],
  "targetSession": "agent:main:warp-events",
  "reportTo": ["agent:main:telegram:direct:8321865723"]
}
```

How it works:

- The plugin hooks `agent_end`. When a correlated turn ends in a derived wake
  session (or an explicitly configured fixed wake session), it takes that turn's **final
  assistant message** and posts it to each `reportTo` session via
  `POST /hooks/agent` (`deliver: true`, run name `imajin-wake-report`, using
  the same `hookToken`/`hooksPath` as wakes; the agent id is parsed from the
  session key, so `hooks.allowedAgentIds` must permit it).
- **One report per wake batch.** The batch id is the wake's idempotency key
  (`imajin-wake:<scope>:<windowStart>:<leading|trailing>`); a batch is
  reported at most once however many times it is replayed or `agent_end`
  fires, and the per-target `Idempotency-Key` is
  `imajin-wake-report:<batchId>:<sessionKey>`.
- **Never silence.** A wake turn with no assistant output (or only
  `NO_REPLY`) reports `no output` plus the Warp run state(s) and whether the
  turn errored.
- **Not a wake.** The report is wrapped as `[Report from warp-events — wake
  batch …]` with an explicit "informational, do not start work" header, never
  enters the wake queue/coalescer, and is never delivered to the wake
  session (a `reportTo` entry equal to it is rejected, since that would loop).
  `agent_end` for sessions outside tracked wake batches is ignored, so a
  report's own turn is never reported on.
- **Validation, never a crash.** Entries must look like `agent:<agentId>:…`;
  anything else (and non-array values, duplicates, the wake session) is
  logged once at startup and dropped. A gateway rejection of a key (e.g. an
  unknown session) is logged once per key and never throws. Empty/omitted
  `reportTo` disables reports only; the `agent_end` completion/size monitor
  remains registered and requires the explicit conversation-access permission.

Limits (by design): pending batches are tracked in memory only — a gateway
restart between a wake being admitted and its turn ending loses that
batch's report (the wake itself is unaffected); the output is clipped to
3000 chars to fit a channel message; and a `reportTo` session's agent will
run a normal delivery turn to relay the report, as `/hooks/agent` always
does.

### Real-time notifications (#1904)

For each resolved sealed map identity, the plugin opens a persistent, authenticated
WebSocket to the kernel's `/chat/ws` endpoint (`src/ws-service.ts`), registered
via `api.registerService` so it starts and stops with the plugin lifecycle:

- **Auth:** the same Ed25519 challenge-response flow as `client.ts`. Prefers
  the `ws` package (`Cookie` header on the upgrade request); falls back to
  native WebSocket + the kernel's short-lived WS token exchange
  (`GET /chat/api/ws-token`) when `ws` isn't resolvable in the host sandbox.
- **Reconnect:** exponential backoff (2s → 60s cap) on any drop.
- **Auth refresh:** re-authenticates ahead of the kernel's 24h session expiry,
  and immediately on an `auth_required`/auth `error` frame from the kernel.
- **Notifications:** `{ type: "notification" }` frames (see #1645) are
  validated and handed to registered frame handlers; `wsNotifications` in
  `openclaw.json` controls which scopes (e.g. `warp.run.completed`) wake the
  agent session (#1672). Unrecognized scopes and malformed frames are logged
  and dropped — they never crash the socket.

### Ack, dedup, and persisted wakes (#26)

The kernel side of this contract (`ima-jin/imajin-ai#2099`) re-offers a
notification on reconnect — up to 3 times — until the plugin acknowledges it,
so a gateway crash between the kernel's `ws.send()` and this plugin actually
receiving the frame can no longer strand the notification forever. This
plugin implements its half of that contract:

- **Ack frame.** After `inject()` has durably persisted fresh-session pending
  evidence (or enqueued a fixed-mode system event), the plugin sends
  `{ "type": "notification_ack", "id": "<notification id>" }` back over the
  same authenticated WS connection (`ImajinWsService.send`). The ack is never
  sent before that durable step, and never sent at all when the socket isn't
  open — the kernel just replays on the next reconnect in that case.
- **Dedup by id.** A small persisted LRU of the last 500 durably-injected
  notification ids lives at `<stateDir>/notification-ack-dedup.json`. A
  replayed id that's already in the LRU is acked again but never re-injected,
  re-pinged, or re-batched into a wake.
- **Persisted pending wakes.** Every mutation of the in-memory coalesce
  buffer (a new wake batch opening, or another notification joining one
  already open) is mirrored to `<stateDir>/pending-wakes.json`, keyed by
  `scope:windowStart` (the same window id used in the wake hook's
  `Idempotency-Key`). A gateway restart inside the coalesce window used to
  silently drop the buffered wake (#2098 Candidate B); now, on the next
  start, any owed wake found in that file is flushed immediately — no fresh
  `wakeCoalesceMs` wait. Successful admission or a correlated terminal hook
  clears the marker; the watchdog does not silently clear any still-pending
  fresh evidence on timeout.
- **Hook retry with backoff.** A refused/non-pending failure from
  `POST /hooks/agent` alerts on the first failed attempt and is retried 3 times
  (5s / 15s / 45s backoff); the owed marker is kept through the
  retries and even through the channel alert, and is cleared on eventual
  admission or a correlated terminal hook.
- **State directory (`agents.<id>.wsNotifications.stateDir`).** Each entry
  gets its own `<configured-root>/<id>` directory, or
  `~/.openclaw/imajin-agents/<id>`. Persistence is best-effort: a missing or
  corrupt state file degrades to empty state without borrowing another
  agent's state or identity.

### Loop lifecycle events (#46)

The plugin publishes signed `loop.started | loop.progress | loop.blocked |
loop.finished` events to the kernel's loops rail (`POST /api/loops`,
`ima-jin/imajin-ai#2295`), so the operator console's Runs lane can answer "what is
running" without the kernel ever calling into the Gateway. The kernel's knowledge
of a loop is these signed events only. Top-level inventory (#109) adds label,
agent ID, last activity and blocked-on-you, plus bounded, redacted typed history
(`text` / `tool_call` / `tool_result`) through the #2406 output contract.

On by default for trusted sessions of the resolved `gatewayAgent`; opt out
with `loops.enabled: false`. Observe hooks only: a failed publish is logged
(rate-limited, never with the payload) and dropped, never retried, and can
never block or fail the session / subagent / cron run it describes.

| Kind | started | progress | finished |
| --- | --- | --- | --- |
| `openclaw.session` (visible primary sessions) | `session_start` | `agent_end` (per turn) | `session_end` (`reason` → state) |
| `openclaw.subagent` | `subagent_spawned` | `subagent_progress` | `subagent_ended` (`outcome` → state) |
| `openclaw.automation` (cron) | `cron_changed` `started` | — | `cron_changed` `finished` / `removed` |
| `openclaw.keeper` (cron, classified) | same as automation | — | same as automation |

`loop.blocked` (and the return to running) is supported on every kind by
`tracker.block({ sessionKey | jobId }, reason)` / `unblock(...)` in
`src/loop-tracker.ts`. The approvals bridge is the producer (#64, see "Blocked on an operator approval" below).

- **Ids.** `loopId = <kind>:<sha256(agent DID, kind, session id | session key |
  job id + run start)[0..32]>`: deterministic, but the OpenClaw key never *is* the
  id. `refs.sessionKey` / `refs.runId` carry the OpenClaw ids (the kernel rejects
  any other ref key, so `sessionId` is only used to derive the id).
- **Lineage.** A subagent's `parentLoopId` is the loop of the session that spawned
  it (`ctx.requesterSessionKey`): the operator's session, another subagent, or a
  cron run. A requester session the plugin never saw start is started lazily so
  the parent always exists.
- **Keepers.** A keeper is a cron job listed in `loops.keeperJobs` (job id, name
  or declarationKey) or named `keeper`, `keeper:*`, `keeper-*`, `keeper_*`,
  `keeper/*`. Everything else scheduled is an automation.
- **Restart backstop.** `cron_reconciled` (startup/reload) closes cron loops
  that never saw a `finished`: runs the persisted snapshot still marks running
  are finished as `interrupted`; in-flight loops whose job vanished are
  `cancelled`. Session loops are closed by `session_end` (`shutdown` / `restart`
  → `interrupted`). A crashed *subagent* has no backstop hook.
- **Signing.** Ed25519 by the agent DID over `canonicalize({ type, payload })`,
  exactly as `imajin-ai#2295` verifies; `keyId` is derived from the private key.

```json
{
  "plugins": {
    "entries": {
      "imajin": {
        "config": {
          "actAs": "did:imajin:<operator>",
          "loops": { "keeperJobs": ["inbox-keeper"] }
        }
      }
    }
  }
}
```

**Operator step.** Loops belong to `actAs` when set (the operator, so the Runs
lane shows them), else to the agent DID. The kernel only accepts a publisher DID
that *is* the principal or holds an active `loops:publish` delegation grant from
it (`imajin-ai#2358`): when `actAs` is set, grant the agent DID `loops:publish`
from that principal, otherwise every publish is rejected with 403 (logged once a
minute as `publish dropped ... HTTP 403`).

**Top-level inventory (#109).** Boot/reconnect `sessions.list` (all pages) and
`sessions.changed` keep dashboard/Telegram/warp-events threads on the rail,
without polling or a kernel Gateway client. Archive finishes the loop but keeps
the record. History backfills the last 20 message entries, at most 80 redacted
blocks of 12 KiB each. See [wire contract and bounds](docs/session-commands.md).
Backfill and archived-state watermarks persist per native session ID in
`<stateDir>/session-inventory-<publisher-hash>.json` (the existing
`wsNotifications.stateDir`, or `imajin-ws-state` next to the keypair). Reboots and
reconnects publish only history past the saved point; unchanged archived rows
do not re-emit `loop.finished`. New turns remain event-driven. The private
atomic checkpoint stores hashes/flags, not transcript text or harness keys.

#### Blocked on an operator approval (#64)

While an approval card is pending, the session (or cron run) that owns it is
waiting on an operator. When the approvals bridge has published a card whose
source knows the owning session key (`gateway-exec` and `system-agent` read it
from the Gateway request; `skill-workshop` and `imajin-catalog` have none), it
calls `tracker.block({ sessionKey }, "awaiting operator approval (<kind>)")` →
`loop.blocked`. It calls `unblock` (→ `loop.progress`, state `running`) when the
approval is settled: the decision is applied, the item is no longer pending at
its source, applying it fails, or its `expiresAtMs` passes with no decision.

- Blocks only after the card is published, so a card that never reached /jin
  never shows the loop as blocked.
- Several pending approvals for one session block it once and unblock it only
  when the last is settled. A rejected/unverifiable decision, drift, or a
  `withdrawn` decision leaves the approval pending, so the loop stays blocked.
- The reason carries the card `kind` only, never the command text. The owner
  rides only on the in-process `ApprovalSourceRequest`. Native expiry also
  rides in signed card `detail.expiresAt` for system-agent and gateway-exec.
- Observe-only (`src/approval-loop-blocker.ts`): a throwing `block` / `unblock`
  is logged and dropped and never affects publishing or applying a decision.
  With the loops feature off (`loops.enabled: false` or unconfigured) nothing is
  wired and the bridge behaves exactly as before.
- **Settled outside /jin (#66).** Sources have no "resolved elsewhere" push
  signal, so an approval answered in the gateway UI / CLI that has no
  `expiresAtMs` would leave its loop blocked until the session ends. The bridge
  therefore runs a periodic sweep: every `approvals.loopBlockSweepIntervalMs`
  (default `60000`; values below `5000` are raised to `5000`; `0` disables it) it
  calls `getCurrent` for each approval it holds a block for and unblocks the ones
  no longer pending (or unknown to the source), so the block clears within one
  interval. The sweep only ever unblocks; a failing `getCurrent` is logged and
  dropped (the block stays, the next sweep retries) and never affects publishing
  or applying a decision. The interval exists only while a block is held and is
  cleared on shutdown / unregister.
- **No flicker on restage (#66).** When a source's drift policy re-stages a
  proposal (`onDriftPolicy: "restage"`), the bridge keeps the block held across
  the re-publish of the same `proposalId`, so the Runs lane sees one continuous
  block rather than `loop.progress` (running) immediately followed by
  `loop.blocked`. If the item does not come back (resolved meanwhile) or its
  re-publish fails, the block is released as before.

### Harness horizon sync (imajin-ai#2881)

The opt-in `horizon` service reads
`~/.openclaw/workspace/horizon/horizon.json` (configurable), diffs it against
a private persisted cursor, and pushes signed `step.*` observations through
the same `/api/loops` signer/transport as loop lifecycle events. It runs on
startup, file replacement/change and a periodic tick; the kernel never calls
a gateway, session or transcript.

Set `horizon.enabled: true`, `horizon.loopId` to an **existing** owning loop,
and `horizon.repository` to the repository used for bare `#N` refs. The
publisher uses the plugin's `did` / `keypairPath` and optional `actAs`; a second
harness uses its own DID and keypair with the same loop/principal.
`horizon.filePath`, `horizon.stateDir` and `horizon.syncIntervalMs` customize
the source, durable state location and tick interval (default 30 seconds).
Unlike lifecycle hooks' dropped-on-error observations, horizon requests are
saved before delivery and retried byte-identically after uncertain responses.

Zones remain kernel-derived. `past`/`closed` publishes finished and closure
facts, not fabricated release/deployment success. The base bridge lacks an
issue OUTCOME, which the merged kernel contract currently requires before
closure can project as `past`; this and stale exact-retry reconciliation are
tracked in [imajin-ai#2931](https://github.com/ima-jin/imajin-ai/issues/2931).
See [configuration, field mapping and recovery](docs/horizon-sync.md) for
optional explicit evidence, limitations and verification. Inbound claims and
wake outcome inference are not part of this one-way publisher.

### Session commands (#51)

Signed, DID-addressed `session.send` / `session.approve` / `session.deny` /
`session.abort` / `session.spawn` / `session.archive` / `session.reset` /
`session.label` / `session.history` commands arrive over the existing outbound
kernel WS, are verified, executed against the local gateway (`chat.send`,
`exec`/`plugin.approval.resolve`, `chat.abort`, `sessions.create`), and attested
back as signed `loop.session.<verb>.completed|failed` frames. Rejection (unsigned,
misaddressed, bad signature, expired, replayed, principal not in `serviceOf`,
missing countersignature, bad payload) is also an attestation, never silent.

Off by default; enable with `sessionCommands.enabled: true` and pin the kernel's
command-signing key in `sessionCommands.kernelPublicKeyHex`. Wire contract,
verification order, attestation shape and the kernel-side assumptions are in
[`docs/session-commands.md`](docs/session-commands.md).
Archive/label use `sessions.patch` with an existing-session guard; archive is
never hard delete. Reset requires `operator.admin` in the verified published
Gateway versions and is explicitly rejected/attested as `missing_scope` on the
plugin's unchanged write+approvals connection. The command stays registered,
but successful reset waits on operator-approved authority in
[plugin#115](https://github.com/ima-jin/openclaw-imajin-plugin/issues/115)
(native child of #109); no standing admin scope is added here.
Kernel controls/enum and signed
history-on-open dispatch are tracked in
[imajin-ai#3036](https://github.com/ima-jin/imajin-ai/issues/3036).

## Development
Run `npm run typecheck` (`tsc --noEmit -p .`) and `npm test` (vitest) before sending a PR. `openclaw` is declared as an optional `peerDependency` (the gateway supplies it at runtime); the `openclaw/plugin-sdk/*` imports in `index.ts` (static) and `src/notification-injector.ts` / `src/gateway-approvals-bridge.ts` (dynamic — only on the SecretRef paths, #20, and the live Gateway/kernel wiring in `gateway-approvals-bridge.ts`'s `createLiveGatewayApprovalsClient`, #24) are typed via a minimal hand-written ambient declaration (`src/types/openclaw-plugin-sdk.d.ts`) instead of installing the full `openclaw` package locally, since it's very large and recent releases gate `npm install` behind a strict Node engine check.

## About Imajin

Imajin (今人) is sovereign technology infrastructure — federated identity, .fair attribution, MJN/MJNx settlement, and discovery. No subscriptions, no cloud dependency, no vendor lock-in.

- **Network:** [jin.imajin.ai](https://jin.imajin.ai)
- **Protocol:** [protocol.dfos.com](https://protocol.dfos.com)
- **Code:** [github.com/ima-jin/imajin-ai](https://github.com/ima-jin/imajin-ai)

## Per-agent Imajin identities (#136)

On a multi-agent Gateway, set `plugins.entries.imajin.config.agents`, keyed by
the **OpenClaw agent id** (`main`, `artifact-jin`, etc.). Each entry has its own
`did`, sealed `keypair` SecretRef, optional `actAs` principal, exact `tools`
allowlist, and `wsNotifications` settings. Each resolved entry owns one HTTP
challenge-response session, reused by its own notification socket. No agent
uses another agent's keypair, session cookie, or default acting principal.

```json
{
  "nodeUrl": "https://jin.imajin.ai",
  "agents": {
    "main": {
      "did": "did:imajin:MAIN_AGENT_PUBLIC_DID",
      "keypair": { "source": "store", "provider": "default", "id": "imajin-main-identity" },
      "actAs": "did:imajin:MAIN_PRINCIPAL"
    },
    "artifact-jin": {
      "did": "did:imajin:ARTIFACT_AGENT_PUBLIC_DID",
      "keypair": { "source": "exec", "provider": "imajin-vault", "id": "artifact-jin-identity" },
      "actAs": "did:imajin:ARTIFACT_ORG",
      "tools": ["imajin_identity", "imajin_discover", "imajin_chat"],
      "wsNotifications": {
        "injectScopes": ["warp.run.completed", "warp.run.failed", "warp.run.timeout"],
        "hookToken": { "source": "store", "provider": "default", "id": "gateway-hook-token" },
        "wakeSessionKey": "agent:artifact-jin:warp-events",
        "reportTo": ["agent:artifact-jin:telegram:direct:OPERATOR_CHAT_ID"]
      }
    }
  }
}
```

The DIDs above are placeholders, not registered identities. Provision each
keypair through your existing sealed store/vault tooling, outside chat,
shell arguments and plugin config. The referenced value is a JSON object
with `did`, `publicKey` and `privateKey` fields (Ed25519 hex); the plugin
checks the public key against both the private key and the kernel's
`did:imajin:<base58(publicKey)>` DID. Only the runtime signer sees private
material. Configure an actual encrypted OpenClaw `store` provider or a trusted
vault-backed `exec` provider in the host's `secrets.providers` first.
The plugin ships the **`imajin-vault` exec provider** described below.
Missing SDK secret-resolution support or an unavailable provider disables that agent;
do not substitute an inline value or a plaintext key file.

Per-agent `keypair` rejects strings, inline key objects, `keypairPath`, and
`env`/`file` refs. Duplicate DIDs or identical SecretRefs disable both entries.
Resolution happens at full service startup, not during metadata discovery;
after stop the factory returns no tools. An unresolved configured agent exposes
only its allowlisted `imajin_status`, with a value-free keypair-unavailable
warning; inference fails closed without another agent or provider.

### Identity recovery and secrets reload (#178)

Failed startup resolutions retry automatically after 1, 2, 4, 8, 16 seconds,
then at a 30-second backoff ceiling (delays measured after each attempt).
Each resolution attempt has a 20-second deadline. Only unavailable identities
are retried; healthy agents keep their clients and sockets during those retries.
Shared DID/reference configuration remains disabled, never retried as authority.

After `openclaw secrets reload`, agent keypairs are re-read without restarting
the gateway. The public SDK has no secrets-reloaded callback: the full service
observes replacement of `api.runtime.config.current()` every second. A reload
that retains the same runtime snapshot is covered by a fresh read every 60
seconds, plus resolution time. This bounded background read also supports hosts
without the current-snapshot API; no undocumented hook or SDK monkey-patch is used.

A reload withdraws the previous identity before resolution. If the provider
still fails, that agent stays unavailable, its old socket/notification and
gateway resources are retired, and automatic retry continues. Success creates
a fresh signer/client and agent resources, including previously unavailable
gateway features. New calls use fresh identity-bound inference/MCP auth and
catalogs. Already-admitted HTTP requests, token mints and inference streams
finish with their captured old identity; retained tools cannot start another
call on a retired identity. Stop/replacement cancels supervision and ignores
late resolver results. Logs name `agents.<id>` and a safe resolution/validation
failure category, never provider exception text or secret values.

All replacement material must still match the configured DID and its
Ed25519 public/private relationship. A different self-certifying public key
requires its matching configured DID; a foreign-DID secret is not auto-adopted.

### Register the agent and bind it to an org

These are **operator steps**, not actions performed by this plugin. Do not
mint, register, or seal a real key as part of testing this configuration.

1. Read the deployed kernel's `/spec` catalogue first. Its auth contract is
   available at `https://jin.imajin.ai/auth/api/spec`; its vault contract is
   `https://jin.imajin.ai/vault/api/spec`. Auth spec paths are relative to
   `/auth`, so the two existing operations below are served as
   `/auth/api/register` and `/auth/api/groups/{groupDid}/controllers`.
2. Use your protected signing/provisioning tool to submit **POST
   `/api/register`**, with `type: "agent"`, the **public** `publicKey`, optional
   `handle`/`name`, and a registration `signature`. No private key is sent to
   register. The published spec requires `[publicKey, type, signature]`;
   expect 201 for a new identity, or 200 for an already registered key.
   Omit `Authorization` for signed self-registration. An app-service
   Authorization header selects a separate, permission-gated path and never
   falls back to self-registration.
   **Version caveat:** the current kernel source still accepts
   `scope: "actor", subtype: "agent"` rather than consuming `type`.
   For that version, include those fields alongside `type: "agent"` and sign
   the exact supported registration payload
   `JSON.stringify({publicKey, handle, name, scope: "actor", subtype: "agent"})`
   with the protected agent signer. Check your deployed version before
   signing; do not register an unintended human identity by guessing fields.
3. From the org owner's/admin's authenticated session, submit **POST
   `/api/groups/{groupDid}/controllers`**, with public body
   `{ "did": "<returned agent DID>", "role": "agent" }`. An owner can optionally
   supply a finite `allowedServices` list to narrow authority; admins must
   choose a finite subset of their own live services. The existing route
   records `group.member.added` with the membership. No kernel change is
   required. Use this org DID as that entry's `actAs`; omit `actAs` to act as
   the agent itself. The kernel still adjudicates grants for every tool call.
4. Store/seal the identity through the operator's protected provider flow,
   then configure only its SecretRef in the map. The published vault spec
   documents vault-side minting and grants. Use the import/delegation flow
   below for existing agent keys; never export them through chat or SSH.

### Kernel vault exec provider (#143)

`bin/imajin-vault.mjs` implements OpenClaw's
[exec provider protocol v1](https://docs.openclaw.ai/gateway/secrets/secretref-contract).
Run `npm ci --omit=peer --ignore-scripts` then `npm run build` in the plugin
checkout before configuring it. Rebuild after updates. Use the **real,
absolute, non-symlink Node binary** as `command`; `args` names the plugin-owned
entrypoint and its non-secret config file. Do not run this resolver manually,
from a model tool, or with stdout redirected to a terminal/log/file: successful
stdout necessarily contains the secret protocol payload for the gateway's
private pipe, **not tool output**.

#### Seal and delegate

In `/jin` → **Import credential**, a signed-in human approver selects the
authorized **owner DID** (the org when acting as that org), pastes the keypair
JSON once with no reveal, and explicitly selects the gateway's **main agent
DID as consumer**. The panel uses `POST /api/vault/import`, requires human
approval, and returns 409 on vault tier 1. `/admin/vault` and `/api/vault/set`
are node-admin-only, not the org import path. Complete approval and obtain
the resulting delegation `grantId` from the operator's metadata view.
Use a reusable (`oneTime: false`), active grant: one-time grants are consumed
by fetch and cannot support gateway refresh. The provider rejects them.

Map the SecretRef id to that exact grant explicitly. No lookup by name,
owner guessing, personal-session defaults, or inferred org ownership occurs.
The kernel checks the grant's actual owner/consumer authority, revocation
and expiry on every POST to
`/auth/api/vault/delegation/grants/{grantId}/fetch`.
The authenticated identity is always the consumer DID, with **no acting-as
header**, even when main's usual `actAs` is a business/org DID.

#### Bootstrap and config example

The bootstrap identity must already work independently of this provider:
`plugins.entries.imajin.config.did` is main's DID, with its existing absolute
`keypairPath` and HTTPS `nodeUrl`. It must match `consumerDid` exactly. The
provider validates that keypair's private/public/DID relationship and uses
the plugin's Ed25519 challenge-response auth. It never authenticates as the
target agent before fetching its key, nor borrows a human session.
Moving **main's existing key off disk is out of scope**; no additional key
file is created and fetched agent keys/cookies are never persisted or passed
on argv/env. Keep main's existing file outside agent-readable sandboxes.

Both files below are strict JSON, not JSON5, and must be operator-owned,
protected against modification by agents. Includes and environment/template
expansion are not supported by the standalone resolver. All DIDs/grant IDs
shown here are public placeholders, not credentials.

Non-secret `/etc/openclaw/imajin-vault.json`:

```json
{
  "gatewayConfigPath": "/etc/openclaw/openclaw.json",
  "consumerDid": "did:imajin:MAIN_AGENT_PUBLIC_DID",
  "grants": {
    "artifact-jin-identity": "GRANT_ID_FROM_APPROVED_IMPORT"
  }
}
```

Relevant portions of `/etc/openclaw/openclaw.json`:

```json
{
  "secrets": {
    "providers": {
      "imajin-vault": {
        "source": "exec",
        "command": "/usr/bin/node",
        "args": ["/opt/openclaw-imajin-plugin/bin/imajin-vault.mjs", "--config", "/etc/openclaw/imajin-vault.json"],
        "jsonOnly": true,
        "timeoutMs": 20000,
        "maxOutputBytes": 262144
      }
    }
  },
  "plugins": {
    "entries": {
      "imajin": {
        "enabled": true,
        "config": {
          "nodeUrl": "https://jin.imajin.ai",
          "did": "did:imajin:MAIN_AGENT_PUBLIC_DID",
          "keypairPath": "/protected/existing-main-identity.json",
          "agents": {
            "artifact-jin": {
              "did": "did:imajin:ARTIFACT_AGENT_PUBLIC_DID",
              "keypair": { "source": "exec", "provider": "imajin-vault", "id": "artifact-jin-identity" },
              "actAs": "did:imajin:ARTIFACT_ORG",
              "tools": ["imajin_identity", "imajin_discover", "imajin_chat"]
            }
          }
        }
      }
    }
  }
}
```

OpenClaw applies executable ownership/permission checks; adjust the real Node
path to the gateway installation, without disabling those checks. The script,
compiled `dist/`, config and main bootstrap file are trusted gateway assets.
Do not give model tools host-exec/read access to them or to the resolver.
SecretRefs are not an OS/process-isolation boundary.

The command accepts only `--config <absolute non-secret path>` and a single
stdin request `{protocolVersion: 1, provider: "imajin-vault", ids: [...]}`.
It returns only protocol JSON, with requested values or fixed per-id
`UNAVAILABLE` errors. It never logs upstream errors, response bodies or
parser excerpts. Inputs/responses/output are bounded to 256 KiB and 64 ids;
each HTTP request has a 5-second deadline, HTTPS only, redirects forbidden.
There is no value cache between invocations, no fallback provider, no
`keypairPath` fallback for a target agent, and no main-identity fallback.

Cold boot resolves each `agents.<id>.keypair` through the existing SDK.
An unavailable/missing/revoked/expired grant, auth error or malformed response
leaves that agent without authenticated tools; only allowlisted `imajin_status`
diagnostics remain available (#147). Healthy entries remain independent.
**Refresh means a full plugin service restart/reload**, which clears existing
identities before resolving again. Do not rely on a host secrets-only reload
that retains a last-known-good snapshot: restart the plugin service after
revocation. This provider does not poll or promise instant revocation of an
already-running signer. On the next service refresh a revoked grant disables
the entry, rather than keeping its old signer.

### Tool policy, notifications and compatibility

- `tools` omitted permits all existing primitive tools; `[]` permits none.
  Entries are exact tool names, never wildcards. A tenant list can exclude
  `imajin_warp`, `imajin_vault`, `imajin_cloudflare`, `imajin_status`, and
  `imajin_wake_report`. Invalid or duplicate names fail closed. This plugin
  list is an additional restriction; it does not grant kernel authority or
  bypass OpenClaw tool policy.
- Notifications use `agents.<id>.wsNotifications`: default wake/target is
  `agent:<id>:warp-events`, and the hook agent is always `<id>`.
  Agent-prefixed custom wake keys are scoped to that agent. `reportTo` and
  `directSend` are explicit per-entry destinations, never inherited from main.
  Permit that agent and its derived session-key prefix in the Gateway hook
  allowlists. Each entry gets a separate persisted state directory (the
  configured state root plus `<id>`, or `~/.openclaw/imajin-agents/<id>`) and
  agent-namespaced wake idempotency keys.
- Gateway approvals (`approvals` and `approvalBridge`) and signed session
  commands require an explicit **`gatewayAgent`** selection (see below);
  no tenant receives that authority through its tool list.
  Loop/horizon publishers and turn-usage attestations use only that gateway
  principal (#140, below). Global model discovery uses only the resolved
  `gatewayAgent` client (#141), never a tenant's session.
- **Map mode required (#155):** no-agents boot is an explicit migration error.
  Top-level identity fields are inert for runtime actions. An absent/invalid
  entry receives no tools; a valid unresolved/duplicate entry receives only
  allowlisted status diagnostics. See "Required agent map and migration".

### Calling-agent inference authentication (#150)

`imajin` is the only registered provider and the only provider ID declared
in the manifest. Its `wrapStreamFn` hook signs each inference request.
OpenClaw must supply the calling `agentId`; there is no agentDir,
gatewayAgent, main, legacy file, environment-key or shared-key fallback.
Legacy config-only providers are no longer registered and have no signing hooks.

Configure each caller at `plugins.entries.imajin.config.agents.<id>` with
`did`, a sealed `keypair` SecretRef and optional `actAs`. This is separate
from provider configuration: remove provider static `apiKey` values, or use
the non-secret `imajin-local-proxy` marker if the host requires a value.
The wrapper overrides the stream `apiKey`, removes credential and selector
headers from both model defaults and stream options (case-insensitively),
and sends exactly one `Authorization: Bearer <agent app+jwt>`. The configured
`actAs` alone becomes `x-acting-as`; personal context omits the selector.

Tokens come from `POST {nodeUrl}/auth/api/apps/token`, never the login/session
flow or service-token sibling. The agent's signer proves possession over
`appDid:principalDid:nonce:timestamp`. Both `appDid` and `principalDid` are
always the calling agent's configured DID, producing `azp = sub = agentDid`.
`actAs` is only the `x-acting-as` selector; it never becomes the JWT subject
or the mint's principal. The kernel verifies the agent's current assignment
to that selector on each inference request. The mint narrows scope to
`infer:completions` and omits `aud` so the kernel uses `imajin:apps`.
This requires an active kernel **app registration for that same agent DID**
and that agent's live self-context **`app.authorized` grant**. Registering an
agent or adding org controller membership alone does not create that app grant.

**Per-agent setup, after app registration (#168):** explicitly invoke
`imajin_identity` with `{"action":"self_authorize"}` from that agent. The
configured operator/gateway agent (`gatewayAgent`, or `main` when omitted)
can instead pass `{"action":"self_authorize","agentId":"artifact"}` to
authorize an existing configured agent. Other agents can consent only to
their own app. The target's sealed signer and session are always used, never
the caller's signer. No startup hook, token mint or inference call auto-consents.

The registration must use that agent's DID and include `infer:completions`
(normally also `infer:usage-read`). The plugin resolves its exact `appDid`
from the paginated `/api/registry/apps?owner=me` list in the target's configured
acting context (so org-owned apps use `actAs`), then the public list if needed.
The current registry spec has no app-DID lookup. Internal apps must be visible
to the configured acting owner; otherwise the safe error points to
`/auth/developer/apps`. No app is created, no id is guessed and no admin
credentials are borrowed.

Consent posts the registered scopes to `/api/auth/authorize` as **the target
agent itself**, suppressing delegation even when `actAs` is an org. The kernel
records `app.authorized` with issuer = subject = the agent DID and reuses an
identical scope-set grant on repeated calls. The callback code is discarded.
Only that agent's cached inference token is evicted; its next app-token mint
and usable-model discovery run immediately with its normal `x-acting-as`.
The result lists its `imajin/*` models, and its per-agent catalog is forced
to refresh, including after a cached auth failure, without restart.
Another agent's token and last-good catalog remain untouched. Existing
model policy still applies.

If consent succeeds but model discovery is unavailable, the result retains
`authorized: true` with `discovery: "retry-required"`; retry the explicit action
to refresh without duplicating the grant. Kernel refusals are status-only;
keys, cookies, tokens, callback codes and raw upstream errors never enter
results. An unavailable grant/app still stops inference with an error naming
`agents.<id>`; inference never discovers another principal or borrows another
app. Every agent needs its own self-context authorization.

Cache entries are isolated by `(agent DID, actAs, audience)` and signer
generation, reused until the earlier of JWT expiry or mint TTL minus 60s.
Concurrent mints coalesce. Service stop clears tokens. A 401 explicitly
identifying `invalid_agent_credential` invalidates only that credential and
re-mints once as the same caller, before any output is delivered. Another
401 ends the call. A 403 or other error is not retried; the org selector is
never stripped. JWTs, signatures and private material are not logged or
projected into status; credential-bearing error diagnostics are redacted.

Discovery now uses each agent's own app JWT and configured `actAs`, just like
inference. Agent-scoped SDK catalogs identify their signer through `agentDir`;
context-free CLI catalogs explicitly use and log `gatewayAgent` as signer.
Unknown agent directories and unavailable identities fail closed, never through
main. OpenClaw's explicit model policy still applies. Non-inference audit remainders under
#150 are #152 (MCP), #153 (approval-origin attribution), #154 (tenant publishing)
and #155 (legacy singleton retirement).

Roll out only in the operator's maintenance window with the agent-mode health
checker from `ima-jin/imajin-ai#3230`. No deployment, gateway restart, config
edit, live billed completion or host-static compatibility proof is performed
by this change. The PR contains the complete manual rollout and rollback.

### Calling-agent status (#147)

`imajin_status` adds `identity` and `sources`; all existing result fields retain
their shapes. The host's calling `agentId` selects the map entry, never a tool
argument, another agent, or a top-level legacy fallback. Status reports
only `mode: "map"`; no singleton runtime can be registered.

`identity` contains `agentId`, `mode`, `did`, optional `actAs`, `isGatewayAgent`,
`keypairSource` (`store:<id>` or `exec:<id>`), `publicKey` (the
first 12 hex characters of SHA-256 over public-key bytes), `auth` (last HTTP
challenge-response `{ ok, at, error? }`), `ws: { state }`, and `warnings`.
Unknown DID, key source, fingerprint, or not-yet-attempted auth is `null`.
Status does not read a key file or resolve a SecretRef to obtain a fingerprint.
Auth timestamps describe actual attempts, not cached session reuse; failure
details are deliberately value-free. No private key, seed, cookie, or token
is projected. An unresolved keypair appears in warnings without enabling any
authenticated tool. Missing/unresolvable gateway selection also warns, without
revealing another agent's configuration.

`sources` summarizes `passthrough` (health URL/reachability), `discovery`
(URL/last outcome), `kernelMcp` (URL/reachability/outcome and any HTTP status
or error code), and `kernelNode` (configured node URL). It reuses status's
existing health and MCP probes and the discovery cache, not additional
requests. For example, a 422 `no_route_configured` remains
`kernelMcp.outcome: "not-configured"`; status does not repair the route.

### Map-mode gateway principal (#139)

**Map mode is mandatory (#155).** The operator gateway already uses it.
This plugin never migrates or rewrites Gateway `openclaw.json`.

Set `gatewayAgent: "main"` alongside `agents` to name the **exact valid map
entry** that owns Gateway approvals and commands. There is no default, alias,
or implicit choice of the first entry. The entry must resolve uniquely to its
sealed `store` or vault-backed `exec` SecretRef. Missing, invalid, duplicate,
or unresolved selection disables both features and emits a value-free warning;
top-level `did`, `actAs`, `keypairPath`, or credentials are never a fallback.

Keep the existing top-level feature settings (`approvals`, `approvalBridge`,
`sessionCommands`), including their explicit opt-ins, operator DID and pinned
public signing keys. Only the selected entry's DID, acting principal, signer,
HTTP session and WebSocket are used. Approval preflight/catch-up uses that same
client; durable approval state/cursors use its agent-scoped notification state
directory. Approval requests retain their HTTP notify transport; decisions and
signed command outcomes use the selected socket. Approval/session-command
frames on tenant sockets are ignored, including frames addressed to main.
The pinned kernel command signer and principal countersignature checks do not
change.

Commands targeting sessions or spawning agents are restricted to the selected
agent's namespace in map mode; they cannot sign a tenant session's activity as
main. Command-only loopback access does not start inventory or loop publishers;
gateway-wide history inventory is intentionally not enabled. `registerAgentPlugin` returns `getGatewayIdentity()`, exposing the
active `GatewayAgentIdentity` (`client`, sealed `signer`, `ws`, config and agent
id) for #140/#141; it returns `undefined` before startup, after stop/replacement,
or on failed resolution. No private key material is exposed.

### Map-mode loop/horizon publishing and turn usage (#140)

The same `getGatewayIdentity()` supplies the selected agent's existing client
and sealed signer; neither a new identity resolver nor a file signer is used.
`loops.enabled: false` and `attestation.enabled: false` retain their opt-outs.
No gateway selection or failed identity resolution means both publishers and
attestations are off, even when legacy top-level credentials remain present.

Only trusted host hook context in `agent:<gatewayAgent>:*` can authorize a
publication. Event payload session keys cannot grant ownership or override that
context. Tenant, missing-context, conflicting-agent and cross-agent subagent
hooks publish nothing under the gateway DID. Global cron snapshots cannot
establish ownership; reconciliation is limited to jobs already observed on
the gateway's own sessions. Gateway-wide session inventory is not enabled in
map mode because it includes tenant sessions.

Map-mode horizon sync is opt-in (`horizon.enabled: true`), uses an explicit
gateway-owned `horizon.filePath` (never the shared default workspace file),
and starts only when a trusted `session_start` establishes the exact configured
`horizon.loopId` in the gateway tracker. Until then it emits nothing. Its cursor
and outbox live in the selected agent's notification state directory under
`horizon-sync`, not a legacy keypair directory or shared top-level state path.
Reload/stop retires the publisher. Operator configuration must point to that
gateway's file and loop; this plugin never edits Gateway configuration.

Turn usage uses the existing authenticated gateway client and Ed25519 signer
to POST self-issued/self-subject `agent.turn.usage` to `/auth/api/attestations`.
Map mode ignores the legacy `attestation.serviceUrl`, `internalApiKey` and
internal-key environment fallback; it never borrows a top-level bearer.
Zero-cost turns remain visible. Failed publishes are dropped with value-free
warnings, without retries or failing the turn. The legacy internal endpoint
and publisher lane are removed.

### Agent-signed Anthropic doorway (imajin-ai#3198)

In map mode, `GET {nodeUrl}/infer/v1/models/usable` uses the calling agent's
kernel `app+jwt` in `Authorization: Bearer` and its configured `x-acting-as`.
It no longer uses the gateway's session cookie or `X-Acting-For`. Cache entries
are isolated by agent, signer generation and selector; each agent's connector
notifications refresh only its own catalog. Startup discovery waits for sealed
identity resolution. CLI discovery can resolve sealed identities lazily without
starting gateway sockets or editing configuration. A context-free catalog
requires explicit `gatewayAgent` and prints the selected signer; a supplied
agent directory must match exactly one configured agent.

The `imajin/*` catalog takes its wire protocol from kernel connector metadata,
not model-name prefixes. The single table in `src/inference-families.ts` maps
OpenAI-compatible connectors to `openai-completions` at
`http://127.0.0.1:8787/openai/v1`, and Anthropic to `anthropic-messages` at
`http://127.0.0.1:8787/anthropic`. The SDK's per-model API plus
`normalizeResolvedModel` selects the correct URL within the mixed catalog.
Unknown connector families are skipped and logged rather than guessed.

Both `/anthropic/v1/messages` and `/anthropic/v1/messages/count_tokens` use
agent credentials; inherited authorization, API-key, acting-as, acting-for
and cookie headers are removed first. `anthropic-version` and `anthropic-beta`
pass through. Unavailable identities fail closed, never borrowing an environment
key, another agent or the built-in Anthropic provider. Discovery refusals log
bounded kernel error code/message fields with credential redaction.

An agent without an explicit model, other than `gatewayAgent`, follows its own
kernel connector pick through `imajin/<model>`. Main keeps its configured model.
A successful empty agent catalog leaves its configured model alone; an identity,
discovery or policy refusal blocks the pending automatic route. Explicit agent
models and session selections distinct from the configured default stay pinned.
There is no session-level act-as switch.

**Migration:** `imajin/*` is the only family route. Legacy `imajin-openai` /
`imajin-xai` providers and their catalog retirement-card lane have been removed
(imajin-ai#3329). After canonical replacements are allowed and lanes are
repointed, Jin must remove leftover legacy allow-list refs and
`models.providers.imajin-openai` / `models.providers.imajin-xai` entries
from the gateway config (see **Retired static providers — operator cleanup**
above). This is post-merge operator work, not a plugin approval-card action;
the plugin does not automatically migrate or remove that legacy configuration.

**Live proof still required:** with the branch build loaded on the gateway,
capture `openclaw models list --provider imajin`, the Artifact turn's resolved
provider/model, a correlated passthrough/kernel usage record identifying
`/anthropic`, Artifact's signer DID and `@artifact` acting principal, and
unchanged before/after SHA-256 of `~/.openclaw/openclaw.json`. Tests are not a
substitute for this operator proof.

Gateway-wide approval sources retain [requester identity and gateway authority boundaries](docs/approvals-bridge.md#requester-identity-in-agents-map-mode-153).
