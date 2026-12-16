# Direct gateway usage

The configured `gatewayAgent` emits direct model calls as `source: openclaw-hooks`
to `POST /usage/api/incurred`. Its resolved agent identity signs the existing
app-service-token mint challenge; credentials remain in memory. The kernel's
usage bus chain signs `usage.incurred` facts. The plugin never sends a provider
key, prompt, completion, tool argument, cookie, or raw session key.

## Enable the existing rails

1. The gateway agent must have an active kernel app registration with the
   service-eligible `usage:emit` requested scope. No human token or new shared
   secret is needed. Keep the existing `loops:publish` delegation to the
   configured `actAs` principal active.
2. Register the emitter **as the gateway agent itself**, using that identity's
   authenticated session and no acting-as header:
   `PUT /usage/api/emitters` with
   `{ "source": "openclaw-hooks", "reader": "push", "cadence": "30s", "actingFor": "<configured actAs DID>" }`.
   Expect HTTP 200 with `emitter.source: openclaw-hooks`,
   `emitter.issuerDid` equal to the gateway DID, `emitter.actingFor` equal to
   the business/personal principal, and `emitter.status: active`.
   For self-context omit `actingFor`. Do not overwrite a registration belonging
   to another gateway: this source has one registered issuer, not one per agent.
   Registration is an explicit operator step, never silently taken over at boot.
3. Install the plugin and kernel changes together. The kernel accepts optional
   `tokens_cache_read` and `tokens_cache_write` as non-negative safe integers,
   storing them in `pricing.cacheReadTokens` / `pricing.cacheWriteTokens` and
   carrying them in the signed usage payload.

## Accounting and joins

`llm_input` binds the host run to its session. Each assistant message observed
by `before_message_write` contributes one call, including intermediate tool
turns, at that message's provider/model. `llm_output` backstops older hosts
without message observations; its attempt aggregate is never added to calls
already observed. Message IDs/timestamps (or a per-run ordinal when absent)
form a stable hashed run+turn dedupe key; retries reuse the exact row.
Both `provider: imajin` and `model: imajin/*` are excluded, even at zero tokens.

### Imajin inference correlation

The signed `imajin` provider path is metered by the kernel, not by this
gateway emitter. Its stream wrappers join the host's `llm_input.sessionId`
to `options.sessionId` and send `X-Imajin-Session` (the opaque OpenClaw
session key) and `X-Imajin-Turn` (the host run ID for that turn). These are
the canonical fields read by the kernel's `resolveSessionHeaders`; unlike
the direct gateway emitter's loop ID below, the session key is intentionally
not hashed. Both normal inference and simple-completion wrappers use the
same join. Without an observed matching calling-agent/session binding,
they omit attribution rather than guess another agent's context.

Attribution is captured before authentication and stays unchanged across
credential-refresh retries and intermediate tool-loop calls. Inherited
canonical/legacy correlation and speaker headers are stripped from model
and request defaults, then replaced only from current runtime-owned facts.
Bindings are bounded, retired at matching `agent_end`, and cleared on service
shutdown/replacement.

The verified kernel DM adapter scopes the prompting message ID to its own
dispatch. `X-Imajin-Speaker-Reference: <kernel-message-id>` carries that
reference only for the agent's DM main session, never a bare speaker DID.
Cron, heartbeat, other sessions, and unbound completions send no speaker
reference. The kernel must still verify the message and select any key
(imajin-ai #3585); plugin-side references grant no authority. Admitted channel lookups carry their kernel-issued `receiptId` (`att_…`)
on the same header. A receipt is consumed once by a matching agent/session/
channel/sender turn within 60 seconds and retained only for retries of that
same run. Older kernels without receipts still admit channel messages, but
those turns carry no speaker reference.

`session_id` is the existing loop tracker's stable loop ID, not a raw gateway
session key. This joins main sessions, observed subagents and cron/wake loops
through the Spend registry without guessing harness aliases. If loops are
disabled or no matching lifecycle event was observed, the run ID is retained
instead; those rows remain visible in the summary but may be unmatched in Spend.

Input/output counts follow OpenClaw's normalized usage: uncached input and
output are separate from cache reads/writes. `quantity` sums all four. Prices
are USD-per-million list-price **estimates**, not bills; Anthropic cache writes
use the five-minute rate. Kimi provider aliases `kimi`, `moonshot`, `moonshotai`
are supported. Unknown models or incomplete/invalid usage remain unpriced,
never fabricated as free. Ollama with complete counts is $0 with token quantity;
local-compute cost is a different meter.

## Offline and restart behavior

Hooks return synchronously. The private mode-0600 `usage-outbox.json` under the
gateway agent's existing notification state directory is atomically persisted
and fsynced before sending. A 30-second timer retries, and startup replays
pending rows. Only HTTP 202 with exactly one inserted/skipped row and no
rejections acknowledges delivery; HTTP 202 containing a row rejection does not.
A 401 evicts the in-memory service token for the next retry. HTTP errors,
timeouts and unavailable signers never reach a model turn or ordinary logs.
Acknowledged history is retained, not deleted.

The outbox scope includes the node, signer DID and acting principal. A changed
identity cannot replay another principal's outbox; restore its configuration
to drain that history. Persistent failures retain the outbox for operator
inspection without plugin-side rejection logging.

## Post-merge verification

With the emitter registered, run one direct Anthropic, one direct Kimi and one
Ollama turn as the configured gateway agent, plus an `imajin/*` control. Within
five minutes the first three must appear once each in the acting principal's
ledger, with non-null cache-aware estimated costs (Ollama 0), token quantities,
and no extra control row from `openclaw-hooks`.

As the same principal (personal session, or the authorized agent's configured
`X-Acting-As` for the business), request
`GET /usage/api/summary?window=2026-12-07..2026-12-13`; expect 200 with
`incurred.byProvider.anthropic` and the configured Kimi provider key populated.
Choose the current inclusive UTC week if testing later. `imajin_usage` with
`{ "action": "summary", "window": "2026-12-07..2026-12-13" }` must agree.
Request `GET /api/loops/spend` using the same principal; expect 200 and the
corresponding `openclaw.*` run's `metered.turns`/`metered.usd` to increase.
Check `GET /usage/api/audit/sessions/<URL-encoded-loop-ID>` for the signed
`usage.incurred` attestations and matching external IDs.
