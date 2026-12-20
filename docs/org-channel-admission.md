# Org-bot channel admission

Org-bot channel admission uses the kernel's per-sender membership decision;
Telegram allowlists are spam filters only. The latest ruling on #157 supersedes
the original grant wording: active org membership alone admits a linked human
for now. There is no per-channel grant or plugin-side member list.

## Admission contract

For an org-assigned agent on Telegram, WhatsApp or Signal, the global `before_dispatch` hook calls
`POST /auth/api/channel-link/speaker` with `{channel, channelUid}`. `channelUid`
is the current message's sender ID, never its group ID, username or display name.
Auth is the selected bot's own per-agent inference app+JWT, with
`x-acting-as` set to its configured org DID, never a human delegation header.
The kernel checks assignment, resolves that bot's channel-link namespace, and
returns `{did, admitted, reason}`. Only a valid resolved `admitted:true` answer
continues to the model. All denials, invalid responses, missing sender/channel,
unavailable signer, auth failures and transport failures return a short static
refusal (`{handled:true,text}`); no model, tools or inference billing is started.
If an org agent is configured but the host cannot identify a turn's owner
(for example a non-canonical global session key), the turn is refused too.
The entire admission (including credential mint) has a four-second deadline.
The kernel's `not_member`, `removed`, `unknown_sender`, `presence_refused` and
`agent_refused` answers all refuse. Unassigned/wrong-org callers get HTTP 403.

There is no admission cache, including for a shared group session. Adding or
removing a member changes the next message's answer without any OpenClaw
sender-list edit. Presence and agent identities are never admitted as speakers.
Agents without a distinct `actAs` (or acting as their own DID) are unchanged.
Cron, heartbeat and wake runs do not enter this channel hook.

### TUI/Control UI webchat: the authenticated operator is the box owner

For a box agent whose `actAs` differs from its own `did`, a webchat turn is
admitted as that configured **acting owner** (personal or org DID), not the
signed-in profile or a client-claimed DID. It never calls the kernel
channel-link resolver. Other channels still require its per-message answer.

Authentication comes only from the host's in-process
`getPluginRuntimeGatewayRequestScope` export in
`openclaw/plugin-sdk/plugin-runtime`, not the inbound event or hook context.
The reader requires the server-stamped `internal.authenticatedOperator` marker,
operator role, and a live `hasCurrentClientAuthority()` guard. Control UI also
requires `internal.authenticatedControlUi`. The TUI does **not** receive that
browser-only marker: its handshake client must be `openclaw-tui`, mode `ui`,
with gateway-token or paired authentication. A gateway-token-authenticated
TUI/Control UI connection qualifies directly, over loopback or tailnet alike;
network location alone never qualifies a caller.
Device-token and password authentication require the handshake-verified
`internal.operatorDeviceTokenIdentity`, matching the connection's device ID.
Tailscale and trusted-proxy operators do not need a device token: they bind to
the handshake's signature-validated `connect.device.id`, or, without a device,
the server-owned `authPolicy.verifiedIdentity`. A session exposing neither is
refused. The exact request client, auth method and available device/identity
binding, client ID and mode are captured and rechecked with live authority; the verified user is
not published as a speaker identity or substituted for the configured `actAs`.
Synthetic/plugin/tool callers, missing evidence, unknown auth methods, revoked
authority, invalidated connections and aborted transports do not qualify.
An older host lacking this SDK seam fails closed; gateway config, sender names,
`commandAuthorized`, and wire device/auth claims are never substitutes.

