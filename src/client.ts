/**
 * Imajin Node API client.
 *
 * Authenticates via Ed25519 challenge-response (no API keys).
 * Signs challenges with the agent's keypair to get a session cookie.
 */

import { createHash } from "node:crypto";
import { canonicalize } from "./approval-bridge.js";
import type { UsageRollupAttestation, UsageSummary } from "./usage.js";
import { RemoteMcpRequestError, remoteMcpConnections, validateRemoteMcpCall, type RemoteMcpCall } from "./remote-mcp.js";

const DID_PATTERN = /^did:imajin:[A-Za-z0-9:_-]+$/;

export function validateDid(did: string): boolean {
  return DID_PATTERN.test(did);
}

function extractSessionCookie(header: string | null): string | undefined {
  const cookie = header?.split(";", 1)[0];
  if (!cookie) return undefined;
  const separator = cookie.indexOf("=");
  return separator > 0 && separator < cookie.length - 1 ? cookie : undefined;
}

/** Private material stays behind this capability, never in tool/config objects. */
export interface ImajinSigner {
  did: string;
  publicKey?: string;
  signChallenge: (challenge: string) => Promise<string>;
}

export interface ImajinClientConfig {
  nodeUrl: string;
  did?: string;
  actAs?: string;
  /** Assigned-org delegation header. */
  actAsHeader?: "X-Acting-As";
  signer?: ImajinSigner;
  /** Optional restricted transport for non-tool secret resolution. */
  transport?: typeof fetch;
}
export type CloudflareResource = "dns" | "settings" | "ssl" | "cache-rules" | "custom-hostnames" | "bulk" | "history" | "classification";

const CLOUDFLARE_CONFLICT_MESSAGES: Record<string, string> = {
  credential_unavailable: "token not sealed for this zone — seal it on /jin",
  proxy_approval_required: "Proxy changes require classification and a human countersignature on /jin. Use proxy_set or bulk_proxy to preview, then dryRun:false to request approval. DNS creation is DNS-only; omit proxied from dns_create/dns_update.",
  disable_proxy_before_edit: "Before changing the name, type or target of a proxied record, disable its proxy through proxy_set or bulk_proxy and wait for a human countersignature on /jin. Then retry the DNS edit.",
  proxy_classification_blocks: "The current classification blocks this proxy-on change. Read classification for blocking routes and remedies; do not retry unchanged or bypass classification. Proxy-off remediation remains available through the approval rail.",
};

export class CloudflareRequestError extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    let message = `Cloudflare request failed (${status}): ${code}`;
    if (status === 403) message = "no Cloudflare authority for this zone — grant it on /jin";
    if (status === 409 && Object.hasOwn(CLOUDFLARE_CONFLICT_MESSAGES, code)) {
      message = `${code}: ${CLOUDFLARE_CONFLICT_MESSAGES[code]}`;
    }
    super(message);
  }
}

export interface ImajinIdentity {
  did: string;
  handle?: string;
  scope: string;
  subtype: string;
  displayName?: string;
  name?: string | null;
  tier?: string;
  /**
   * Hex-encoded Ed25519 public key currently registered for this DID (#44).
   * Present on both `GET /registry/api/identity/:did` (`registry/api/
   * identity/[did]/route.ts`'s `publicKey` compat field) and `GET /auth/api/
   * identity/:did` in `ima-jin/imajin-ai` — the plugin's EXISTING DID
   * resolution surface, reused by `src/operator-signature.ts`'s
   * `createIdentityClientOperatorKeyResolver` to verify an operator's
   * countersignature rather than adding a second resolver. Absent for a
   * soft/stub identity (no real key yet).
   */
  publicKey?: string;
}

export interface ImajinAttestation {
  id: string;
  type: string;
  issuer: string;
  subject: string;
  claim: Record<string, unknown>;
  signature: string;
  timestamp: string;
}

export interface ImajinTransaction {
  id: string;
  amount: number;
  currency: string;
  from: string;
  to: string;
  fairManifest?: FairManifest;
  timestamp: string;
}

export interface FairManifest {
  shares: Array<{
    did: string;
    label: string;
    amount: number;
    percentage: number;
  }>;
  fees: Array<{
    type: string;
    amount: number;
    recipient: string;
  }>;
}

export interface SearchResult {
  did: string;
  type?: string;
  displayName?: string;
  name?: string | null;
  handle?: string | null;
  scope: string;
  subtype: string | null;
  relevance?: number;
}

export interface ImajinConnection {
  did: string;
  podId: string;
  joinedAt: string;
  podName: string;
  handle: string | null;
  name: string | null;
}

export interface IncomingConnectionRequest {
  id: string;
  code: string;
  fromDid: string;
  toDid: string;
  delivery: "direct";
  status: "pending";
}

const INVITE_CODE = /^[A-Za-z0-9_-]{1,128}$/;

export class ConnectionSendError extends Error {}

export interface DirectConnectionInput {
  recipient: string;
  note?: string;
}

/** Exact selectors only; never fuzzy-search names or accept email delivery. */
export function directConnectionInput(recipient: unknown, note?: unknown): DirectConnectionInput {
  if (typeof recipient !== "string") throw new ConnectionSendError("Connection request requires a DID or exact handle");
  const target = recipient.trim();
  if (!validateDid(target) && !/^@?[a-z0-9._-]{3,30}$/i.test(target)) {
    throw new ConnectionSendError("Connection request requires a DID or exact handle");
  }
  if (note !== undefined && (typeof note !== "string" || note.length > 280)) {
    throw new ConnectionSendError("Connection request note must be at most 280 characters");
  }
  return { recipient: target, ...(note === undefined ? {} : { note: note as string }) };
}

function isIncomingConnectionRequest(value: unknown): value is IncomingConnectionRequest {
  if (!value || typeof value !== "object") return false;
  const row = value as IncomingConnectionRequest;
  return typeof row.id === "string" && row.id.length > 0
    && typeof row.code === "string" && INVITE_CODE.test(row.code)
    && typeof row.fromDid === "string" && validateDid(row.fromDid)
    && typeof row.toDid === "string" && validateDid(row.toDid)
    && row.delivery === "direct" && row.status === "pending";
}

export interface MediaAsset {
  id: string;
  url: string;
  filename: string;
  mimeType: string;
  size: number;
  hash: string;
  createdAt: string;
  classification?: string;
}

// --- Warp Cloud Agent dispatch (#1428 / #1619) ---

/** A per-server MCP config passed through to Warp verbatim (Warp owns the schema). */
export interface WarpMcpServer {
  url: string;
  headers?: Record<string, string>;
}

/**
 * Input for a Warp cloud-agent dispatch. Mirrors the kernel `/warp/api/dispatch`
 * body. Only `prompt` is required; everything else is optional passthrough.
 */
