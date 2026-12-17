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
Personal agents without an org `actAs` (or acting as their own DID) are unchanged.
Cron, heartbeat and wake runs do not enter this channel hook.

### Control UI webchat: the authenticated operator is the box owner

For a box agent whose `actAs` differs from its own `did`, a webchat turn is
admitted as that configured **acting owner** (personal or org DID), not the
signed-in profile or a client-claimed DID. It never calls the kernel
channel-link resolver. Other channels still require its per-message answer.

Authentication comes only from the host's in-process
`getPluginRuntimeGatewayRequestScope` export in
`openclaw/plugin-sdk/plugin-runtime`, not the inbound event or hook context.
The reader requires the server-stamped `internal.authenticatedControlUi` and
`internal.authenticatedOperator` markers, operator role, and a live
`hasCurrentClientAuthority()` guard. A gateway-token-authenticated connection
qualifies directly. Device-token and password authentication require the handshake-verified
`internal.operatorDeviceTokenIdentity`, matching the connection's device ID.
Tailscale and trusted-proxy operators do not need a device token: they bind to
the handshake's signature-validated `connect.device.id`, or, without a device,
the server-owned `authPolicy.verifiedIdentity`. A session exposing neither is
refused. The exact request client, auth method and available device/identity
binding are captured and rechecked with live authority; the verified user is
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
