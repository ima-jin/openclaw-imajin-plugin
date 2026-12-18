import { randomBytes } from "node:crypto";
import { validAgentConfig, type AgentIdentity } from "./agent-identities.js";

export interface GithubGrantSelection {
  grantId: string;
  ownerDid: string;
  audienceDid: string;
}
export interface GithubTokenRequest extends GithubGrantSelection {
  scope: "github:read" | "github:write";
}
export interface GithubCredential {
  readonly token: string;
  readonly expiresAt: number;
}
export class GithubAuthError extends Error {
  constructor(detail: string, readonly status?: number) {
    super(`Imajin GitHub: ${detail}`);
    this.name = "GithubAuthError";
  }
}
interface Entry {
  agentId: string;
  identity: AgentIdentity;
  cached?: GithubCredential;
  pending?: Promise<GithubCredential>;
}
const AUDIENCE = "imajin:apps";
const REFRESH_SKEW_MS = 60_000;

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

function selection(request: GithubTokenRequest): GithubGrantSelection {
  if (!request || !["github:read", "github:write"].includes(request.scope)
    || ![request.grantId, request.ownerDid, request.audienceDid].every(
      (value) => typeof value === "string" && value.length > 0 && value.length <= 256,
    )) throw new GithubAuthError("invalid grant selection");
  return { grantId: request.grantId, ownerDid: request.ownerDid, audienceDid: request.audienceDid };
}

/** Internal cache only: no tools, command/env injection, files, or inference entries. */
export class AgentGithubAuth {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly nodeUrl: string | undefined,
    private readonly getIdentity: (agentId: string) => AgentIdentity | undefined,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
    private readonly now: () => number = Date.now,
  ) {}

  private identity(agentId: string): AgentIdentity {
    if (typeof agentId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agentId)) {
      throw new GithubAuthError("calling agent identity required");
    }
    const identity = this.getIdentity(agentId);
    if (!identity || !validAgentConfig(agentId, identity.config) || identity.signer.did !== identity.config.did) {
      throw new GithubAuthError("calling agent identity unavailable");
    }
    return identity;
  }

  async credential(agentId: string, request: GithubTokenRequest, rejectedToken?: string): Promise<GithubCredential> {
    const identity = this.identity(agentId);
    // Snapshot mutable caller input before the first await.
    const github = selection(request);
    const scope = request.scope;
    const key = JSON.stringify([agentId, identity.config.did, identity.config.actAs ?? null,
      AUDIENCE, scope, github.grantId, github.ownerDid, github.audienceDid]);
    let entry = this.entries.get(key);
    if (entry?.identity !== identity) {
      entry = { agentId, identity };
      this.entries.set(key, entry);
    }
    // A late rejection must not discard another invocation's newer token.
    if (rejectedToken && entry.cached?.token === rejectedToken) entry.cached = undefined;
    if ((entry.cached?.expiresAt ?? 0) - REFRESH_SKEW_MS > this.now()) return entry.cached!;
    const current = entry;
    current.pending ??= this.mint(identity, github, scope).then((credential) => {
      current.cached = credential;
      return credential;
    }).finally(() => { current.pending = undefined; });
    const credential = await current.pending;
    if (this.identity(agentId) !== identity || this.entries.get(key) !== current) {
      throw new GithubAuthError("identity runtime changed during token mint");
    }
    return credential;
  }

  forget(agentId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.agentId === agentId) this.entries.delete(key);
    }
  }
  clear(): void {
    this.entries.clear();
  }

  private async mint(
    identity: AgentIdentity, github: GithubGrantSelection, scope: GithubTokenRequest["scope"],
  ): Promise<GithubCredential> {
    if (!this.nodeUrl) throw new GithubAuthError("nodeUrl is required");
    const appDid = identity.config.did;
    const startedAt = this.now();
    try {
      const nonce = randomBytes(16).toString("hex");
      const timestamp = new Date(startedAt).toISOString();
      const challenge = JSON.stringify(["github-agent-token:v1", appDid, appDid,
        nonce, timestamp, scope, null, github.grantId, github.ownerDid, github.audienceDid]);
      const signature = await identity.signer.signChallenge(challenge);
      const response = await this.fetcher(`${trimTrailingSlashes(this.nodeUrl)}/auth/api/apps/token`, {
        method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        body: JSON.stringify({ appDid, principalDid: appDid, scope, github, nonce, timestamp, signature }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new GithubAuthError("app-token mint refused", response.status);
      }
      return validateCredential(await response.json(), appDid, scope, github, startedAt, this.now());
    } catch (error) {
      if (error instanceof GithubAuthError) throw error;
      // Transport, signer and parser exceptions can echo credentials; retain no cause.
      throw new GithubAuthError("app-token mint unavailable or invalid response");
    }
  }
}

function validateCredential(
  value: unknown,
  appDid: string, scope: string, github: GithubGrantSelection, startedAt: number, now: number,
): GithubCredential {
  if (!value || typeof value !== "object") throw new Error("Invalid mint response");
  const minted = value as { token?: unknown; expiresIn?: unknown; scopes?: unknown };
  if (typeof minted?.token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(minted.token)
    || typeof minted.expiresIn !== "number" || !Number.isFinite(minted.expiresIn)
    || minted.expiresIn <= 0 || minted.expiresIn > 600
    || !Array.isArray(minted.scopes) || minted.scopes.length !== 1 || minted.scopes[0] !== scope) {
    throw new Error("Invalid mint response");
  }
  const [head, payload] = minted.token.split(".");
  const header = JSON.parse(Buffer.from(head, "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  const bound = claims?.github_grant;
  if (header?.typ !== "app+jwt" || header.alg !== "EdDSA"
    || claims?.azp !== appDid || claims.sub !== appDid || claims.aud !== AUDIENCE
    || claims.scope !== scope || typeof claims.attestationId !== "string" || !claims.attestationId
    || !bound || Object.keys(bound).length !== 3 || bound.grantId !== github.grantId
    || bound.ownerDid !== github.ownerDid || bound.audienceDid !== github.audienceDid
    || typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
    throw new Error("Invalid agent app token");
  }
  const expiresAt = Math.min(claims.exp * 1000, startedAt + minted.expiresIn * 1000);
  if (expiresAt <= now) throw new Error("Expired mint response");
  // Decoding checks response shape only. The kernel verifies signatures/live authority.
  return Object.freeze({ token: minted.token, expiresAt });
}