export interface WarpDispatchInput {
  prompt: string;
  title?: string;
  /** Overrides the `{username}-jin` run tag. */
  name?: string;
  modelId?: string;
  basePrompt?: string;
  environmentId?: string;
  /** Exact self-hosted worker ID; kernel-owned validation, with no default or fallback. */
  host?: string;
  /**
   * Continue an existing conversation (#1939). Warp resumes from where a
   * prior run under this conversation left off.
   */
  conversationId?: string;
  /**
   * Parent run id for an orchestration hierarchy (#1939). The parent run
   * must exist and be visible to the acting principal's own key.
   */
  parentRunId?: string;
  /** Versioned SKILL.md as the agent payload, e.g. "owner/repo:skill". */
  skillSpec?: string;
  /** Map keyed by server name (NOT an array), per Warp's schema. */
  mcpServers?: Record<string, WarpMcpServer>;
  /** Attach the OAuth-protected mcp.imajin.ai server (defaults off server-side). */
  attachImajinMcp?: boolean;
  computerUseEnabled?: boolean;
}

/** A Warp cloud-agent run as surfaced by the kernel (lifecycle + link, never the key). */
export interface WarpAgentRun {
  runId: string;
  state: string;
  sessionLink: string | null;
  title: string | null;
  configName: string | null;
  /** Kernel projection of config.worker_host; absent/null for legacy or hosted runs. */
  host?: string | null;
  /** Raw Warp credits, not USD; fields may be null while a run is in progress. */
  requestUsage?: {
    inferenceCost?: number | null;
    computeCost?: number | null;
    platformCost?: number | null;
  } | null;
  /**
   * The kernel's list/get responses also carry these (see `WarpAgentRun` in
   * ima-jin/imajin-ai `apps/kernel/src/lib/warp/dispatch.ts`). The compact view
   * drops statusMessage and artifact data; other kernel fields pass through.
   */
  statusMessage?: { message: string; errorCode: string | null; retryable: boolean | null } | null;
  artifacts?: Array<{
    artifactType: string | null;
    createdAt: string | null;
    data: Record<string, unknown> | null;
  }>;
}

// --- Warp post-dispatch run control (#1639, plugin surface #1) ---

/** Query mode for a follow-up — Warp does not infer this, so it must be stated. */
export type WarpFollowupMode = "normal" | "plan" | "orchestrate";

/** Acknowledgement that the kernel accepted a cancellation request. */
export interface WarpRunCancellation {
  runId: string;
  cancelled: true;
}

/** Input for {@link ImajinClient.sendWarpFollowup}. */
export interface SendWarpFollowupInput {
  /** The message to deliver to the run. Required and non-empty. */
  message: string;
  /** Defaults to the kernel's own default (`normal`) when omitted. */
  mode?: WarpFollowupMode;
  /**
   * Resume a terminal run via Warp's cloud-to-cloud handoff (#1939). Defaults
   * to false — the kernel refuses a terminal run unless this is explicitly
   * true, so a follow-up cannot accidentally wake a finished run back up.
   */
  resume?: boolean;
}

/** Acknowledgement that the kernel accepted a follow-up — not the resulting run state. */
export interface WarpFollowupAck {
  runId: string;
  accepted: true;
}

/** Filters for {@link ImajinClient.listWarpRuns}. Every field is optional. */
export interface ListWarpRunsInput {
  /** Warp `config.name` — the `{username}-jin` tag a dispatch was stamped with. */
  name?: string;
  /** Match any of these run states (`QUEUED`, `INPROGRESS`, `SUCCEEDED`, …). */
  states?: string[];
  environmentId?: string;
  /** RFC-3339 lower bound on `created_at`. */
  createdAfter?: string;
  /** 1–500; the kernel defaults to 20. */
  limit?: number;
  /** `nextCursor` from a previous page. */
  cursor?: string;
  /**
   * Filter to descendants of this run id (#1939) — the kernel's own
   * `ancestorRunId` lineage passthrough to Warp's `?ancestor_run_id=`.
   */
  ancestorRunId?: string;
}

/** One page of {@link ImajinClient.listWarpRuns} results. */
export interface WarpRunListPage {
  runs: WarpAgentRun[];
  hasNextPage: boolean;
  nextCursor: string | null;
}

/** A run's raw transcript, as surfaced by the kernel. */
export interface WarpRunTranscript {
  runId: string;
  content: string;
  contentType: string | null;
  truncated: boolean;
}

/** Full kernel-redacted environment record; provider fields remain intact. */
export interface WarpEnvironment extends Record<string, unknown> {
  id: string;
  name: string | null;
  image: string | null;
  repos: Record<string, unknown>[];
  setupCommands: string[];
  config: Record<string, unknown>;
}

export interface WarpEnvironmentList extends Record<string, unknown> {
  environments: WarpEnvironment[];
}

export interface ImajinAuthStatus {
  ok: boolean;
  at: string;
  error?: string;
}

export class ImajinClient {
  private readonly transport: typeof fetch;
  private baseUrl: string;
  private did?: string;
  private actAs?: string;
  private readonly actAsHeader: "X-Acting-As";
  private sessionCookie?: string;
  private sessionExpiresAt?: number;
  private readonly signer?: ImajinSigner;
  private authenticating?: Promise<void>;
  private lastAuth?: ImajinAuthStatus;

  constructor(config: ImajinClientConfig) {
    this.transport = config.transport ?? ((...args) => fetch(...args));
    this.baseUrl = config.nodeUrl.replace(/\/$/, "");
    this.did = config.did;
    this.actAs = config.actAs;
    this.actAsHeader = config.actAsHeader ?? "X-Acting-As";
    this.signer = config.signer;
    if (this.signer && this.signer.did !== this.did) {
      throw new Error("Imajin signer DID does not match configured identity");
    }
  }

  // --- Auth ---

  /** In-memory metadata only: never loads a key or authenticates for status. */
  identityStatus() {
    const publicKey = this.signer?.publicKey;
    return {
      did: this.did,
      actAs: this.actAs,
      publicKey: publicKey
        ? createHash("sha256").update(Buffer.from(publicKey, "hex")).digest("hex").slice(0, 12)
        : null,
      auth: this.lastAuth ? { ...this.lastAuth } : null,
    };
  }

  /**
   * Authenticate with the Imajin node via challenge-response.
   * 1. POST /auth/api/login/challenge with our DID
   * 2. Sign the challenge with our private key
   * 3. POST /auth/api/login/verify with challengeId + signature
   * 4. Extract session cookie from response
   */
  async authenticate(): Promise<void> {
    this.authenticating ??= this.authenticateSession().finally(() => {
      this.authenticating = undefined;
    });
    await this.authenticating;
  }

  /** Reused by this identity's WS transport; never shared across agents. */
  async authenticatedCookie(): Promise<string> {
    await this.authenticate();
    if (!this.sessionCookie) throw new Error("Imajin auth returned no session cookie");
    return this.sessionCookie;
  }

