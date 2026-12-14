import { AgentInferenceAuth, InferenceAuthError } from "./inference-auth.js";
import type { AgentIdentity } from "./agent-identities.js";
import { familyBaseUrl, inferenceFamily } from "./inference-families.js";
import { IMAJIN_SYNTHETIC_API_KEY, resolveImajinInferProxyBaseUrl } from "./imajin-provider.js";
import { searchWorkspaceKeywords } from "./memory-keywords.js";

export const MEMORY_PROVIDER_ID = "imajin-memory";
export interface MemoryEmbeddingChoice { connector: string; model: string }
export interface MemoryEmbeddingConfig {
  inferProxyBaseUrl?: string;
  memoryEmbeddings?: Record<string, MemoryEmbeddingChoice>;
}

function validateChoice(choice: MemoryEmbeddingChoice): void {
  if (!choice || inferenceFamily(choice.connector)?.api !== "openai-completions"
    || typeof choice.model !== "string" || !/^[a-z0-9][a-z0-9._:/-]{0,199}$/i.test(choice.model)
    || ["auto", "default"].includes(choice.model.toLowerCase())) {
    throw new Error("Memory embeddings require an explicit model and an existing OpenAI-compatible connector");
  }
}

/** Renderer contract: only a non-secret placeholder is serialized, never a JWT. */
export function buildImajinMemorySearchConfig(config: MemoryEmbeddingConfig, choice: MemoryEmbeddingChoice) {
  validateChoice(choice);
  return {
    provider: MEMORY_PROVIDER_ID, model: choice.model, fallback: "none",
    remote: {
      baseUrl: familyBaseUrl(resolveImajinInferProxyBaseUrl(config), "openai-completions"),
      apiKey: IMAJIN_SYNTHETIC_API_KEY,
    },
  };
}

interface EmbedOptions { signal?: AbortSignal }
interface ProviderOptions {
  agentDir?: string;
  config: any;
  model: string;
  fallback?: string;
  remote?: { baseUrl?: string; apiKey?: unknown; headers?: Record<string, string> };
}
interface MemoryDependencies {
  auth: AgentInferenceAuth;
  prepareIdentities(): Promise<void>;
  isActive(): boolean;
  resolveAgentDir(config: any, agentId: string): string;
  resolveWorkspace(config: any, agentId: string): string;
  fetcher?: typeof fetch;
}

export function registerImajinMemory(api: any, config: MemoryEmbeddingConfig & { nodeUrl?: string }, options: {
  getIdentity(agentId: string): AgentIdentity | undefined;
  prepareIdentities(): Promise<void>;
  isActive(): boolean;
}) {
  const auth = new AgentInferenceAuth(config.nodeUrl, options.getIdentity);
  if (!Object.keys(config.memoryEmbeddings ?? {}).length) return { clear: () => auth.clear() };
  if (!api.registerEmbeddingProvider || !api.registerAgentToolResultMiddleware) {
    throw new Error("Imajin memory requires the OpenClaw 2026.12.1 embedding and tool-result APIs");
  }
  for (const choice of Object.values(config.memoryEmbeddings!)) validateChoice(choice);
  const dependencies = async (): Promise<MemoryDependencies> => {
    const { resolveAgentDir } = await import("openclaw/plugin-sdk/agent-scope-runtime");
    return {
      ...options, auth, resolveAgentDir,
      resolveWorkspace: (cfg, id) => api.runtime.agent.resolveAgentWorkspaceDir(cfg, id),
    };
  };
  api.registerEmbeddingProvider({
    id: MEMORY_PROVIDER_ID, transport: "remote",
    create: async (input: ProviderOptions) => createMemoryEmbeddingAdapter(config, await dependencies()).create(input),
  });
  api.registerAgentToolResultMiddleware(async (event: any, ctx: any) =>
    createMemorySearchFallback(config, await dependencies(), () => api.runtime.config.current())(event, ctx),
  { matcher: ["memory_search"], runtimes: ["openclaw"] });
  return { clear: () => auth.clear() };
}

