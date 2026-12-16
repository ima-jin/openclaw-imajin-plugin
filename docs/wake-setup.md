# Provisioned wake hook setup

The plugin seals its wake hook bearer via an **explicit local command**, not
automatically at gateway startup. No agent bearer is supplied by an operator.

## First boot

1. Provision the agent through the kernel and merge the bundle's `hooks` block
   and `plugins.entries.imajin` config into this OpenClaw profile. The agent's
   keypair must already be sealed as `agents.main.keypair`.
2. Keep `hooks.token` and
   `plugins.entries.imajin.config.agents.main.wsNotifications.hookToken` as
   identical `store` / `default` SecretRefs; do not replace them with values.
   The store ID is the bundle's uppercase identifier. Configure the kernel
   `nodeUrl` as HTTPS.
3. As the gateway OS user, with the same profile/state-directory environment,
   run `openclaw imajin seal-wake --agent main`. No gateway needs to be running.
   The optional `--agent <id>` selects a different local agent map entry; it
   does not select another DID or acting principal.
4. Expect only the value-free message that the hook was sealed and the grant
   acknowledged. Then run `openclaw config validate` and
   `openclaw gateway restart` under that same profile.

The command resolves the selected sealed keypair with the existing plugin
resolver and signs the normal challenge-response login as that agent DID.
List, fetch and acknowledgment use its session cookie with `onBehalfOf: self`,
so neither a personal nor an org `actAs` supplies authority. The kernel list
filters grants by authenticated grantee DID and exact
`openclaw-wake:<agentDid>` purpose; its current summary omits the grantee field.
The kernel fetch independently rejects a grant belonging to anyone else.
Contradictory grantee metadata, if present, is also refused locally.

The bearer travels only from the HTTPS delivery response in memory to
`openclaw secrets store set <reference-id>` on stdin. It is not placed in argv,
environment, output, error messages, temporary files, or config. The store
subprocess re-enters the current OpenClaw CLI through the absolute Node
executable and entrypoint, without a shell or PATH lookup. The child
inherits the host profile environment but not legacy `IMAJIN_AGENT_TOKEN` or
`IMAJIN_WAKE_HOOK_TOKEN`; its stdout/stderr are ignored. All HTTP requests refuse
redirects and have deadlines. Store writes have a 30-second deadline.

## Failure and retry

Missing, ambiguous, revoked, consumed, expired, or wrong-purpose grants fail
closed. Invalid deliveries, HTTP/auth failures and unsuccessful sealed-store
writes produce only a generic diagnostic and a nonzero command exit. No `used`
acknowledgment is sent before the sealed-store write succeeds. An ack failure
also reports failure; the entry may already be sealed. Do not inspect its value.

If a one-time fetch was consumed before a store or acknowledgment failure,
have the effective owner refresh the provision's bundle through the kernel's
existing `POST /auth/api/agents/provision/{id}/bundle` flow (with `x-acting-as`
for an org), then retry the plugin command. Never mint a replacement in a shell.
The plugin does not rewrite config, mint grants or retry a failed seal silently.

An unresolved plugin wake SecretRef never throws during gateway service startup:
the wake injector logs one value-free warning and disables the hook, with no
environment-token fallback. Other plugin services continue. Seal before first
gateway launch so the host's own `hooks.token` consumer can resolve that same
entry too. The pinned OpenClaw 2026.12.1 gateway also catches its own
`UnresolvedHooksTokenError` and disables external hooks while startup continues;
unrelated host config errors remain outside this plugin's control.

## Post-merge operator proof

On `ryan-artifact-jin`, use the kernel-provisioned Artifact agent identity,
not Ryan's personal agent. Run the seal command under its gateway OS user/profile,
validate, and restart. From a separate connected human identity, send a
connection request to that agent via `/connections`, then send a uniquely
identifiable DM via `/chat`. Confirm the corresponding
`connection:request-received` and `chat:message` notifications each start a turn
in `agent:main:main`, with a DM reply visible in the same conversation.
The bundle must retain `targetSession` and `wakeSessionKey` =
`agent:main:main`, `sessionPerWake: false`, the two injection scopes, and the
matching hook agent/session allowlists. Do not extract the bearer to smoke-test
the hook. Live proof is deliberately post-merge.
