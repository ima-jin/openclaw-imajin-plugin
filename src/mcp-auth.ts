import { randomBytes } from "node:crypto";
import type { AgentIdentity } from "./agent-identities.js";
import { AgentInferenceAuth } from "./inference-auth.js";

export const MCP_CALLER_BLOCKER =
  "MCP caller identity unavailable: OpenClaw's connection resolver exposes the message requester, " +
  "not the calling agentId, and has no per-request credential refresh hook; agent-mode MCP tools are not ready (#152)";

export class McpAuthError extends Error {
  constructor(readonly status?: number) {
    super("MCP calling-agent authentication unavailable; configure agents.<id> with its own sealed identity and self-context MCP grant");
    this.name = "McpAuthError";
  }
}

function endpointKey(url: URL): string {
  let end = url.pathname.length;
  while (end > 0 && url.pathname.codePointAt(end - 1) === 47) end--;
  return `${url.origin}${url.pathname.slice(0, end)}`;
}

function sameEndpoint(left: string, right: string): boolean {
  try {
    return endpointKey(new URL(left)) === endpointKey(new URL(right));
  } catch {
    return false;
  }
}

interface Credential {
  token: string;
  expiresAt: number;
}

interface Entry {
  identity: AgentIdentity;
  context: string;
  cached?: Credential;
  pending?: Promise<Credential>;
}