The authentication projection and SDK export were inspected in the published
`openclaw@2026.10.9` and `openclaw@2026.12.10` packages:
`src/gateway/server/ws-connection/connect-session.ts` (handshake markers),
`connect-operator-access.ts` (paired-device source),
`connect-auth.ts` (device-signature checks and verified policy identity),
`src/gateway/server-methods.ts` (request scope),
and `src/plugins/runtime/gateway-request-scope.types.ts` (SDK contract).
In the 2026.12.10 distribution, `message-handler-CA45iEQu.mjs` contains
`authenticateGatewayConnectCore` (signature validation and
`captureGatewayAuthPolicy` with `verifiedIdentity: authResult.user`) and the
authenticated session markers. `server-methods-Dn21MEqW.mjs` passes that exact
client and live authority guard into the plugin request scope.
The same distribution's `gateway-chat-CXv5bKk_.mjs` constructs the TUI with
`clientName: GATEWAY_CLIENT_NAMES.TUI` and `mode: GATEWAY_CLIENT_MODES.UI`;
`client-info-gybjKClt.mjs` defines those as `openclaw-tui` and `ui`.
`connect-session.ts` in `message-handler-CA45iEQu.mjs` stamps
`authenticatedOperator` for an authenticated operator but restricts
`authenticatedControlUi` to `GATEWAY_CLIENT_IDS.CONTROL_UI`.
In the 2026.10.9 distribution, the handshake markers and paired source are in
`message-handler-a7VR9SDC.mjs` around lines 3141–3180; the request scope is in
`server-methods-BgKN9CSB.mjs` around lines 189–199.

At `before_dispatch`, authenticated webchat also starts a best-effort signed
`loop.progress` receipt. Its `speaker` has `account.channel: "webchat"`,
`status: "admitted"`, `did: <actAs>`, `admitted: true`,
`basis: "gateway_operator"` and the verified `deviceId` when present.
There is **no** channel-link `channelUid` or kernel `status: "resolved"`.
The receipt uses the host's `messageId` as a payload extension and leaves
`refs` empty when the host does not supply a `runId`; it never invents a run ID.
The targeted ingress hook uses `refs.runId` when the host supplies one.
Authority and runtime identity are rechecked before publication. Receipt I/O
does not delay admission or risk a host hook timeout; failures remain safely
logged, as for other loop publishing.

### Upgrade recovery (#237)

Before moving a box pinned to `c8ef995` to this version, keep SSH available and
confirm the host exposes `getPluginRuntimeGatewayRequestScope` with
`hasCurrentClientAuthority()`. Hosts lacking this seam still refuse webchat:
do not pull the admission gate onto such a host without upgrading the host
first. The plugin never infers authority from `gateway.auth` configuration.

On a supported host, an authenticated gateway-token TUI or paired operator
can reach the configured `actAs` over webchat without a kernel speaker lookup.
Kernel unavailability or failed receipt publication cannot lock out this
authenticated operator surface. This is **not** a general fail-open:
missing/revoked host authority, missing agent identity, and all unresolved
Telegram/WhatsApp/Signal senders still refuse.

After a clean pull and gateway restart, connect with `openclaw tui` using the
existing configured gateway credential (never paste it into a transcript).
Select the main agent and send `Reply with admission-owner-ok`; retain the
redacted TUI transcript showing the response rather than an admission refusal.
Repeat from the configured tailnet gateway connection if used. These are
post-merge owner-box checks, not claims of live verification from unit tests.

### Personal main-bot Telegram: private owner link, not an owner bypass