  invalidateAuthentication(): void {
    this.sessionCookie = undefined;
    this.sessionExpiresAt = undefined;
  }

  private async authenticateSession(): Promise<void> {
    // Skip if session is still valid (with 5 min buffer)
    if (
      this.sessionCookie &&
      this.sessionExpiresAt &&
      Date.now() < this.sessionExpiresAt - 300_000
    ) {
      return;
    }

    try {
      await this.authenticateAttempt();
      this.lastAuth = { ok: true, at: new Date().toISOString() };
    } catch (err) {
      // Neither response bodies nor signer/parser errors are safe to expose.
      this.lastAuth = { ok: false, at: new Date().toISOString(), error: "Authentication failed" };
      throw err;
    }
  }

  private async authenticateAttempt(): Promise<void> {
    if (!this.signer) throw new Error("Agent signing identity unavailable");
    const did = this.signer.did;

    // Step 1: Request challenge
    const challengeRes = await this.transport(`${this.baseUrl}/auth/api/login/challenge`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ did }),
    });

    if (!challengeRes.ok) {
      const err = await challengeRes.text();
      throw new Error(`Auth challenge failed (${challengeRes.status}): ${err}`);
    }

    const { challengeId, challenge, expiresAt } = (await challengeRes.json()) as {
      challengeId: string;
      challenge: string;
      expiresAt: string;
    };

    // Step 2: Sign the challenge
    const signature = await this.signer.signChallenge(challenge);

    // Step 3: Verify signature
    const verifyRes = await this.transport(`${this.baseUrl}/auth/api/login/verify`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ challengeId, signature }),
    });

    if (!verifyRes.ok) {
      const err = await verifyRes.text();
      throw new Error(`Auth verify failed (${verifyRes.status}): ${err}`);
    }

    // Step 4: Extract session cookie
    const cookie = extractSessionCookie(verifyRes.headers.get("set-cookie"));
    if (!cookie) {
      throw new Error("Imajin auth returned no session cookie");
    }
    if (cookie) this.sessionCookie = cookie;

    // Session expires when the challenge would have expired (5 min),
    // but the JWT likely has a longer TTL. Refresh conservatively.
    this.sessionExpiresAt = new Date(expiresAt).getTime() + 3600_000; // assume 1hr session
  }

  /**
   * Ensure we're authenticated, then return headers with session cookie.
   */
  private async authHeaders(opts?: { onBehalfOf?: string }): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (this.signer) {
      await this.authenticate();
      if (this.sessionCookie) {
        headers["Cookie"] = this.sessionCookie;
      }
    }
    if (this.did) {
      headers["X-Agent-DID"] = this.did;
    }
    // "self" sentinel suppresses actAs for this one call — the request
    // authenticates as the agent's bare session with no delegation header.
    // This is authoring-as-self, not a delegation (#1545).
    const delegationTarget = opts?.onBehalfOf === "self"
      ? undefined
      : (opts?.onBehalfOf ?? this.actAs);
    if (delegationTarget) {
      if (!validateDid(delegationTarget)) {
        throw new Error(`Invalid DID format for onBehalfOf: ${delegationTarget}`);
      }
      headers[this.actAsHeader] = delegationTarget;
    }
    return headers;
  }

  // --- Identity ---

  async lookupIdentity(query: string): Promise<ImajinIdentity | null> {
    const target = query.trim();
    if (validateDid(target)) return this.lookupIdentityByDid(target);
    if (target.startsWith("did:")) throw new Error(`Invalid DID format: ${target}`);
    const results = await this.search(target);
    const normalized = target.toLowerCase();
    const match = results.find((row) => row.handle?.toLowerCase() === normalized)
      ?? results.find((row) => row.name?.toLowerCase() === normalized)
      ?? results[0];
    return match ? this.lookupIdentityByDid(match.did) : null;
  }

  private async lookupIdentityByDid(did: string): Promise<ImajinIdentity | null> {
    const res = await this.requestRaw(`/auth/api/lookup/${encodeURIComponent(did)}`);
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Imajin API ${res.status}: ${res.text}`);
    }
    const identity = JSON.parse(res.text) as ImajinIdentity;
    return { ...identity, displayName: identity.name ?? identity.displayName };
  }

  async getIdentity(did: string, onBehalfOf?: string): Promise<ImajinIdentity | null> {
    const res = await this.get(`/registry/api/identity/${encodeURIComponent(did)}`, { onBehalfOf });
    // The public kernel resolver returns a flat DID Document (#1443), not
    // {identity}. Retain compatibility with older wrapped responses (#68).
    const response = res as Record<string, unknown>;
    if ("identity" in response) return (response.identity as ImajinIdentity) ?? null;
    return response.did === did ? response as unknown as ImajinIdentity : null;
  }

  /**
   * `serviceOf` for an agent DID (RFC-31 v2, ima-jin/imajin-ai#2407): the
   * principal DIDs this agent is bound to. `GET /auth/api/identity/:agentDid`
   * only returns the field to an authenticated party to the relation (the
   * agent itself, called here with its own session), so an absent field is
   * `null` (unverifiable), never `[]`. Used by the session command executor
   * (#51) to confirm a command's principal is really served by this agent.
   */
  async getServiceOf(agentDid: string): Promise<string[] | null> {
    const res = await this.get(`/auth/api/identity/${encodeURIComponent(agentDid)}`);
    const record = res as Record<string, unknown>;
    const identity = (record.identity as Record<string, unknown> | undefined) ?? record;
    const serviceOf = identity.serviceOf;
    if (!Array.isArray(serviceOf)) return null;
    return serviceOf.filter((entry): entry is string => typeof entry === "string");
  }

  async getConnections(did: string, onBehalfOf?: string): Promise<ImajinConnection[]> {
    if (!validateDid(did)) throw new Error(`Invalid DID format: ${did}`);
    const actingDid = await this.resolveActingDid(onBehalfOf);
    if (onBehalfOf !== undefined && actingDid !== did) {
      throw new Error("connections query must match the onBehalfOf principal");
    }
    // The list route reads the effective principal, not a DID path/query parameter.
    // The kernel enforces connections:read delegation for another principal.
    const principal = actingDid === did ? onBehalfOf : did;
    const res = await this.get<{ connections?: ImajinConnection[] }>(
      "/connections/api/connections", { onBehalfOf: principal },
    );
    return res.connections ?? [];
  }

  /** Incoming requests belong to the agent, never its configured acting identity. */
  async listIncomingConnectionRequests(): Promise<IncomingConnectionRequest[]> {
    const body = await this.connectionRequest("/connections/api/invites?direction=incoming", "GET");
    if (!Array.isArray(body.invites) || !body.invites.every(isIncomingConnectionRequest)) {
      throw new Error("Invalid incoming connection requests response");
    }
    // Explicit projection: notes, labels and unrelated private context are not policy inputs.
    return body.invites.map(({ id, code, fromDid, toDid, delivery, status }) =>
      ({ id, code, fromDid, toDid, delivery, status }));
  }

  async respondToConnectionRequest(code: string, action: "accept" | "decline"): Promise<Record<string, unknown>> {
    if (typeof code !== "string" || !INVITE_CODE.test(code)) throw new Error("Invalid connection request code");
    if (action !== "accept" && action !== "decline") throw new Error("Invalid connection request action");
    const path = `/connections/api/invites/${encodeURIComponent(code)}`;
    return action === "accept"
      ? this.connectionRequest(`${path}/accept`, "POST", {})
      : this.connectionRequest(path, "PATCH", { action: "decline" });
  }

  /** No owner fallback: the expected DID comes from the resolved calling agent. */
  assertConnectionSender(expectedAgentDid: string): void {
    if (!validateDid(expectedAgentDid) || this.did !== expectedAgentDid || this.signer?.did !== expectedAgentDid) {
      throw new ConnectionSendError("Connection request refused: a matching agent-owned signing identity is required; cannot send as the owner");
    }
  }

  async sendDirectConnectionRequest(input: DirectConnectionInput, expectedAgentDid: string): Promise<Record<string, unknown>> {
    this.assertConnectionSender(expectedAgentDid);
    const { recipient, note } = directConnectionInput(input.recipient, input.note);
    return this.connectionRequest("/connections/api/invites", "POST", {
      delivery: "direct",
      ...(validateDid(recipient) ? { toDid: recipient } : { handle: recipient }),
      ...(note === undefined ? {} : { note }),
    }, true);
  }

  private async connectionRequest(
    path: string, method: "GET" | "POST" | "PATCH", body?: unknown, sending = false,
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        this.requestRaw(path, {
          method, body, onBehalfOf: "self", redirect: "error", signal: controller.signal,
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("Connection request timeout"));
          }, 10_000);
        }),
      ]);
      if (sending) {
        const errors: Record<number, string> = {
          401: "Connection request authentication refused (401); authenticate the agent with connections:write",
          403: "Connection request forbidden (403); connections:write or trust-graph authority is missing",
          429: "Connection request throttled by kernel (429); cooldown, pending request or invite cap",
          409: "Connection request conflict (409); already connected or a request is pending",
          404: "Connection request recipient not found (404)",
        };
        if (errors[response.status]) throw new ConnectionSendError(errors[response.status]);
      }
      if (response.status < 200 || response.status >= 300) throw new Error("Request refused");
      const result = JSON.parse(response.text);
      if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid response");
      return result;
    } catch (error) {
      // Never expose auth/transport exceptions or kernel response bodies.
      if (sending) throw error instanceof ConnectionSendError ? error : new ConnectionSendError("Connection request unavailable or refused");
      throw new Error("Connection request unavailable or refused");
    } finally {
      clearTimeout(timer);
    }
  }

  // --- Attestation ---

  /**
   * List attestations for a subject.
   *
   * Endpoint is `/auth/api/attestations` (NOT `/registry/api/attestations` — that
   * route does not exist and 404s). The query param is `subject_did`, and the server
   * returns rows keyed `subject_did`/`issuer_did`; we normalize to the client's
   * `subject`/`issuer` shape. `subject_did` is NOT DID-validated server-side, so a
   * raw CID string is an accepted subject (this is what makes attest-to-CID work).
   */
  async getAttestations(subject: string): Promise<ImajinAttestation[]> {
    const res = await this.get(
      `/auth/api/attestations?subject_did=${encodeURIComponent(subject)}`,
    );
    const rows = ((res as Record<string, unknown>).attestations as Record<string, unknown>[]) ?? [];
    return rows.map((r) => ({
      id: (r.id as string) ?? "",
      type: (r.type as string) ?? "",
      issuer: (r.issuer_did as string) ?? (r.issuerDid as string) ?? "",
      subject: (r.subject_did as string) ?? (r.subjectDid as string) ?? subject,
      claim: (r.payload as Record<string, unknown>) ?? (r.claim as Record<string, unknown>) ?? {},
      signature: (r.signature as string) ?? "",
      timestamp:
        (r.issued_at as string) ?? (r.issuedAt as string) ?? (r.timestamp as string) ?? "",
    }));
  }

  /**
   * Create an attestation.
   *
   * ⚠️ NOT a simple POST. The server (`POST /auth/api/attestations`) requires a body
   * of `{ issuer_did, subject_did, type, context_id?, context_type?, payload?, signature,
   * issued_at? }` where `signature` is an Ed25519 hex signature by the ISSUER over
   * `canonicalize({ subject_did, type, context_id, context_type, payload, issued_at })`,
   * verified against the issuer's registered public key. `type` MUST be one of the
   * server's ATTESTATION_TYPES enum. The old body (`{type, issuer:"", subject, claim}`
   * with no signature) 400s. Wiring the client-side signing (mirroring the auth
   * login-challenge signer) is a follow-up; do NOT call this for a real write until then.
   */
  async createAttestation(
    attestation: Omit<ImajinAttestation, "id" | "signature" | "timestamp">,
    onBehalfOf?: string,
  ): Promise<ImajinAttestation> {
    return this.post<ImajinAttestation>("/auth/api/attestations", attestation, {
      onBehalfOf,
    });
  }

  // --- Settlement ---

  async getBalance(did?: string): Promise<{ mjnx: number; mjn: number }> {
    const target = did ?? this.did;
    if (!target) throw new Error("No DID available for balance check");
    const res = await this.get(`/pay/api/balance/${encodeURIComponent(target)}`);
    return (
      ((res as Record<string, unknown>).balance as { mjnx: number; mjn: number }) ?? {
        mjnx: 0,
        mjn: 0,
      }
    );
  }

  async getTransactions(did?: string, limit = 20): Promise<ImajinTransaction[]> {
    const target = did ?? this.did;
    if (!target) throw new Error("No DID available for transaction lookup");
    const res = await this.get(
      `/pay/api/transactions/${encodeURIComponent(target)}?limit=${limit}`,
    );
    return ((res as Record<string, unknown>).transactions as ImajinTransaction[]) ?? [];
  }

  // --- Discovery ---

  async search(query: string, type?: string): Promise<SearchResult[]> {
    const params = new URLSearchParams({ q: query, limit: "20" });
    const res = await this.get<{ results?: SearchResult[] }>(`/auth/api/search?${params}`);
    const results = res.results ?? [];
    return type ? results.filter((row) => row.scope === type || row.subtype === type) : results;
  }

  // --- Fair ---

  async getFairManifest(transactionId: string): Promise<FairManifest | null> {
    const res = await this.get(`/pay/api/fair/${encodeURIComponent(transactionId)}`);
    return ((res as Record<string, unknown>).manifest as FairManifest) ?? null;
  }

  // --- Media ---

  /**
   * Upload a file to the Imajin media service.
   * Returns the asset metadata including public URL.
   */
  async uploadMedia(
    fileBuffer: Buffer,
    filename: string,
    mimeType: string,
    context?: { app?: string; feature?: string; access?: string },
    onBehalfOf?: string,
  ): Promise<MediaAsset> {
    const headers = await this.authHeaders({ onBehalfOf });
    // Remove Accept header — multipart needs different handling
    delete headers["Accept"];

    const formData = new FormData();
    const blob = new Blob([fileBuffer], { type: mimeType });
    formData.append("file", blob, filename);
    if (context) {
      formData.append("context", JSON.stringify(context));
    }

    const res = await fetch(`${this.baseUrl}/media/api/assets`, {
      method: "POST",
      headers: {
        Cookie: headers["Cookie"] || "",
        ...(headers["X-Agent-DID"] ? { "X-Agent-DID": headers["X-Agent-DID"] } : {}),
        ...(headers["X-Acting-As"] ? { "X-Acting-As": headers["X-Acting-As"] } : {}),
      },
      body: formData,
    });

    if (!res.ok) {
      throw new Error(`Media upload failed (${res.status}): ${await res.text()}`);
    }

    return (await res.json()) as MediaAsset;
  }

  /**
   * List media assets for the authenticated agent (or a specific DID).
   */
  async listMedia(opts?: {
    search?: string;
    type?: string;
    limit?: number;
    offset?: number;
    onBehalfOf?: string;
  }): Promise<{ assets: MediaAsset[]; count: number }> {
    const params = new URLSearchParams();
    if (opts?.search) params.set("search", opts.search);
    if (opts?.type) params.set("type", opts.type);
    if (opts?.limit) params.set("limit", String(opts.limit));
    if (opts?.offset) params.set("offset", String(opts.offset));
    const res = await this.get(`/media/api/assets?${params}`, { onBehalfOf: opts?.onBehalfOf });
    const data = res as Record<string, unknown>;
    return {
      assets: (data.assets as MediaAsset[]) ?? [],
      count: (data.count as number) ?? 0,
    };
  }

  /**
   * Get a single media asset by ID.
   *
   * The `/media/api/assets/[id]` route renders an HTML article page for text/article
   * assets (it ignores `Accept: application/json`), so a blind `res.json()` throws on the
   * `<!DOCTYPE html>` body. We therefore fetch raw and branch on content-type:
   *  - JSON  -> parse and return the asset object.
   *  - HTML  -> a renderable text/article asset; surface a minimal descriptor and point
   *             callers at getMediaContent() / the /content endpoint for the body.
   * Errors are NO LONGER swallowed into `null` -- a real auth/permission/transport failure
   * now throws with the upstream status, instead of masquerading as "not found". (A genuine
   * 404 is the only thing that yields null.)
   */
  async getMedia(assetId: string, onBehalfOf?: string): Promise<MediaAsset | null> {
    const path = `/media/api/assets/${encodeURIComponent(assetId)}`;
    const { status, contentType, text } = await this.getRawResponse(path, { onBehalfOf });
    if (status === 404) return null;
    if (status < 200 || status >= 300) {
      throw new Error(`Imajin API ${status} fetching ${path}: ${text.slice(0, 300)}`);
    }
    if (contentType.includes("application/json")) {
      return JSON.parse(text) as MediaAsset;
    }
    // HTML render (text/article asset). Return a descriptor; the body lives at /content.
    return {
      id: assetId,
      mediaType: "text",
      renderedHtml: true,
      note: "Text/article asset: HTML render returned. Use getMediaContent() (the /content endpoint) for the raw body.",
    } as unknown as MediaAsset;
  }

  /**
   * Read the raw content body of a text asset (`GET /media/api/assets/[id]/content`,
   * returns `{ content: "..." }`). This is the correct endpoint for reading the actual
   * text of an article/essay/document asset, since the base asset route returns HTML.
   */
  async getMediaContent(assetId: string, onBehalfOf?: string): Promise<{ content: string }> {
    return this.get<{ content: string }>(`/media/api/assets/${encodeURIComponent(assetId)}/content`, {
      onBehalfOf,
    });
  }

  /**
   * Overwrite the text content of an EXISTING asset in place
   * (`PUT /media/api/assets/[id]/content`, body `{ content }`, owner-only).
   *
   * The asset id is a STABLE ALIAS for one logical artifact: each call mints a
   * new content hash + CID + Lore revision + re-signed `.fair` and bumps
   * versionCount, all under the SAME asset id. This is how you version a
   * document without minting orphan asset ids — create ONCE (uploadMedia),
   * then update forward with this method. Text/* only (server 415s on binary).
   */
  async updateMediaContent(
    assetId: string,
    content: string,
    onBehalfOf?: string,
  ): Promise<{ ok: boolean; id?: string; versionCount?: number; cid?: string; updatedAt?: string }> {
    return this.put<{
      ok: boolean;
      id?: string;
      versionCount?: number;
      cid?: string;
      updatedAt?: string;
    }>(`/media/api/assets/${encodeURIComponent(assetId)}/content`, { content }, {
      onBehalfOf,
    });
  }

  /**
   * Transcribe an audio/video asset via Whisper. Owner-gated; runs server-side on the LAN.
   * Transcript is pinned to asset.metadata.transcript. Re-calls return cached result.
   */
  async transcribeMedia(assetId: string, onBehalfOf?: string): Promise<Record<string, unknown>> {
    // NOTE: prod route is exported as GET (see kernel transcribe/route.ts); existing UI
    // callers (AssetDetail, useVoiceRecording) use GET. Skill doc-comment says POST —
    // tracked mismatch. Call GET to match deployed behavior.
    return this.get(`/media/api/assets/${encodeURIComponent(assetId)}/transcribe`, { onBehalfOf });
  }

  /**
   * Move an asset to a folder (replaces all folder assignments).
   */
  async moveMediaToFolder(
    assetId: string,
    folderId: string,
    onBehalfOf?: string,
  ): Promise<{ assetId: string; folderIds: string[] }> {
    return this.put<{ assetId: string; folderIds: string[] }>(
      `/media/api/assets/${encodeURIComponent(assetId)}/folders`,
      {
        folderIds: [folderId],
      },
      { onBehalfOf },
    );
  }

  /**
   * Set the access level on an asset's .fair manifest.
   * NOTE: Kernel endpoint PATCH /media/api/assets/[id]/access may not exist yet.
   */
  async setMediaAccess(
    assetId: string,
    access: "public" | "private" | "conversation",
    onBehalfOf?: string,
  ): Promise<MediaAsset> {
    return this.patch<MediaAsset>(
      `/media/api/assets/${encodeURIComponent(assetId)}/access`,
      {
        access,
      },
      { onBehalfOf },
    );
  }

  /**
   * Grant access to a specific DID on an asset (adds to .fair manifest allowedDids).
   */
  async grantMediaAccess(assetId: string, did: string, onBehalfOf?: string): Promise<MediaAsset> {
    return this.patch<MediaAsset>(
      `/media/api/assets/${encodeURIComponent(assetId)}/grants`,
      { add: [did] },
      { onBehalfOf },
    );
  }

  /**
   * Revoke access from a specific DID on an asset (removes from .fair manifest allowedDids).
   */
  async revokeMediaAccess(assetId: string, did: string, onBehalfOf?: string): Promise<MediaAsset> {
    return this.patch<MediaAsset>(
      `/media/api/assets/${encodeURIComponent(assetId)}/grants`,
      { remove: [did] },
      { onBehalfOf },
    );
  }

  /**
   * Publish an asset as an article (adds metadata.article block).
   * NOTE: Kernel endpoint PATCH /media/api/assets/[id]/article may not exist yet.
   */
  async publishMediaAsArticle(
    assetId: string,
    articleMeta: {
      slug: string;
      title: string;
      subtitle?: string;
      description?: string;
      status?: "POSTED" | "REVIEW" | "DRAFT";
    },
    onBehalfOf?: string,
  ): Promise<MediaAsset> {
    return this.patch<MediaAsset>(`/media/api/assets/${encodeURIComponent(assetId)}/article`, articleMeta, {
      onBehalfOf,
    });
  }

  // --- HTTP helpers (public for chat/other modules) ---

  async getRaw(path: string, opts?: { onBehalfOf?: string }): Promise<Record<string, unknown>> {
    return this.get(path, opts);
  }

  async postRaw(
    path: string,
    body: unknown,
    opts?: { onBehalfOf?: string },
  ): Promise<Record<string, unknown>> {
    return this.post(path, body, opts);
  }

  /**
   * Low-level authenticated request that does NOT throw on a non-2xx status and does NOT
   * assume a JSON body — it returns the raw status/content-type/text so a caller can branch
   * on specific status codes (e.g. vault grant 403/404/410) without a generic `get`/`post`
   * error message (which embeds the response body) ever being constructed. Used by
   * `src/vault/kernel-contract.ts` so every vault-related status-code decision stays
   * value-free at the transport layer, and by anything else that needs the same
   * challenge-response auth this client already performs without inventing a second
   * request path.
   */
  async requestRaw(
    path: string,
    opts?: { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown; onBehalfOf?: string;
      redirect?: "error"; signal?: AbortSignal },
  ): Promise<{ status: number; contentType: string; text: string }> {
    const headers = await this.authHeaders({ onBehalfOf: opts?.onBehalfOf });
    const method = opts?.method ?? "GET";
    const hasBody = opts?.body !== undefined;
    if (hasBody) headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(opts?.redirect ? { redirect: opts.redirect } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(hasBody ? { body: JSON.stringify(opts?.body) } : {}),
    });
    return {
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      text: await res.text(),
    };
  }

  /**
   * Cloudflare is kernel-only: this uses the same agent session and delegation
   * headers as get/post. requestRaw preserves 202 and avoids embedding raw
   * error bodies in exceptions. The kernel attributes the actual agent DID,
   * resolves the verified owner/grant and retains custody of the credential.
   */
  async cloudflareRequest(
    zoneId: string,
    domain: string,
    resource: CloudflareResource,
    opts: {
      method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      id?: string;
      body?: unknown;
      onBehalfOf?: string;
    } = {},
  ): Promise<Record<string, unknown>> {
    const suffix = opts.id === undefined ? "" : `/${encodeURIComponent(opts.id)}`;
    const path = `/cloudflare/api/zones/${encodeURIComponent(zoneId)}/${resource}${suffix}?domain=${encodeURIComponent(domain)}`;
    const res = await this.requestRaw(path, opts);
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(res.text) as Record<string, unknown>;
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid envelope");
    } catch {
      throw new CloudflareRequestError(res.status, "invalid_response");
    }
    if (res.status < 200 || res.status >= 300) {
      const code = typeof data.error === "string" && /^[a-z][a-z0-9_]{0,79}$/.test(data.error)
        ? data.error : "cloudflare_request_failed";
      throw new CloudflareRequestError(res.status, code);
    }
    if (res.status === 202) {
      const approval = data.approval as { proposalId?: unknown } | undefined;
      if (typeof approval?.proposalId !== "string" || !approval.proposalId) {
        throw new CloudflareRequestError(502, "invalid_proposal_response");
      }
      return {
        status: "pending_approval",
        proposalId: approval.proposalId,
        next: "A human must countersign on /jin (Operator approvals). Nothing has changed.",
      };
    }
    return data;
  }


  // --- Remote OAuth MCP (#270) ---

  private async remoteMcpRequest(path: string, body?: RemoteMcpCall): Promise<unknown> {
    if (!this.signer || !this.did || this.signer.did !== this.did) {
      throw new Error("Calling-agent signing identity unavailable");
    }
    // Invocation explicitly rejects actingAs/actingFor; never inherit actAs.
    const headers = await this.authHeaders({ onBehalfOf: "self" });
    if (body) headers["Content-Type"] = "application/json";
    const response = await this.transport(`${this.baseUrl}/connections/api/upstreams/mcp${path}`, {
      method: body ? "POST" : "GET", headers, redirect: "error", signal: AbortSignal.timeout(30_000),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    const data: unknown = JSON.parse(text);
    if (!response.ok) throw new RemoteMcpRequestError(response.status, data, text);
    return data;
  }

  /** Currently human-session-only in the live spec. Never fall back to owner authority. */
  async listRemoteMcpConnections() {
    return { connections: remoteMcpConnections(await this.remoteMcpRequest(""), this.did!) };
  }

  async callRemoteMcp(input: RemoteMcpCall): Promise<unknown> {
    validateRemoteMcpCall(input);
    return this.remoteMcpRequest("/call", {
      ownerDid: input.ownerDid, id: input.id, name: input.name, arguments: input.arguments ?? {},
    });
  }

  // --- Warp Cloud Agent dispatch (#1428 / #1619) ---

  /**
   * Dispatch a Warp cloud agent as the acting principal. Routes to the kernel
   * `POST /warp/api/dispatch`; the kernel resolves the acting DID, enforces the
   * `warp:dispatch` grant, and unwraps that principal's sealed Warp Agent key.
   * This method carries NO authority of its own — it presents the delegation
   * (via authHeaders `X-Acting-As`) and the kernel adjudicates. A missing grant
   * fails 403, a missing/revoked key fails 409 — surfaced as thrown errors.
   */
  async dispatchWarp(input: WarpDispatchInput, onBehalfOf?: string): Promise<WarpAgentRun> {
    return this.post<WarpAgentRun>(`/warp/api/dispatch`, input, { onBehalfOf });
  }

  /** Read a Warp run's lifecycle state + session link. Gated by the same grant as dispatch. */
  async getWarpRun(runId: string, onBehalfOf?: string): Promise<WarpAgentRun> {
    return this.get<WarpAgentRun>(`/warp/api/runs/${encodeURIComponent(runId)}`, {
      onBehalfOf,
    });
  }

  /**
   * List the Warp cloud-agent runs the acting principal's own sealed key can
   * see (`GET /warp/api/runs`, #1639/#1682). Gated by the same grant as
   * dispatch — the key *is* the scope, so this is naturally per-jin history.
   */
  async listWarpRuns(filters: ListWarpRunsInput = {}, onBehalfOf?: string): Promise<WarpRunListPage> {
    const params = new URLSearchParams();
    if (filters.name !== undefined) params.set("name", filters.name);
    for (const state of filters.states ?? []) params.append("state", state);
    if (filters.environmentId !== undefined) params.set("environmentId", filters.environmentId);
    if (filters.createdAfter !== undefined) params.set("createdAfter", filters.createdAfter);
    if (filters.cursor !== undefined) params.set("cursor", filters.cursor);
    if (filters.ancestorRunId !== undefined) params.set("ancestorRunId", filters.ancestorRunId);
    if (filters.limit !== undefined) params.set("limit", String(filters.limit));

    const query = params.toString();
    return this.get<WarpRunListPage>(`/warp/api/runs${query.length === 0 ? "" : `?${query}`}`, {
      onBehalfOf,
    });
  }

  /**
   * Cancel a queued or in-progress Warp run as the acting principal
   * (`POST /warp/api/runs/{runId}/cancel`, #1639). Gated by the same grant as
   * dispatch — cancellation needs no extra scope, the key can only reach runs
   * it created. The kernel's refusals (400 already terminal, 409 still
   * PENDING/retryable, 422 not cancellable) surface as thrown errors.
   */
  async cancelWarpRun(runId: string, onBehalfOf?: string): Promise<WarpRunCancellation> {
    return this.post<WarpRunCancellation>(`/warp/api/runs/${encodeURIComponent(runId)}/cancel`, {}, {
      onBehalfOf,
    });
  }

  /**
   * Send a follow-up message to a run that is already going
   * (`POST /warp/api/runs/{runId}/followups`, #1639) — mid-run course
   * correction instead of cancel-and-redispatch. A 202 means "accepted", not
   * "applied"; observe the effect through {@link getWarpRun}.
   */
  async sendWarpFollowup(
    runId: string,
    input: SendWarpFollowupInput,
    onBehalfOf?: string,
  ): Promise<WarpFollowupAck> {
    return this.post<WarpFollowupAck>(
      `/warp/api/runs/${encodeURIComponent(runId)}/followups`,
      {
        message: input.message,
        ...(input.mode === undefined ? {} : { mode: input.mode }),
        ...(input.resume === undefined ? {} : { resume: input.resume }),
      },
      { onBehalfOf },
    );
  }

  /**
   * Read a Warp run's raw transcript as the acting principal
   * (`GET /warp/api/runs/{runId}/transcript`, #1639) — the self-diagnosis path
   * for a failed run. `maxChars` caps the returned text; the kernel applies
   * its own default when omitted.
   */
  async getWarpRunTranscript(
    runId: string,
    opts: { maxChars?: number } = {},
    onBehalfOf?: string,
  ): Promise<WarpRunTranscript> {
    const query = opts.maxChars === undefined ? "" : `?maxChars=${opts.maxChars}`;
    return this.get<WarpRunTranscript>(`/warp/api/runs/${encodeURIComponent(runId)}/transcript${query}`, {
      onBehalfOf,
    });
  }

  /**
   * Seal a Warp Agent API key for the acting principal as a v2 delegation-grant
   * vault field (`POST /warp/api/seal`). Owner-authored key material — the key is
   * never logged, echoed, or returned. Prefer having the owner seal directly; this
   * exists so the flow is scriptable end-to-end when the owner delegates it.
   */
  async sealWarpKey(agentKey: string, onBehalfOf?: string): Promise<Record<string, unknown>> {
    return this.post(`/warp/api/seal`, { agentKey }, { onBehalfOf });
  }

  /** All environments visible to the acting principal's sealed key; no empty-list fallback. */
  async listWarpEnvironments(onBehalfOf?: string): Promise<WarpEnvironmentList> {
    return this.get<WarpEnvironmentList>("/warp/api/environments", { onBehalfOf });
  }

  /** Full config, with secret values removed by the kernel's connector boundary. */
  async getWarpEnvironment(id: string, onBehalfOf?: string): Promise<WarpEnvironment> {
    const trimmed = id.trim();
    if (!trimmed || trimmed === "." || trimmed === "..") {
      throw new Error("get_environment requires a non-blank, non-dot-segment 'id'");
    }
    return this.get<WarpEnvironment>(`/warp/api/environments/${encodeURIComponent(trimmed)}`, {
      onBehalfOf,
    });
  }

  // --- Usage (read-only, #72) ---

  /**
   * Read one usage summary window (`GET /usage/api/summary?window=`). `did` is
   * deliberately NOT sent: the kernel defaults it to the caller's effective DID
   * (the principal named by `X-Acting-As`, else the agent itself) and 403s any
   * other value. A non-delegated agent therefore gets the kernel's 403, which
   * surfaces as a thrown error — nothing is worked around here.
   */
  async getUsageSummary(window: string, onBehalfOf?: string): Promise<UsageSummary> {
    return this.get<UsageSummary>(`/usage/api/summary?window=${encodeURIComponent(window)}`, {
      onBehalfOf,
    });
  }

  /**
   * The newest (or, with `window` = `YYYY-MM-DD`, that day's) signed
   * `usage.rollup` attestation for a DID (`GET /usage/api/rollup/{did}/latest`).
   * Public on the kernel side; sent through the normal session anyway.
   */
  async getUsageRollup(
    did: string,
    window?: string,
    onBehalfOf?: string,
  ): Promise<UsageRollupAttestation> {
    const query = window === undefined ? "" : `?window=${encodeURIComponent(window)}`;
    return this.get<UsageRollupAttestation>(
      `/usage/api/rollup/${encodeURIComponent(did)}/latest${query}`,
      { onBehalfOf },
    );
  }

  /**
   * The DID a request with this `onBehalfOf` acts as: the delegation target
   * (explicit, else the configured `actAs`), or the agent's own DID for "self" /
   * no delegation. Mirrors the `authHeaders` resolution.
   */
  resolveActingDid(onBehalfOf?: string): Promise<string | undefined> {
    const target = onBehalfOf === "self" ? undefined : (onBehalfOf ?? this.actAs);
    if (target && !validateDid(target)) {
      return Promise.reject(new Error(`Invalid DID format for onBehalfOf: ${target}`));
    }
    return Promise.resolve(target || this.did);
  }

  /** Chat proof only: the private key remains inside the resolved sealed signer. */
  async signChatPayload(
    expectedDid: string,
    conversationDid: string,
    content: Record<string, unknown>,
    onBehalfOf?: string,
  ): Promise<{ signature: string; createdAt: string } | undefined> {
    // Delegated bodies keep their existing wire shape and kernel signing policy.
    if (await this.resolveActingDid(onBehalfOf) !== this.did) return;
    if (!this.did || expectedDid !== this.did || this.signer?.did !== this.did) {
      throw new Error("Agent chat signing key unavailable");
    }
    try {
      // Stored subtype, not a local config claim. Never treat lookup failure as
      // permission to send an unsigned agent message.
      const identity = await this.getIdentity(this.did, "self");
      if (identity?.did !== this.did) throw new Error("Unavailable");
      if (identity.subtype === "human" || identity.subtype === "presence") return;
      if (identity.subtype !== "agent" || !this.signer.publicKey
        || identity.publicKey?.toLowerCase() !== this.signer.publicKey.toLowerCase()) {
        throw new Error("Unavailable");
      }
      const createdAt = new Date().toISOString();
      const signature = await this.signer.signChallenge(canonicalize({
        conversationDid, content, fromDid: this.did, createdAt,
      }));
      if (!/^[0-9a-f]{128}$/i.test(signature)) throw new Error("Unavailable");
      return { signature, createdAt };
    } catch {
      // Signer/provider/lookup diagnostics may contain secrets; no cause or fallback.
      throw new Error("Agent chat signing unavailable; message not sent");
    }
  }

  // --- Intention inference (#1620 / the app-as-inference-engine primitive) ---

  /**
   * Capture a gesture (audio/photo/file) and run the kernel's intention-inference
   * pipeline as the acting principal. Routes to `POST /api/inference/capture`
   * (multipart). The kernel resolves the acting DID, runs
   * capture -> context(transcribe/telemetry) -> infer(LLM) -> consent gate, and
   * this is the seam where `policy.ts:getModel()` resolves the principal's sealed
   * `gemini:infer` credential (falling back to env only when unsealed).
   *
   * This method carries NO authority of its own -- it presents the delegation
   * (via authHeaders `X-Acting-As`) and the kernel adjudicates.
   *
   * Returns `{ sessionId, assetId, status, candidateIntents? }`. `status` is
   * `'resolved'` for silent intents (done) or `'pending_confirm'` for deliberate
   * intents -- which REQUIRE an explicit `confirmInference` call (the human's tap
   * IS the consent gate; nothing is sent/spent/disclosed without it).
   */
  async captureInference(
    fileBuffer: Buffer,
    filename: string,
    mimeType: string,
    vocabulary = "imajin",
    onBehalfOf?: string,
  ): Promise<Record<string, unknown>> {
    const headers = await this.authHeaders({ onBehalfOf });
    // Remove Accept header -- multipart needs different handling.
    delete headers["Accept"];

    const formData = new FormData();
    const blob = new Blob([fileBuffer], { type: mimeType });
    formData.append("file", blob, filename);
    formData.append("vocabulary", vocabulary);
    formData.append("filename", filename);

    const res = await fetch(`${this.baseUrl}/api/inference/capture`, {
      method: "POST",
      headers: {
        Cookie: headers["Cookie"] || "",
        ...(headers["X-Agent-DID"] ? { "X-Agent-DID": headers["X-Agent-DID"] } : {}),
        ...(headers["X-Acting-As"] ? { "X-Acting-As": headers["X-Acting-As"] } : {}),
              },
      body: formData,
    });

    if (!res.ok) {
      throw new Error(`Inference capture failed (${res.status}): ${await res.text()}`);
    }

    return (await res.json()) as Record<string, unknown>;
  }

  /**
   * The human deliberate-consent tap for a `pending_confirm` session. Routes to
   * `POST /api/inference/confirm/:sessionId`; advances the session
   * `pending_confirm -> resolving -> resolved` and returns the attestation.
   *
   * ONLY call this on an explicit human confirmation of a deliberate intent --
   * this call IS the consent event.
   */
  async confirmInference(sessionId: string, onBehalfOf?: string): Promise<Record<string, unknown>> {
    return this.post(`/api/inference/confirm/${encodeURIComponent(sessionId)}`, {}, { onBehalfOf });
  }

  /**
   * List the acting principal's recent inference sessions
   * (`GET /api/inference/sessions`).
   */
  async listInferenceSessions(onBehalfOf?: string): Promise<Record<string, unknown>> {
    return this.get(`/api/inference/sessions`, { onBehalfOf });
  }

  private async get<T = Record<string, unknown>>(
    path: string,
    opts?: { onBehalfOf?: string },
  ): Promise<T> {
    const headers = await this.authHeaders(opts);
    const res = await fetch(`${this.baseUrl}${path}`, { headers });
    if (!res.ok) {
      throw new Error(`Imajin API ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as T;
  }

  /**
   * Low-level authenticated GET that does NOT assume a JSON body. Returns the raw
   * status, content-type, and text so callers can branch on content-type (e.g. routes
   * that render HTML for some asset kinds). Does not throw on non-2xx -- the caller
   * decides how to handle status. Use this instead of get() when a route may return
   * HTML, and never swallow the result into a bland null.
   *
   * NB: distinct from the existing public getRaw() (a JSON passthrough); this one is
   * content-type-agnostic and returns the unparsed response.
   */
  private async getRawResponse(
    path: string,
    opts?: { onBehalfOf?: string },
  ): Promise<{ status: number; contentType: string; text: string }> {
    const headers = await this.authHeaders(opts);
    const res = await fetch(`${this.baseUrl}${path}`, { headers });
    return {
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      text: await res.text(),
    };
  }

  private async post<T = Record<string, unknown>>(
    path: string,
    body: unknown,
    opts?: { onBehalfOf?: string },
  ): Promise<T> {
    const headers = await this.authHeaders(opts);
    headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Imajin API ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as T;
  }

  private async put<T = Record<string, unknown>>(
    path: string,
    body: unknown,
    opts?: { onBehalfOf?: string },
  ): Promise<T> {
    const headers = await this.authHeaders(opts);
    headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Imajin API ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as T;
  }

  private async patch<T = Record<string, unknown>>(
    path: string,
    body: unknown,
    opts?: { onBehalfOf?: string },
  ): Promise<T> {
    const headers = await this.authHeaders(opts);
    headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Imajin API ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as T;
  }
}