/** Separate audience/cache from inference; credentials never enter host config. */
export class AgentMcpAuth {
  private readonly identities: AgentInferenceAuth;
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly nodeUrl: string | undefined,
    getIdentity: (agentId: string) => AgentIdentity | undefined,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
    private readonly now: () => number = Date.now,
  ) {
    this.identities = new AgentInferenceAuth(nodeUrl, getIdentity);
  }

  clear(): void {
    this.entries.clear();
  }

  private identity(agentId: string | undefined): AgentIdentity {
    try {
      return this.identities.identity(agentId);
    } catch {
      throw new McpAuthError();
    }
  }

  private entry(agentId: string): Entry {
    const identity = this.identity(agentId);
    const context = JSON.stringify([identity.config.did, identity.config.actAs ?? null]);
    let entry = this.entries.get(agentId);
    if (entry?.identity !== identity || entry.context !== context) {
      entry = { identity, context };
      this.entries.set(agentId, entry);
    }
    return entry;
  }

  private assertCurrent(agentId: string, entry: Entry): void {
    if (this.entry(agentId) !== entry) throw new McpAuthError();
  }

  private async credential(agentId: string, entry: Entry): Promise<Credential> {
    this.assertCurrent(agentId, entry);
    if (entry.cached && entry.cached.expiresAt - 60_000 > this.now()) return entry.cached;
    entry.pending ??= this.mint(entry.identity).then((credential) => {
      this.assertCurrent(agentId, entry);
      entry.cached = credential;
      return credential;
    }).finally(() => { entry.pending = undefined; });
    return entry.pending;
  }

  /** Only the status probe's read-only RPCs; not a replacement host tool client. */
  probeFetch(agentId: string | undefined, mcpUrl: string): typeof fetch {
    return async (input, init) => {
      try {
        const identity = this.identity(agentId);
        const entry = this.entry(agentId!);
        const rpc = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        if (String(input) !== mcpUrl || init?.method !== "POST"
          || !["initialize", "notifications/initialized", "tools/list"].includes(rpc?.method)) {
          throw new McpAuthError();
        }
        const target = new URL(mcpUrl);
        if (!safeEndpoint(target)) throw new McpAuthError();
        const original = new Headers(init.headers);
        const headers = new Headers();
        for (const name of ["content-type", "accept", "mcp-protocol-version", "mcp-session-id"]) {
          const value = original.get(name);
          if (value !== null) headers.set(name, value);
        }
        const send = async (credential: Credential) => {
          this.assertCurrent(agentId!, entry);
          headers.set("Authorization", `Bearer ${credential.token}`);
          if (identity.config.actAs) headers.set("x-acting-as", identity.config.actAs);
          const response = await this.fetcher(mcpUrl, {
            method: "POST", body: init.body, headers: new Headers(headers),
            redirect: "error", credentials: "omit",
            signal: init.signal ?? AbortSignal.timeout(5_000),
          });
          try {
            this.assertCurrent(agentId!, entry);
          } catch {
            await response.body?.cancel();
            throw new McpAuthError();
          }
          return response;
        };
        const credential = await this.credential(agentId!, entry);
        const response = await send(credential);
        if (response.status !== 401) return response;
        const body = await response.clone().json().catch(() => undefined) as { error?: string } | undefined;
        if (body?.error !== "invalid_agent_credential") return response;
        await response.body?.cancel();
        // A late rejection cannot evict a newer token or any other caller.
        if (entry.cached?.token === credential.token) entry.cached = undefined;
        return await send(await this.credential(agentId!, entry));
      } catch (error) {
        if (error instanceof McpAuthError) throw error;
        // Transport/provider errors can contain headers, tokens and private material.
        throw new McpAuthError();
      }
    };
  }

  private async mint(identity: AgentIdentity): Promise<Credential> {
    try {
      if (!this.nodeUrl) throw new McpAuthError();
      const root = new URL(this.nodeUrl);
      if (!safeEndpoint(root)) throw new McpAuthError();
      const metadataResponse = await this.fetcher(new URL("/.well-known/oauth-protected-resource", root), {
        redirect: "error", credentials: "omit", signal: AbortSignal.timeout(5_000),
      });
      if (!metadataResponse.ok) {
        await metadataResponse.body?.cancel();
        throw new McpAuthError(metadataResponse.status);
      }
      const metadata = await metadataResponse.json() as { resource?: unknown; scopes_supported?: unknown };
      if (typeof metadata.resource !== "string" || !safeEndpoint(new URL(metadata.resource))
        || new URL(metadata.resource).pathname !== "/mcp"
        || !Array.isArray(metadata.scopes_supported) || metadata.scopes_supported.length === 0
        || !metadata.scopes_supported.every((scope) => typeof scope === "string" && scope.length > 0)) {
        throw new McpAuthError();
      }
      const appDid = identity.config.did;
      const nonce = randomBytes(16).toString("hex");
      const timestamp = new Date(this.now()).toISOString();
      const signature = await identity.signer.signChallenge(`${appDid}:${appDid}:${nonce}:${timestamp}`);
      const response = await this.fetcher(new URL("/auth/api/apps/token", root), {
        method: "POST", redirect: "error", credentials: "omit",
        headers: { "Content-Type": "application/json" },
        // Omit scope: the kernel returns only this caller's approved scope set.
        body: JSON.stringify({ appDid, principalDid: appDid, aud: metadata.resource, nonce, timestamp, signature }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new McpAuthError(response.status);
      }
      const minted = await response.json() as { token?: unknown; expiresIn?: unknown; scopes?: unknown };
      const supported = new Set<string>(metadata.scopes_supported);
      if (typeof minted.token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(minted.token)
        || typeof minted.expiresIn !== "number" || !Number.isFinite(minted.expiresIn) || minted.expiresIn <= 0
        || !Array.isArray(minted.scopes) || !minted.scopes.every((scope) => typeof scope === "string")
        || !minted.scopes.some((scope) => supported.has(scope))) {
        throw new McpAuthError();
      }
      const [head, payload] = minted.token.split(".");
      const header = JSON.parse(Buffer.from(head, "base64url").toString("utf8"));
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      const scopes = new Set(minted.scopes);
      if (header?.typ !== "app+jwt" || header.alg !== "EdDSA"
        || claims?.azp !== appDid || claims.sub !== appDid || claims.aud !== metadata.resource
        || typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp * 1000 <= this.now()
        || typeof claims.scope !== "string" || claims.scope.split(/\s+/).length !== scopes.size
        || !claims.scope.split(/\s+/).every((scope: string) => scopes.has(scope))) throw new McpAuthError();
      // Decoding is a shape guard; the kernel owns signature and authorization verification.
      return { token: minted.token, expiresAt: Math.min(claims.exp * 1000, this.now() + minted.expiresIn * 1000) };
    } catch (error) {
      if (error instanceof McpAuthError) throw error;
      throw new McpAuthError();
    }
  }
}

function safeEndpoint(url: URL): boolean {
  return !url.username && !url.password && !url.search && !url.hash
    && (url.protocol === "https:" || (url.protocol === "http:"
      && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)));
}

/** The present SDK cannot bind an MCP transport to an agent. Refuse instead of guessing. */
export function registerMcpCallerGuard(api: any, mcpUrl: string): void {
  const servers = api.config?.mcp?.servers;
  if (!servers || typeof servers !== "object") return;
  for (const [serverName, raw] of Object.entries(servers)) {
    const server = raw as { url?: unknown } | null;
    if (typeof server?.url !== "string" || !sameEndpoint(server.url, mcpUrl)) continue;
    if (typeof api.registerMcpServerConnectionResolver !== "function") {
      throw new TypeError(MCP_CALLER_BLOCKER);
    }
    api.registerMcpServerConnectionResolver({
      serverName,
      resolve: () => { throw new Error(MCP_CALLER_BLOCKER); },
    });
  }
}
