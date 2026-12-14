# Agent-authenticated memory embeddings

This opt-in contract targets **OpenClaw 2026.12.1**, without changing the box
runtime. It complements the kernel embeddings passthrough in imajin-ai PR #3550.
The renderer/provisioning change in imajin-ai #3549 consumes this contract.

## Bundle renderer contract

Keep the existing sealed identity at
`plugins.entries.imajin.config.agents.<agentId>`. Add
`plugins.entries.imajin.config.memoryEmbeddings.<agentId>` with:

- `connector`: the existing connector vendor (an OpenAI-compatible inference
  family supported by `inferenceFamily`, not an alternate vendor).
- `model`: the vendor's **explicit embedding model ID**, not the chat model,
  `default`, or `auto`. No embedding model is guessed or substituted.

Use `buildImajinMemorySearchConfig(pluginConfig, choice)` from
`src/memory-embeddings.ts`, or render the equivalent:

```json
{
  "memory": {
    "search": {
      "provider": "imajin-memory",
      "model": "text-embedding-3-small",
      "fallback": "none",
      "remote": {
        "baseUrl": "http://127.0.0.1:8787/openai/v1",
        "apiKey": "imajin-local-proxy"
      }
    }
  }
}
```

The example assumes the existing connector is OpenAI and this model is available
through it. Other vendors require their own explicit embedding model. The
`baseUrl` uses the existing `inferProxyBaseUrl` resolution and OpenAI-compatible
family path; the plugin sends `POST <baseUrl>/embeddings`. The kernel remains
authoritative for model availability, connector authorization, and metering.
Do not use `agents.defaults.memorySearch`. For multiple agents with different
models, the pinned per-agent override is
`agents.entries.<agentId>.memory.search` with the same fields.

`imajin-local-proxy` is a **non-secret marker**, not a credential. Do not put
provider keys, bearer values, Authorization headers, or JWT SecretRefs in this
config or box environment. The adapter rejects overridden model, base URL,
credential, headers, or fallback provider. Plugin configuration is never rewritten.
The host must explicitly enable the installed plugin and approve its declared
embedding-provider and OpenClaw tool-result middleware capabilities.

## Runtime authentication and identity

The pinned embedding API passes `agentDir`, not a calling `agentId`. The adapter
matches that directory against the host SDK's `resolveAgentDir` for configured
agents and requires exactly one match. It never uses `gatewayAgent` as a default.
The existing `AgentInferenceAuth` signs the caller's own app-token challenge,
caches the short-lived `imajin:apps` app+jwt, and refreshes within its existing
60-second skew. Every embedding query/batch resolves the credential at runtime.

Egress headers are constructed afresh: Authorization contains only that JWT,
and `x-acting-as` contains only that agent's configured acting principal, if any.
The caller remains the agent DID even in organization context. A 401/403
invalidates its cached token without retrying as the host, another agent, or the
personal DID. Transport and upstream diagnostics are replaced with sanitized
status-only errors. The index cache key includes DID and acting principal, never
the JWT; a principal change fences existing providers until the host reopens them.

## Keyword-only fallback

The pinned host explicitly refuses implicit FTS fallback for concrete remote
providers. `fallback: "none"` disables vendor substitution; it does **not** provide
keyword recall. This plugin therefore registers OpenClaw `memory_search`
tool-result middleware alongside the embedding adapter.

On an unavailable memory-search result (including missing route, unreachable
route, revoked grant, or denied acting-as), it returns read-only keyword results
from **that agent's workspace** `MEMORY.md`, `memory.md`, and immediate
`memory/*.md` files. The result has `mode: "keyword-only"` and an explicit warning.
It does not invoke a different embedding provider, mint another identity, modify
the semantic index, or require the first semantic indexing pass to have succeeded.
Successful semantic results pass through unchanged; tool/policy errors and
disabled search are not bypassed.

This degraded recall is intentionally narrower than the semantic corpus:
**no transcripts, wiki, extra paths, recursive directories, or symlinks**.
Explicit `corpus: "sessions"` or `"wiki"` requests are not rewritten.
It scans at most 200 files, 256 KB/file and 2 MB total, returns at most 200 bounded
snippets, and observes `query`, `maxResults`, and `minScore`. Nothing is written
and no rows are deleted. If the agent identity itself is unavailable, it preserves
the host's unavailable result rather than borrowing another identity.

## Verification

`npm run typecheck` and `npm test -- --maxWorkers=2 --minWorkers=1` are the
repository checks. To include the pinned contract tests locally, extract the
`openclaw@2026.12.1` npm tarball and set `OPENCLAW_PINNED_DIST` to its `package/dist`
directory; CI does this without installing or starting OpenClaw.

The focused tests execute the distribution's actual remote credential resolver,
memory search orchestration method, and unavailable-result formatter. Host
storage/vector IO and the kernel transport are controlled doubles; signed
agent-token challenges and workspace keyword reads use real crypto/filesystem
operations. Both personal and acting-as-org paths cover semantic success,
404/unreachable degradation, revoked grant, denied acting-as, token refresh,
configuration non-persistence, and identity boundaries. Live deployment is a
separate post-merge check; these tests do not claim to boot a gateway or database.