A main bot with `actAs` set to its personal owner's DID still needs a
bot-scoped channel link and a kernel admission decision. Kernel v0.9.5
(ima-jin/imajin-ai#3676, PR #3677) supports verified personal owners.
Reusing an Artifact link or changing the bot to act as an org is not recovery.

In a **private Telegram DM with that bot**, the host-authenticated owner sends
**`/imajin_link` with no arguments**. The native command runs without a model
turn and before ordinary message admission. It posts
`{"channel":"telegram","channelUid":"<verified sender ID>"}` to
`POST /auth/api/channel-link/agent` using **that bot's own** short-lived
`app+jwt` (`sub = azp = bot DID`, audience `imajin:apps`, scope
`infer:completions`) and `X-Acting-As: <configured actAs owner DID>`.
No service credential, session cookie, copied token or typed sender ID is used.

The native command reply stays in the same bot account's DM. The private `url`
is delivered only in the **Approve Telegram link** button, not in reply text,
so native command transcript text and message-sent content do not contain it.
Link previews are disabled. The owner opens the button and selects their
**personal owner acting identity**, not an
org/business identity, and presses **Approve**. The next ordinary message
rechecks the kernel speaker endpoint; minting alone never admits a turn.
The kernel validates the stored bot/owner binding and requires the approver
to be that owner. Links expire in 15 minutes. The plugin never logs them.

The command requires the host's `requiredScopes: ["operator.admin"]` native
command contract, which exposes verified `senderIsOwner` and
`assertOwnerCurrent` to scoped commands. It additionally checks the verified
numeric sender against the private `from` address, refuses groups/topics,
typed arguments, missing ownership, ambiguous agent routing and retired
authority, and rechecks after asynchronous work. These are **native command**
facts, not admission-hook payload flags. An unsupported host fails closed:
upgrade the host rather than weakening the owner check. The published
`openclaw@2026.12.10` command-registration and plugin-command-execution modules
were inspected for this contract. Existing Telegram DM/command policies must
already allow the owner to reach the command; this feature never edits them.

The real approval page is **`/auth/channel-link/<token>` on the configured
Imajin kernel**, reached through the private `url` returned by a supported
link-token mint. It is not `/auth/settings`, and the literal `<token>` is
not a usable URL. Refusals name `/imajin_link` and retain authenticated
TUI/Control UI recovery. The handler accepts only a 201 response with an
unexpired, at-most-15-minute HTTPS link on the configured kernel origin and
the exact approval path, with no query, fragment or embedded credentials.
Do not put a one-time token in shared logs.

TODO (#241): once `openclaw imajin verify` merges to main, add a check using
the configured owner's verified Telegram sender and this bot's speaker
endpoint; pass only for `did === configured actAs` and `admitted === true`.
The verify command is not on main at this change's baseline.
For an **org-assigned** main bot, the existing flow below applies:
substitute that main bot's own credential/namespace and configured org
acting identity for Artifact, never a raw personal session DID.

The Telegram `dmPolicy`, group ID allowlist and mention requirement still apply
first. They may silently drop spam/unknown chats before any kernel call, but
passing them never grants org access. Keeping a per-person Telegram sender
allowlist would still block newly added org members before this plugin runs:
do not use one for the team group.

## Bind Eric and the Artifact team group

Ryan applies this configuration; this change does not edit the live gateway.
Use an OpenClaw host supporting the global `before_dispatch` hook (verified
against the published `openclaw@2026.10.9` contract).

1. In Telegram, open the Artifact team group → **group name → Add members**.
   Add the Artifact bot, Eric and the team. In **@BotFather**, use
   **/setjoingroups → Artifact bot → Enable** if group invitations are disabled.
   Keep mentions required; the bot can receive messages mentioning its handle
   without opening all unmentioned group traffic.
2. Obtain the verified group chat ID from the gateway's incoming Telegram
   metadata (`chat.id`, a negative supergroup ID such as `-1001234567890`).
   This is not any member's positive numeric Telegram `from.id`.
3. In the OpenClaw Control UI, open **Settings → Advanced → raw JSON5 editor**.
   Merge the example below into the existing configuration, replace the example
   group ID in both places, then use **Apply** (`config.apply`, validates and
   applies/restarts). Alternatively edit `~/.openclaw/openclaw.json` using the
   same exact keys. Preserve other accounts, bindings and secret references.
   The top-level `bindings` entry is an ordinary **agent** binding, not a
   plugin-owned conversation binding.
4. Ensure the plugin's existing `agents.artifact.did` is the Artifact **bot DID**
   and `agents.artifact.actAs` is the **Artifact org DID**, with the bot assigned
   to that org in the kernel. Do not substitute Ryan's signed-in personal DID,
   `session.handle`, or a speaker DID for either value. The org owns/pays for
   inference; the bot remains the signer. Keep its existing sealed key reference
   and `channels.telegram.accounts.artifact.tokenFile`/SecretRef unchanged.

```json
{
  "bindings": [
    {
      "agentId": "artifact",
      "match": {
        "channel": "telegram",
        "accountId": "artifact",
        "peer": { "kind": "group", "id": "-1001234567890" }
      }
    }
  ],
  "channels": {
    "telegram": {
      "enabled": true,
      "accounts": {
        "artifact": {
          "enabled": true,
          "dmPolicy": "disabled",
          "groupPolicy": "open",
          "groupAllowFrom": ["*"],
          "groups": {
            "-1001234567890": { "requireMention": true }
          }
        }
      }
    }
  }
}
```

This enables all **senders to reach the membership check in that one group**,
not all groups or all org access. Do not add a `"*"` group. The account-level
`groups` map replaces the root map; remove stale per-group `allowFrom` overrides
when merging. No hand-kept user ID list is needed. The shown setup disables DMs;
if DMs are wanted separately, `dmPolicy:"open"` needs an effective
`allowFrom:["*"]` (check restrictive root defaults), still behind kernel admission.
Never broaden another bot account's DM policy to enable this group.

## Each member links their own Telegram account

1. A trusted operator starts the bot-scoped link flow without a model call:
   **POST `/auth/api/channel-link/agent`**, body
   `{"channel":"telegram","channelUid":"<verified member Telegram from.id>"}`,
   using the **Artifact bot's** inference app+JWT and
   `x-acting-as: <Artifact org DID>`. Expect **201** with `url`, `expiresAt`
   and a one-time `linkToken`. Deliver `url` privately to that member; do not
   paste one-time links or credentials into shared logs/issues. Links expire
   in 15 minutes. This is not the old shared-app link endpoint.
2. The member opens the returned **`/auth/channel-link/<token>`** page,
   headed **Link your Telegram account**, checks the Artifact bot name and
   **Requested permissions: `channel:speaker`**, then presses **Approve**.
   The confirmation is **Account linked**. **Cancel** leaves it unlinked.
3. For a human speaker link, use the member's **personal acting identity**:
   if signed in while acting as the Artifact org/business, switch back to the
   personal identity before **Approve**. Approval binds the effective acting
   DID, not necessarily the raw personal session DID; linking the org itself
   is not linking Eric. Membership management, conversely, must target the
   **Artifact org acting identity**, not the operator's personal identity.
4. Each person repeats this for their own Telegram ID in the Artifact bot
   namespace. Adding a bot to a group or linking Ryan does not link the team.
   Ask the org operator to add/remove people only in the org's membership;
   do not change OpenClaw's sender allowlists for each membership change.

## Host boundary and follow-ups

`before_dispatch` is the admission seam for ordinary agent bindings. In the
published 2026.10.9 host, `inbound_claim` runs only for plugin-owned conversations;
returning no claim there is terminal, not a middleware continuation. Do not
configure the Artifact group as a plugin-owned conversation.

For Telegram, WhatsApp and Signal, the existing #156 signed `loop.progress` receipt path remains unchanged,
but the host does not call that targeted hook for ordinary agent bindings.
The global `before_dispatch` context also omits `runId`. Therefore this change
does **not** claim that ordinary group turns have #156's run-correlated speaker
receipt. No turn ID is fabricated and no speaker is cached into a later turn.
Host evidence: `dispatch-from-config-D0ByBFxM.mjs` calls
`runInboundClaimForPluginOutcome` only inside the plugin-owned-binding branch;
its global `runBeforeDispatch` event/context omit `runId` and `agentId`.
Restoring run-correlated receipts for ordinary bindings is a #156 follow-up;
no upstream issue has been filed.

**Imajin chat binding follow-up:** bind the Artifact org bot to Imajin chat
under ima-jin/imajin-ai#3231, with the same per-sender kernel admission and org
billing semantics. This PR configures Telegram only; it does not provide an
Imajin chat adapter or a new per-channel grant system.