/** Provider creation receives agentDir, NOT agentId, in OpenClaw 2026.12.1. */
export function createMemoryEmbeddingAdapter(config: MemoryEmbeddingConfig, deps: MemoryDependencies) {
  return {
    id: MEMORY_PROVIDER_ID, transport: "remote",
    create: async (options: ProviderOptions) => {
      const matches = Object.keys(config.memoryEmbeddings ?? {}).filter((id) =>
        options.agentDir && deps.resolveAgentDir(options.config, id) === options.agentDir);
      if (matches.length !== 1) throw new Error("Memory embeddings require an unambiguous calling agent directory");
      const agentId = matches[0];
      await deps.prepareIdentities();
      const owner = deps.auth.identity(agentId);
      const choice = config.memoryEmbeddings![agentId];
      const search = buildImajinMemorySearchConfig(config, choice);
      if (options.model !== choice.model || options.fallback && options.fallback !== "none"
        || options.remote?.baseUrl !== search.remote.baseUrl
        || options.remote?.apiKey !== IMAJIN_SYNTHETIC_API_KEY
        || Object.keys(options.remote?.headers ?? {}).length) {
        throw new Error("Memory embeddings must use the configured agent model and credential-free proxy contract");
      }
      const url = new URL(search.remote.baseUrl);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error("Memory embeddings proxy URL must not contain credentials, query or fragment");
      }
      const embedBatch = async (inputs: Array<string | { text: string }>, opts?: EmbedOptions) => {
        try {
          if (!deps.isActive()) throw new Error("Retired");
          await deps.prepareIdentities();
          const identity = deps.auth.identity(agentId);
          if (identity.config.did !== owner.config.did || identity.config.actAs !== owner.config.actAs) {
            throw new Error("Memory embedding identity changed; reopen the index");
          }
          const assertCurrent = () => {
            if (!deps.isActive() || deps.auth.identity(agentId) !== identity) throw new Error("Retired");
          };
          const texts = inputs.map((input) => typeof input === "string" ? input : input.text);
          if (texts.length > 2048 || Buffer.byteLength(JSON.stringify(texts), "utf8") > 1_000_000
            || !texts.every((text) => typeof text === "string" && text.trim().length > 0)) {
            throw new Error("Invalid embedding input");
          }
          if (!texts.length) return [];
          // Credential resolution runs for every batch/query; the shared auth class owns refresh.
          const credential = await deps.auth.credential(agentId);
          assertCurrent();
          const response = await (deps.fetcher ?? fetch)(`${search.remote.baseUrl}/embeddings`, {
            method: "POST", redirect: "error",
            headers: {
              "Content-Type": "application/json", Authorization: `Bearer ${credential.token}`,
              ...(identity.config.actAs ? { "x-acting-as": identity.config.actAs } : {}),
            },
            body: JSON.stringify({ model: choice.model, input: texts }),
            signal: opts?.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
          });
          assertCurrent();
          if (!response.ok) {
            await response.body?.cancel();
            if (response.status === 401 || response.status === 403) deps.auth.invalidate(agentId, credential.token);
            throw new InferenceAuthError(agentId, "embedding request refused", response.status);
          }
          const body = await response.json() as { data?: Array<{ index?: number; embedding?: number[] }> };
          assertCurrent();
          const rows = body?.data;
          if (!Array.isArray(rows) || rows.length !== texts.length) throw new Error("Invalid vectors");
          const ordered = [...rows].sort((a, b) => Number(a.index) - Number(b.index));
          const dimensions = ordered[0]?.embedding?.length;
          if (!dimensions || !ordered.every((row, i) => row.index === i && Array.isArray(row.embedding)
            && row.embedding.length === dimensions && row.embedding.every(Number.isFinite))) throw new Error("Invalid vectors");
          return ordered.map((row) => row.embedding!);
        } catch (error) {
          // Upstream diagnostics/fetch errors can contain credentials. Never retain them.
          const status = error instanceof InferenceAuthError ? error.status : undefined;
          throw new InferenceAuthError(agentId, "embeddings unavailable; keyword-only recall required", status);
        }
      };
      return {
        provider: {
          id: MEMORY_PROVIDER_ID, model: choice.model,
          embed: async (input: string | { text: string }, opts?: EmbedOptions) => (await embedBatch([input], opts))[0],
          embedBatch,
        },
        // Stable identity only: neither cached JWT nor headers enter the index key.
        runtime: { id: MEMORY_PROVIDER_ID, cacheKeyData: {
          baseUrl: search.remote.baseUrl, model: choice.model, connector: choice.connector,
          agentId, did: owner.config.did, actAs: owner.config.actAs ?? null,
        } },
      };
    },
  };
}

/** Explicit remote providers never implicitly use FTS in the pinned host. */
export function createMemorySearchFallback(config: MemoryEmbeddingConfig, deps: MemoryDependencies, getConfig: () => any) {
  return async (event: any, ctx: { agentId?: string; sessionKey?: string }) => {
    const agentId = ctx.agentId;
    if (event.toolName !== "memory_search" || !agentId || !Object.hasOwn(config.memoryEmbeddings ?? {}, agentId)
      || !ctx.sessionKey?.startsWith(`agent:${agentId}:`)) return;
    const details = event.result?.details;
    // A policy/tool error is not an embedding outage and must never be bypassed.
    if (event.isError || event.result?.isError || !details?.unavailable) return;
    // Never broaden transcript/wiki recall into workspace recall under the same request.
    if (event.args?.corpus && !["memory", "all"].includes(event.args.corpus)) return;
    let identity: AgentIdentity | undefined;
    try {
      if (!deps.isActive()) return;
      await deps.prepareIdentities();
      identity = deps.auth.identity(agentId);
      const cfg = getConfig();
      const globalSearch = cfg?.memory?.search;
      const localSearch = cfg?.agents?.entries?.[agentId]?.memory?.search;
      if ((localSearch?.enabled ?? globalSearch?.enabled) === false
        || (localSearch?.provider ?? globalSearch?.provider) !== MEMORY_PROVIDER_ID) return;
      const sources = localSearch?.sources ?? globalSearch?.sources;
      if (Array.isArray(sources) && sources.length && !sources.includes("memory")) return;
      const results = await searchWorkspaceKeywords(deps.resolveWorkspace(cfg, agentId), event.args);
      if (!deps.isActive() || deps.auth.identity(agentId) !== identity) return;
      const result = {
        results, mode: "keyword-only", provider: MEMORY_PROVIDER_ID,
        warning: "Semantic embeddings unavailable. Keyword-only search of this agent's MEMORY.md and memory/*.md; no transcript or wiki recall.",
      };
      return { result: { content: [{ type: "text", text: JSON.stringify(result) }], details: result } };
    } catch {
      // No identity substitution, raw upstream diagnostic, or filesystem error escapes.
      return;
    }
  };
}
