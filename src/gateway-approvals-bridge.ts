/**
 * Generic gateway-approvals bridge (#33, generalizing #24's plugin half of
 * ima-jin/imajin-ai#2059).
 *
 * Drives zero or more `ApprovalSource`s (`./sources/types.ts`) — one per
 * `approvals.sources` config entry (default: `system-agent` and
 * `skill-workshop`, `./sources/system-agent.ts` / `./sources/skill-
 * workshop.ts`). For every source this bridge:
 *
 *   1. Observes pending items via that source's own `list()` (startup
 *      reconcile, so an item staged while the plugin was down is not
 *      missed) and `subscribe()` (live discovery).
 *   2. Publishes a kernel notification `operator.approval.requested`
 *      (`POST /notify/api/send`, see `KernelNotifyClient`) signed by this
 *      agent's existing DID keypair — the same one `client.ts`/`ws-
 *      service.ts` use for challenge-response.
 *   3. Subscribes on the plugin's EXISTING kernel WebSocket
 *      (`ImajinWsService`) for the resulting `operator.approval.decided`
 *      bus event, verifies it, and only then calls the OWNING source's own
 *      `resolve()` — this bridge never bypasses a source's own backing
 *      store, it only relays the operator's decision to it.
 *
 * ## `contentHash` digest definition (#2084 review of #33, corrected against
 * the actual kernel implementation, `ima-jin/imajin-ai#2154`,
 * `apps/kernel/src/lib/notify/operator-approvals.ts` ~L222-254)
 *
 * A human countersigns exactly what they were shown on the /jin card — so
 * `contentHash` MUST cover the WHOLE canonical payload the operator is
 * shown, including `source` and `detail`, not just each source's native
 * revision pin. An unsigned `detail` would mean the card the human reads is
 * not bound to what gets applied. The kernel RECOMPUTES this hash itself
 * and returns 400 on mismatch, so the digest key set below is exact — not
 * a plugin-side choice:
 *
 * ```
 * contentHash = "sha256:" + sha256hex(canonicalize({
 *   proposalId, source, kind, summary, keysTouched, detail
 * }))
 * ```
 *
 * Exactly those SIX keys — no top-level `sourceRevision` (the kernel does
 * not recompute over one). `canonicalize` (`./approval-bridge.js`) sorts
 * object keys, so property order above is immaterial. The kernel accepts
 * an optional `"sha256:"` prefix on ingest; this bridge always emits it.
 *
 * `detail` is therefore ALWAYS present on the wire (never omitted, even for
 * system-agent, which has no other structured detail): each source's own
 * NATIVE anti-tamper pin rides INSIDE it as `detail.sourceRevision` (the
 * Gateway's `proposalHash` for system-agent, Skill Workshop's
 * `revisionHash` — see `./sources/types.ts`), so it is still covered by the
 * hash and still available for the fail-closed `expectedRevisionHash` check
 * on apply, without being a sibling key the kernel's own recomputation
 * doesn't know about. `buildDigestFields` below performs this merge.
 *
 * This bridge SIGNS that same canonical 6-key object (`buildApprovalRequestedPayload`)
 * with the agent DID keypair, and `contentHash` rides on the outgoing wire
 * payload alongside the signature so the kernel side can independently
 * recompute and match it.
 *
 * On a decision, the source adapter still passes `sourceRevision` (read
 * from `detail.sourceRevision`, tracked internally — never a separate wire
 * field) as `expectedRevisionHash` to `skills.proposals.apply`/`reject`
 * (Skill Workshop's own fail-closed check, unchanged). The bridge
 * ADDITIONALLY verifies, before ever calling `resolve`: (1) the decided
 * event's own `contentHash` equals the one staged for this proposal, and
 * (2) a freshly recomputed digest — built from the source's CURRENT
 * `sourceRevision` and `detail` (`ApprovalSource.getCurrent`) — still
 * equals the staged `contentHash`. Either mismatch is drift: a kernel
 * mismatch notice, then the source's `onDriftPolicy` (`"leave"` for
 * system-agent, exact #24 parity; `"restage"` for Skill Workshop) — never
 * a resolve.
 *
 * This module has NO top-level `openclaw` plugin-sdk imports outside the
 * "Live wiring" section at the bottom, so `GatewayApprovalsBridge` (and
 * every function above it) can be unit tested with plain fakes.
 */
import { createAgentNotifyClient } from "./agent-notify.js";
import { KernelNotifyError } from "./kernel-notify-error.js";
export { KernelNotifyError } from "./kernel-notify-error.js";
import * as path from "node:path";
import { RegistrationLifecycle } from "./registration-lifecycle.js";
import { canonicalize, signMessage, type SignedMessage, type MessageSigner } from "./approval-bridge.js";
import type { ImajinSigner } from "./client.js";
import { assertJsonStable } from "./approval-json.js";
import { ApprovalExecutionRegistry, type ApprovalLoopBinding } from "./approval-execution.js";
export type { ApprovalLoopBinding } from "./approval-execution.js";
import {
  APPROVALS_CURSOR_FILENAME,
  ApprovalsCursorStore,
  buildDegradedPublishWarning,
  checkApprovalsEntitlement,
  describeMissingApprovalsGrant,
  runApprovalsCatchUp,
  type DecisionOutcome,
  type EntitlementState,
  type KernelHttp,
} from "./approvals-catchup.js";
import { sendDirectChannelMessage, type DirectSendConfig, type DirectChannelApi } from "./channel-notify.js";
import { resolveStateDir } from "./notification-state-store.js";
import { APPROVALS_STATE_FILENAME, ApprovalsStateStore, type StoredApprovalProposal } from "./approvals-state.js";
import type { SecretInput } from "openclaw/plugin-sdk/secret-input-runtime";
import {
  ApprovalContentDriftError,
  type ApprovalDecision,
  type ApprovalSource,
  type ApprovalSourceCurrentState,
  type ApprovalSourceRequest,
  type Unsubscribe,
} from "./sources/types.js";
import {
  createIdentityClientOperatorKeyResolver,
  parseOperatorSignature,
  verifyOperatorSignature,
  type IdentityLookupClient,
  type OperatorKeyResolver,
} from "./operator-signature.js";
import { createLiveGatewayApprovalsClient, createSystemAgentSource } from "./sources/system-agent.js";
import { createLiveSkillWorkshopConnection, createSkillWorkshopSource } from "./sources/skill-workshop.js";
import { assertKnownOperatorGatewayScopes } from "./gateway-operator-client.js";
import { createImajinCatalogSource, createLiveImajinCatalogConnection } from "./sources/imajin-catalog.js";
import type { ImajinRuntimeModel } from "./imajin-provider.js";
import {
  createGatewayExecSource,
  createLiveGatewayExecConnection,
} from "./sources/gateway-exec.js";
import { logExecApprovalPreflight } from "./exec-approval-preflight.js";
import { createApprovalLoopBlocker, type ApprovalLoopTracker } from "./approval-loop-blocker.js";
import { approvalRequesterAgentId, type ApprovalRequester, type ApprovalRequesterIdentity } from "./approval-requester.js";

// --- Wire types (kernel side, `docs/notify-operator-approvals-contract.md` in ima-jin/imajin-ai, generalized by #2152) ---

/** The `operator.approval.requested` notification `data` payload this bridge publishes. */
export interface KernelApprovalRequestedPayload {
  proposalId: string;
  /** Which `ApprovalSource` published this (#2152's open source vocabulary). Covered by `contentHash` and signed. */
  source: string;
  /** Namespaced `"<source>:<subkind>"` (#2152), e.g. `"system-agent:restart"` or `"skill-workshop:update"`. */
  kind: string;
  summary: string;
  keysTouched: string[];
  /**
   * Bounded structured payload for a per-kind /jin card renderer (#2152).
   * ALWAYS present (#2084, matching the kernel's exact digest recomputation
   * — see module doc): carries `sourceRevision` (each source's own NATIVE
   * anti-tamper pin) plus whatever per-kind fields the source adds. Covered
   * by `contentHash` and signed.
   */
  detail: Record<string, unknown>;
  /** `"sha256:" + sha256hex(canonicalize({proposalId, source, kind, summary, keysTouched, detail}))` — see the module doc's digest definition (#2084). Covers the WHOLE payload the operator is shown, including `detail.sourceRevision`. */
  contentHash: string;
  /** Hex Ed25519 signature over the SAME canonical object `contentHash` digests. */
  signature: string;
  /** The agent DID that produced `signature` — the same keypair used for challenge-response. */
  signerDid: string;
}

/** Publishes to the kernel over `POST /notify/api/send` (auth is the selected agent's proof-of-possession service token). */
export interface KernelNotifyClient {
  publishApprovalRequested(payload: KernelApprovalRequestedPayload): Promise<void>;
  /**
   * Best-effort heads-up when a decision's contentHash no longer matches the
   * staged proposal. No kernel-side handler exists for this scope today (it
   * was not part of the merged #2059/PR #2078 contract) — it reaches the
   * operator via the generic notify channels (in-app/email), not as a
   * dedicated /jin card. See README "Gateway approvals bridge" → "What was
   * deliberately left".
   */
  publishMismatch(proposalId: string, reason: string): Promise<void>;
}

/** The subset of a kernel `bus_event` WS frame (`packages/bus/src/subscriptions.ts`) this bridge needs. */
export interface KernelBusEventFrame {
  type: "bus_event";
  eventType: string;
  issuer: string;
  subject: string;
  scope: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export function isKernelBusEventFrame(frame: unknown): frame is KernelBusEventFrame {
  if (!frame || typeof frame !== "object") return false;
  const f = frame as Record<string, unknown>;
  return (
    f.type === "bus_event" &&
    typeof f.eventType === "string" &&
    typeof f.issuer === "string" &&
    typeof f.subject === "string"
  );
}

interface Logger {
  info: (msg: string, ...args: unknown[]) => void;
  warn: (msg: string, ...args: unknown[]) => void;
  error: (msg: string, ...args: unknown[]) => void;
}

function defaultLogger(): Logger {
  return {
    info: (message, ...args) => console.log(`[imajin-approvals-bridge] ${message}`, ...args),
    warn: (message, ...args) => console.warn(`[imajin-approvals-bridge] ${message}`, ...args),
    error: (message, ...args) => console.error(`[imajin-approvals-bridge] ${message}`, ...args),
  };
}

/**
 * The exact SIX fields `contentHash`/the signature cover (#2084's digest
 * definition, matching the kernel's own recomputation — see module doc).
 * `detail` is ALWAYS present: `buildDigestFields` merges each source's own
 * `detail` (if any) with `sourceRevision`, so there is never a bare/omitted
 * `detail` key to reason about.
 */
export interface ApprovalDigestFields {
  proposalId: string;
  source: string;
  kind: string;
  summary: string;
  keysTouched: string[];
  detail: Record<string, unknown>;
}

/**
 * Builds the exact object `computeContentHash`/`signCanonicalPayload`
 * operate on — shared by publish-time signing and decision-time digest
 * recomputation. Folds `sourceRevision` into `detail.sourceRevision` (#2084
 * correction: the kernel recomputes over exactly `{proposalId, source,
 * kind, summary, keysTouched, detail}` — six keys, no top-level
 * `sourceRevision` sibling) so it is covered by the hash without
 * introducing a key the kernel's own recomputation doesn't know about.
 */
export function buildDigestFields(params: {
  proposalId: string;
  source: string;
  kind: string;
  summary: string;
  detail?: Record<string, unknown>;
  sourceRevision: string;
}): ApprovalDigestFields {
  if (params.detail !== undefined) assertJsonStable(params.detail);
  const fields = {
    proposalId: params.proposalId,
    source: params.source,
    kind: params.kind,
    summary: params.summary,
    keysTouched: [] as string[],
    detail: { ...(params.detail ?? {}), sourceRevision: params.sourceRevision },
  };
  assertJsonStable(fields);
  return fields;
}

/**
 * Builds and signs the `operator.approval.requested` payload for one
 * source's pending item. Per #2084: `contentHash` and the signature both
 * cover the WHOLE canonical 6-key payload the operator is shown, including
 * `source` and `detail` (see the module doc's digest definition) —
 * `keysTouched` stays always `[]`: no current source has a structured
 * touched-keys list to report (see each source's own module doc).
 */
export async function buildApprovalRequestedPayload(
  sourceId: string,
  request: ApprovalSourceRequest,
  signer: MessageSigner,
): Promise<KernelApprovalRequestedPayload> {
  const digestFields = buildDigestFields({
    proposalId: request.proposalId,
    source: sourceId,
    kind: request.kind,
    summary: request.summary,
    detail: request.detail,
    sourceRevision: request.sourceRevision,
  });
  const [contentHash, signature] = await Promise.all([
    computeContentHash(digestFields),
    "signer" in signer
      ? signer.signer.signChallenge(canonicalize(digestFields))
      : signCanonicalPayload(digestFields, signer.privateKeyHex),
  ]);
  return {
    ...digestFields,
    contentHash,
    signature,
    signerDid: signer.did,
  };
}

// --- Signing + digest (Ed25519 / sha256 over the canonical JSON of the digest fields) ---

async function loadEd25519() {
  const ed = await import("@noble/ed25519");
  const { sha512 } = await import("@noble/hashes/sha2.js");
  if ("hashes" in ed && ed.hashes) {
    (ed.hashes as { sha512?: typeof sha512 }).sha512 = sha512;
  } else {
    try {
      ed.etc.sha512Sync = (...messages: Uint8Array[]) => sha512(ed.etc.concatBytes(...messages));
    } catch {
      // A host may have configured the hash implementation already.
    }
  }

  return ed;
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) {
    throw new Error("invalid hex string");
  }
  return Uint8Array.from({ length: hex.length / 2 }, (_, index) =>
    Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16),
  );
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Signs `canonicalize(payload)` with the agent's Ed25519 private key.
 * `canonicalize` (imported from `./approval-bridge.js`) mirrors `@imajin/
 * auth`'s canonical JSON so the signature could, in principle, be verified
 * by the same routine the kernel uses — even though the kernel does not
 * verify it in v1 (a pre-existing gap, unrelated to the #2084 digest scope
 * change: the digest now covers more, but the kernel-side verification step
 * itself remains a documented follow-up).
 */
export async function signCanonicalPayload(
  payload: object,
  privateKeyHex: string,
): Promise<string> {
  assertJsonStable(payload);
  const ed = await loadEd25519();
  const bytes = new TextEncoder().encode(canonicalize(payload));
  const signature = await ed.signAsync(bytes, hexToBytes(privateKeyHex));
  return bytesToHex(signature);
}

/**
 * `"sha256:" + sha256(canonicalize(fields))` — the #2084 `contentHash`
 * digest. See the module doc for the exact field list this covers.
 */
export async function computeContentHash(fields: object): Promise<string> {
  assertJsonStable(fields);
  const { sha256 } = await import("@noble/hashes/sha2.js");
  const bytes = new TextEncoder().encode(canonicalize(fields));
  return `sha256:${bytesToHex(sha256(bytes))}`;
}

// --- Config gate ---

export interface ApprovalsBridgePluginConfig {
  /** Off unless explicitly `true` — config is additive, existing operators unaffected. */
  enabled?: boolean;
  /** The operator DID the kernel notification is addressed `to` and the decided event must be signed `by`. */
  operatorDid?: string;
  /**
   * Which sources to drive (#33). Defaults to every known source
   * (`["system-agent", "skill-workshop"]`) when omitted. A source not in
   * this list neither lists nor subscribes — it is never constructed.
   */
  sources?: string[];
  /**
   * Optional explicit credential override for the plugin's own loopback
   * Gateway operator connection(s). Accepts a plain string or a SecretRef
   * (same style as `wsNotifications.hookToken`, #20) — never a literal in
   * config, never logged. When omitted, Gateway auth is resolved
   * automatically from the host's own `gateway` config (the same mechanism
   * the existing `approvalBridge` exec/plugin feature already relies on via
   * `resolveApprovalOverGateway`/`createOperatorApprovalsGatewayClient`) —
   * see README "Gateway approvals bridge" for why this is optional.
   */
  gatewayToken?: SecretInput;
  /** Retired inert config field; notifications use the selected agent's signed service-token lane. */
  notifyWebhookSecret?: SecretInput;
  /**
   * Skill Workshop source config (#35). There is no separate `enabled`
   * flag here: whether the `skill-workshop` source runs at all is already
   * governed by `approvals.sources` (default on) — adding a second on/off
   * switch would just create two ways to disable the same thing.
   * `operatorScopes` defaults to `["operator.read", "operator.admin"]` when
   * omitted or empty (#53) — see `DEFAULT_SKILL_WORKSHOP_OPERATOR_SCOPES`.
   */
  skillWorkshop?: {
    /**
     * Operator scopes to request on the skill-workshop source's OWN
     * loopback Gateway connection instead of the SDK's fixed
     * `["operator.approvals"]`-only default — see `gateway-operator-
     * client.ts`'s module doc for why this is necessary and
     * `docs/approvals-bridge.md` for the authority/security rationale.
     * Default (omitted or `[]`, #53): `["operator.read", "operator.admin"]` —
     * exactly what `skills.proposals.list`/`apply`/`reject` require; an empty
     * value used to leave the source failing every poll with `FORBIDDEN:
     * missing scope: operator.read` on strict/token-mode gateways. To opt out
     * of the broader authority, set `["operator.approvals"]` explicitly. Only scopes in
     * `gateway-operator-client.ts`'s `KNOWN_OPERATOR_GATEWAY_SCOPES` are
     * accepted — an unrecognized entry fails plugin startup with a clear
     * error instead of silently opening a connection the Gateway will
     * reject anyway.
     */
    operatorScopes?: string[];
  };
  /**
   * Mirrors the kernel's `OPERATOR_COUNTERSIGN_REQUIRED` (#2082/#44).
   * `false`/omitted (default): a decision missing `operatorSignature` is
   * still applied — unchanged v1 behavior. `true`: a decision (including a
   * withdrawal) that doesn't carry a valid `operatorSignature` is rejected
   * before ever reaching a source. A *supplied* signature is ALWAYS
   * verified against the operator DID's registered key regardless of this
   * flag — see `docs/notify-operator-approvals-contract.md`'s rollout
   * order and the README "Operator countersignature" section.
   */
  requireOperatorCountersignature?: boolean;
  /**
   * How often (ms) the bridge re-checks, via `getCurrent`, the approvals it
   * holds a loop block for (#66), so a block whose approval was settled
   * outside /jin (gateway UI / CLI) and has no expiry is cleared. Default
   * 60000; values below 5000 are raised to 5000; `0` disables the sweep.
   * See `resolveLoopBlockSweepIntervalMs`.
   */
  loopBlockSweepIntervalMs?: number;
}

/** Default interval of the stale-loop-block sweep (#66): conservative, one `getCurrent` per held approval per minute. */
export const DEFAULT_LOOP_BLOCK_SWEEP_INTERVAL_MS = 60_000;
/** Floor for a configured sweep interval, so a typo cannot hammer the Gateway. */
export const MIN_LOOP_BLOCK_SWEEP_INTERVAL_MS = 5000;

/**
 * Resolves `approvals.loopBlockSweepIntervalMs` (#66): omitted / non-finite /
 * negative → default, `0` → disabled, anything else → floored at
 * `MIN_LOOP_BLOCK_SWEEP_INTERVAL_MS`.
 */
export function resolveLoopBlockSweepIntervalMs(configured: number | undefined): number {
  if (typeof configured !== "number" || !Number.isFinite(configured) || configured < 0) {
    return DEFAULT_LOOP_BLOCK_SWEEP_INTERVAL_MS;
  }
  if (configured === 0) return 0;
  return Math.max(Math.floor(configured), MIN_LOOP_BLOCK_SWEEP_INTERVAL_MS);
}

/**
 * True only when the feature is explicitly enabled AND every value required
 * to run it safely is present. `enabled: false` (or omitted) means nothing
 * opens — config is additive and existing operators are unaffected.
 */
export function isApprovalsBridgeConfigured(
  config: ApprovalsBridgePluginConfig | undefined,
  agentDid: string | undefined,
): boolean {
  return Boolean(config?.enabled && config?.operatorDid?.trim() && agentDid?.trim());
}

/**
 * What the skill-workshop source's loopback Gateway connection requests when
 * `approvals.skillWorkshop.operatorScopes` is omitted or empty (#53): exactly
 * what `skills.proposals.list` (`operator.read`) and `apply`/`reject`
 * (`operator.admin`) require server-side. Without it the source fails every
 * poll with `FORBIDDEN: missing scope: operator.read` on token-mode gateways.
 */
export const DEFAULT_SKILL_WORKSHOP_OPERATOR_SCOPES: readonly string[] = ["operator.read", "operator.admin"];

/** Resolves the configured skill-workshop scopes, defaulting an omitted/empty list (#53). */
export function resolveSkillWorkshopOperatorScopes(configured: string[] | undefined): {
  scopes: string[];
  defaulted: boolean;
} {
  if (!configured || configured.length === 0) {
    return { scopes: [...DEFAULT_SKILL_WORKSHOP_OPERATOR_SCOPES], defaulted: true };
  }
  return { scopes: configured, defaulted: false };
}

export const KNOWN_APPROVAL_SOURCE_IDS = [
  "system-agent",
  "skill-workshop",
  "imajin-catalog",
  "gateway-exec",
] as const;
export type KnownApprovalSourceId = (typeof KNOWN_APPROVAL_SOURCE_IDS)[number];

/**
 * Sources driven when `approvals.sources` is omitted entirely. Deliberately
 * NOT every `KNOWN_APPROVAL_SOURCE_IDS` entry:
 *   - `imajin-catalog` (#36) is opt-in only, since most installs either have
 *     no `modelPolicy.allow` at all (already "allow any") or use the
 *     documented one-time `imajin/*` wildcard (see README).
 *   - `gateway-exec` (#38) grants remote-execution-grade `operator.approvals`
 *     authority over live host-exec approvals.
 * Both must be named explicitly in `approvals.sources` to activate, even
 * when the bridge itself is already enabled -- never enabled implicitly by
 * an existing `approvals.enabled: true` deployment that predates either.
 */
const DEFAULT_ENABLED_APPROVAL_SOURCE_IDS: readonly KnownApprovalSourceId[] = ["system-agent", "skill-workshop"];

/** Resolves `approvals.sources` to the set of source ids to drive, defaulting to `DEFAULT_ENABLED_APPROVAL_SOURCE_IDS` (opt-in-only sources excluded). */
export function resolveEnabledApprovalSourceIds(configured: string[] | undefined): Set<string> {
  if (!configured || configured.length === 0) return new Set(DEFAULT_ENABLED_APPROVAL_SOURCE_IDS);
  return new Set(configured.filter((id) => (KNOWN_APPROVAL_SOURCE_IDS as readonly string[]).includes(id)));
}

// --- The bridge itself (pure logic + orchestration; fully unit-testable) ---

export interface GatewayApprovalsBridgeConfig {
  /** Present in agents-map mode only; reads already-resolved sealed identities. */
  getRequester?: (agentId: string) => ApprovalRequester | undefined;
  operatorDid: string;
  agentDid: string;
  agentPrivateKeyHex?: string;
  agentSigner?: ImajinSigner;
  /**
   * Mirrors the kernel's `OPERATOR_COUNTERSIGN_REQUIRED` (#2082/#44): while
   * false (default), a decision missing `operatorSignature` is still
   * applied — today's v1 behavior, unchanged. Any `operatorSignature` that
   * IS supplied is verified UNCONDITIONALLY regardless of this flag — see
   * `verifyOperatorCountersignature`. Once true, a decision (including a
   * withdrawal) lacking a valid `operatorSignature` is rejected before it
   * ever reaches a source's `resolve()`.
   *
   * There is no kernel route today that surfaces the kernel node's own
   * flag value, so this cannot "discover" and mirror it automatically —
   * it must be set independently per install once the operator's /jin
   * client is confirmed to be sending real countersignatures. See the
   * README "Operator countersignature" section for the recommended
   * rollout order.
   */
  requireOperatorCountersignature?: boolean;
}

/** Default resolver when none is wired: a supplied `operatorSignature` can never be verified, so it fails closed rather than being silently trusted. */
const UNRESOLVED_OPERATOR_KEY_RESOLVER: OperatorKeyResolver = {
  async resolveOperatorPublicKey(): Promise<string | null> {
    return null;
  },
};

/** Backoff between publish attempts for a transient kernel failure (#52): 3 attempts, ~2.5s worst case, so a card still appears "within seconds". */
const DEFAULT_PUBLISH_RETRY_DELAYS_MS: number[] = [500, 2000];

/** Network errors and 5xx/408/429 may succeed on retry; any other kernel 4xx is a deterministic rejection. */
function isRetryablePublishError(err: unknown): boolean {
  if (!(err instanceof KernelNotifyError)) return true;
  return err.status >= 500 || err.status === 408 || err.status === 429;
}

type FailClosedOutcome = "denied" | "already-resolved" | "deny-failed";

/** Operator-facing wording for a fail-closed attempt (#52); never includes the command text. */
function describeFailClosedOutcome(
  sourceId: string,
  proposalId: string,
  outcome: FailClosedOutcome,
  reason: string,
): string {
  const prefix = `[imajin-approvals-bridge] ${sourceId} approval ${proposalId}`;
  const cause = `its /jin card could not be published: ${reason}.`;
  switch (outcome) {
    case "denied":
      return `${prefix} was DENIED because ${cause} The blocked caller received a refusal instead of timing out; re-run it once the bridge is healthy.`;
    case "already-resolved":
      return `${prefix} was already resolved elsewhere (not denied by the bridge) when ${cause} The blocked caller got whatever that other decision was.`;
    case "deny-failed":
      return `${prefix} was left pending because ${cause} The deny failed, so the blocked caller will time out.`;
  }
}

type TrackedProposal = StoredApprovalProposal;

export const ENTITLEMENT_CHECK_INTERVAL_MS = 5 * 60_000;
interface KernelSyncDeps {
  http: KernelHttp;
  cursorStore: ApprovalsCursorStore;
  operatorDid: string;
}
interface RejectedPublication {
  contentHash: string;
  retryAtMs: number;
  delayMs: number;
}

interface PublicationLedger {
  published: Map<string, TrackedProposal>;
  reservations: Map<string, Promise<void>>;
  rejectedPublishes?: Map<string, RejectedPublication>;
}

const publicationLedgerKey = Symbol.for("imajin.plugin.approval-publications");

function processPublicationLedger(key: string): PublicationLedger {
  const state = globalThis as typeof globalThis & {
    [publicationLedgerKey]?: Map<string, PublicationLedger>;
  };
  const ledgers = state[publicationLedgerKey] ??= new Map();
  let ledger = ledgers.get(key);
  if (!ledger) {
    ledger = { published: new Map(), reservations: new Map() };
    ledgers.set(key, ledger);
  }
  return ledger;
}

export class GatewayApprovalsBridge {
  private readonly published: Map<string, TrackedProposal>;
  private readonly rejectedPublishes: Map<string, RejectedPublication>;
  /**
   * Synchronous publish-slot reservation (#48, fixing the #33 TOCTOU): keyed
   * by proposalId, set the INSTANT `handleSourceRequested` decides to
   * publish — before the first `await` (payload signing) — so that
   * concurrent duplicate source events (the system-agent source fires
   * several times per proposal, observed 6x within ~50ms) all observe the
   * reservation and fall in behind it instead of each independently passing
   * a stale `published.has()` check. Every caller that finds an existing
   * reservation awaits it and returns without doing any work of its own —
   * only the reserving caller signs/publishes. Deleted in a `finally` once
   * that caller settles, so a genuine retry (next real event) after a
   * publish failure sees no leftover reservation and can publish for real.
   */
  private readonly reservations: Map<string, Promise<void>>;
  private readonly ownedReservations = new Set<Promise<void>>();
  /**
   * In-flight `handleKernelDecision` runs keyed by proposalId (#53): a live
   * WS push and a catch-up replay of the same decision share one run.
   */
  private readonly decisionsInFlight = new Map<string, Promise<DecisionOutcome>>();
  private readonly executionRegistry: ApprovalExecutionRegistry;
  private readonly loopTracker?: ApprovalLoopTracker;
  private readonly publishApprovalBinding?: (binding: SignedMessage<ApprovalLoopBinding>) => Promise<void>;
  /**
   * Set while the kernel is known NOT to push `operator.approval.decided` to
   * this agent (no active `operator:approvals` grant, #53). While set, every
   * proposal publish also warns the operator that approving it cannot be
   * applied, so a card that cannot be applied never looks applicable.
   */
  private degradedReason: string | undefined;
  private readonly logger: Logger;
  private readonly publishRetryDelaysMs: number[];
  private readonly unsubscribes: Unsubscribe[] = [];
  /** Marks the owning loop blocked while a card is pending (#64); observe-only, never throws. */
  private readonly loopBlocker?: ReturnType<typeof createApprovalLoopBlocker>;
  /** Stale-block sweep (#66): started lazily on the first held block, stopped when none remain and on `dispose()`. */
  private readonly loopSweepIntervalMs: number;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private sweeping = false;
  private disposed = false;
  private readonly shutdown = new AbortController();
  private readonly stateStore: ApprovalsStateStore;
  private readonly warningsInFlight = new Set<string>();
  private readonly now: () => number;
  private lastEntitlementCheck = Number.NEGATIVE_INFINITY;
  private entitlementCheck?: Promise<EntitlementState>;
  private entitlementTimer?: ReturnType<typeof setInterval>;
  private syncDeps?: KernelSyncDeps;
  private syncInFlight?: Promise<EntitlementState>;

  constructor(
    private readonly config: GatewayApprovalsBridgeConfig,
    private readonly sources: Map<string, ApprovalSource>,
    private readonly kernel: KernelNotifyClient,
    logger?: Logger,
    private readonly keyResolver: OperatorKeyResolver = UNRESOLVED_OPERATOR_KEY_RESOLVER,
    /** Human-facing warning channel (Telegram via `wsNotifications.directSend`); best-effort. */
    private readonly notifyOperator?: (text: string) => Promise<void>,
    options: {
      publishRetryDelaysMs?: number[];
      loopTracker?: ApprovalLoopTracker;
      /** MUST be the same instance used by session commands and other approval callbacks in live wiring. */
      executionRegistry?: ApprovalExecutionRegistry;
      /** Live wiring sends {type: "loop.approval.bound", attestation: binding} over the existing WS. */
      publishApprovalBinding?: (binding: SignedMessage<ApprovalLoopBinding>) => Promise<void>;
      /** Stale-loop-block sweep interval in ms (#66); `0` disables. Used as given — clamp config with `resolveLoopBlockSweepIntervalMs`. */
      loopBlockSweepIntervalMs?: number;
      /** Live registrations share dedup state across replacement/re-import. */
      publicationLedger?: PublicationLedger;
      stateStore?: ApprovalsStateStore;
      now?: () => number;
      kernelSync?: KernelSyncDeps;
    } = {},
  ) {
    this.stateStore = options.stateStore ?? new ApprovalsStateStore(undefined, {
      nodeUrl: "", agentDid: config.agentDid, operatorDid: config.operatorDid,
    });
    this.published = options.publicationLedger?.published ?? this.stateStore.proposals;
    for (const [id, proposal] of this.stateStore.proposals) {
      if (!this.published.has(id)) this.published.set(id, proposal);
    }
    this.now = options.now ?? Date.now;
    this.syncDeps = options.kernelSync;
    this.reservations = options.publicationLedger?.reservations ?? new Map();
    if (options.publicationLedger) options.publicationLedger.rejectedPublishes ??= new Map();
    this.rejectedPublishes = options.publicationLedger?.rejectedPublishes ?? new Map();
    this.publishRetryDelaysMs = options.publishRetryDelaysMs ?? DEFAULT_PUBLISH_RETRY_DELAYS_MS;
    this.executionRegistry = options.executionRegistry ?? new ApprovalExecutionRegistry();
    this.loopTracker = options.loopTracker;
    this.publishApprovalBinding = options.publishApprovalBinding;
    this.loopSweepIntervalMs = options.loopBlockSweepIntervalMs ?? DEFAULT_LOOP_BLOCK_SWEEP_INTERVAL_MS;
    if (options.loopTracker) this.loopBlocker = createApprovalLoopBlocker(options.loopTracker);
    this.logger = logger ?? defaultLogger();
    for (const source of this.sources.values()) {
      const unsubscribe = source.subscribe((request) => {
        void this.handleSourceRequested(source.id, request).catch((err: unknown) => {
          this.logger.error(`failed to handle ${source.id} request ${request.proposalId}: ${String(err)}`);
        });
      });
      this.unsubscribes.push(unsubscribe);
    }
  }

  /** True once this bridge has published (and is tracking) the given proposal id. */
  isPublished(proposalId: string): boolean {
    return this.published.has(proposalId);
  }

  /** True while approvals cannot be applied because the kernel will not push decisions to this agent (#53). */
  isDegraded(): boolean {
    return this.degradedReason !== undefined;
  }

  markDegraded(reason: string): void {
    this.degradedReason = reason;
  }

  clearDegraded(): void {
    this.degradedReason = undefined;
  }

  private async retireProposal(proposalId: string): Promise<void> {
    this.stateStore.outcomes.set(proposalId, "expired/superseded");
    this.forget(proposalId);
    await this.warnOnce(`stale:${proposalId}`,
      `Approval ${proposalId} expired/superseded at its source — NOT applied. ` +
      `The live kernel /spec has no signer expiry route (imajin-ai#3019); its /jin card cannot be retired remotely.`);
    await this.stateStore.persist();
  }

  private persistProposals(): Promise<void> {
    if (this.published !== this.stateStore.proposals) {
      this.stateStore.proposals.clear();
      for (const [id, proposal] of this.published) this.stateStore.proposals.set(id, proposal);
    }
    return this.stateStore.persist();
  }

  /** Bound to this bridge's lifetime; fake timers plus injected now() cover live lapse/renewal. */
  startEntitlementMonitoring(deps: KernelSyncDeps): void {
    if (this.disposed) return;
    this.syncDeps = deps;
    if (this.entitlementTimer) return;
    this.logger.warn("kernel /spec has no agent-readable grant expiresAt (imajin-ai#3018); " +
      "T-24h/T-1h warnings unavailable; entitlement will be checked every 5 min. Renew at /auth/agents → the grant → Renew.");
    this.entitlementTimer = setInterval(() => {
      void this.syncWithKernel(deps).catch((err: unknown) => {
        this.logger.error(`periodic approvals sync failed: ${String(err)}`);
      });
    }, ENTITLEMENT_CHECK_INTERVAL_MS);
    this.entitlementTimer.unref?.();
  }

  /** The signed card marker and the direct warning name the same remedy. */
  private async warnDegradedPublish(proposalId: string, kind: string): Promise<void> {
    const text = buildDegradedPublishWarning({ agentDid: this.config.agentDid, proposalId, kind });
    await this.warnOnce(`degraded:${proposalId}`, text);
  }

  private async warnOnce(key: string, text: string): Promise<void> {
    if (this.stateStore.warnings.has(key) || this.warningsInFlight.has(key)) return;
    this.warningsInFlight.add(key);
    this.logger.error(text);
    try {
      await this.notifyOperator?.(text);
      this.stateStore.warnings.add(key);
      await this.stateStore.persist();
    } catch (err) {
      this.logger.error(`failed to send degraded-bridge warning (${key}): ${String(err)}`);
    } finally {
      this.warningsInFlight.delete(key);
    }
  }

  /**
   * Runs on every WS (re)connect (#53), after the kernel confirmed auth:
   *  1. re-checks whether this agent holds `operator:approvals` and flips
   *     `degraded` accordingly (ONE ERROR log on the transition into
   *     degraded, one info on recovery);
   *  2. when entitled, re-reconciles pending source items (so a decision for
   *     an item the startup `list()` missed is not silently skipped) and
   *     replays missed `operator.approval.decided` events from the durable
   *     kernel log since the persisted cursor.
   * An inconclusive check (`unknown`) changes nothing and is retried on the
   * next connect. Never throws.
   */
  async syncWithKernel(deps: KernelSyncDeps): Promise<EntitlementState> {
    if (this.disposed) return { state: "unknown", reason: "bridge disposed" };
    this.syncInFlight ??= this.performKernelSync(deps).finally(() => { this.syncInFlight = undefined; });
    return this.syncInFlight;
  }

  private async performKernelSync(deps: KernelSyncDeps): Promise<EntitlementState> {
    const entitlement = await this.runPreflight(deps.http, deps.operatorDid);
    try {
      await this.reconcile();
      if (!this.disposed && entitlement.state === "entitled") {
        await runApprovalsCatchUp({
          http: deps.http,
          store: deps.cursorStore,
          applyDecision: (frame) => this.handleKernelDecision(frame),
          logger: this.logger,
        });
      }
    } catch (err) {
      this.logger.error(`approvals catch-up failed (will retry on next reconnect): ${String(err)}`);
    }
    return entitlement;
  }

  /** Preflight only (also used at startup, before the first reconcile publishes anything). Never throws. */
  async runPreflight(http: KernelHttp, operatorDid: string): Promise<EntitlementState> {
    if (this.disposed) return { state: "unknown", reason: "bridge disposed" };
    this.entitlementCheck ??= this.checkEntitlement(http, operatorDid).finally(() => { this.entitlementCheck = undefined; });
    return this.entitlementCheck;
  }

  private async checkEntitlement(http: KernelHttp, operatorDid: string): Promise<EntitlementState> {
    const entitlement = await checkApprovalsEntitlement(http);
    if (this.disposed) return entitlement;
    this.lastEntitlementCheck = this.now();
    if (entitlement.state === "missing") {
      if (!this.isDegraded()) {
        this.logger.error(describeMissingApprovalsGrant({ agentDid: this.config.agentDid, operatorDid }));
      }
      this.markDegraded("agent lacks operator:approvals");
    } else if (entitlement.state === "entitled") {
      const recovered = this.isDegraded();
      if (recovered) {
        this.logger.info("operator:approvals grant detected — bridge recovered, catching up missed decisions");
      }
      this.clearDegraded();
      if (recovered) this.scheduleRecovery();
    } else {
      this.logger.warn(
        `could not verify operator:approvals entitlement (${entitlement.reason}) — will re-check within 5 min`,
      );
    }
    return entitlement;
  }

  /** Stops observing every source. Does not evict already-tracked proposals. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.shutdown.abort();
    this.stopSweepTimer();
    if (this.entitlementTimer) clearInterval(this.entitlementTimer);
    for (const unsubscribe of this.unsubscribes) unsubscribe();
    this.loopBlocker?.dispose();
  }

  /** Stops tracking a proposal and unblocks its owning loop (#64). */
  private forget(proposalId: string): void {
    this.published.delete(proposalId);
    this.loopBlocker?.release(proposalId);
    void this.persistProposals();
  }

  private ensureSweepTimer(): void {
    if (this.disposed || this.sweepTimer || !this.loopBlocker || this.loopBlocker.pendingCount() === 0) return;
    if (!Number.isFinite(this.loopSweepIntervalMs) || this.loopSweepIntervalMs <= 0) return;
    this.sweepTimer = setInterval(() => {
      void this.sweepStaleLoopBlocks();
    }, this.loopSweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  private stopSweepTimer(): void {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /**
   * Stale-block sweep (#66). Sources have no "resolved elsewhere" push signal,
   * so an approval settled locally (gateway UI / CLI) with no `expiresAtMs`
   * would keep its loop blocked until the session ends. Re-checks, via
   * `getCurrent`, every proposal this bridge holds a block for and releases
   * the ones no longer pending. Observe-only: only ever unblocks; a failing
   * `getCurrent` is logged and the block is kept for the next sweep. Never
   * throws, never overlaps itself, and touches nothing the publish/decision
   * paths depend on.
   */
  async sweepStaleLoopBlocks(): Promise<void> {
    const blocker = this.loopBlocker;
    if (!blocker || this.sweeping || this.disposed) return;
    this.sweeping = true;
    try {
      for (const proposalId of blocker.heldProposalIds()) {
        await this.sweepOne(proposalId);
        if (this.disposed) return;
      }
    } catch (err) {
      this.logger.warn(`loop block sweep failed (ignored): ${String(err)}`);
    } finally {
      this.sweeping = false;
      if (blocker.pendingCount() === 0) this.stopSweepTimer();
    }
  }

  private async sweepOne(proposalId: string): Promise<void> {
    // No tracked entry means a restage is in flight (#66): its own path decides.
    const tracked = this.published.get(proposalId);
    const source = tracked ? this.sources.get(tracked.sourceId) : undefined;
    if (!tracked || !source) return;
    let current: ApprovalSourceCurrentState | null;
    try {
      current = await source.getCurrent(proposalId);
    } catch (err) {
      this.logger.warn(`loop block sweep: ${tracked.sourceId}.getCurrent failed for ${proposalId} (ignored): ${String(err)}`);
      return;
    }
    if (current?.pending) return;
    // Decided / restaged while the check was in flight: that path owns the block.
    if (this.published.get(proposalId) !== tracked) return;
    this.logger.info(`loop block sweep: ${proposalId} is no longer pending at ${tracked.sourceId} — unblocking its loop`);
    this.loopBlocker?.release(proposalId);
  }

  /**
   * Startup reconcile (#24, generalized by #33): an item staged while the
   * plugin was down would never fire a live `subscribe()` callback, so this
   * lists every currently-pending item from EVERY active source and
   * publishes only the ones this bridge has not already published in this
   * process lifetime.
   */
  async reconcile(): Promise<void> {
    for (const source of this.sources.values()) {
      if (this.disposed) return;
      await this.reconcileSource(source);
    }
  }

  private async reconcileSource(source: ApprovalSource): Promise<void> {
    let requests: ApprovalSourceRequest[];
    try {
      requests = await source.list();
    } catch (err) {
      this.logger.error(`startup reconcile: ${source.id}.list() failed: ${String(err)}`);
      return;
    }
    if (this.disposed) return;
    const present = new Set(requests.map((request) => request.proposalId));
    const orphanIds = [...this.published].filter(([id, tracked]) =>
      tracked.sourceId === source.id &&
      (!present.has(id) || (tracked.expiresAtMs !== undefined && tracked.expiresAtMs <= this.now())),
    ).map(([id]) => id);
    await Promise.all(orphanIds.map((id) => this.retireProposal(id)));
    for (const request of requests) {
      await this.handleSourceRequested(source.id, request);
    }
  }

  private async handleSourceRequested(sourceId: string, request: ApprovalSourceRequest): Promise<void> {
    if (this.disposed) return;
    const proposalId = request.proposalId;
    // Native exec ids are also session.approve/session.deny claim keys. Do not
    // permit aliases to split one approval across two execution registries.
    if (sourceId === "gateway-exec" && request.detail?.approvalId !== proposalId) {
      this.logger.error(`refused gateway-exec proposal ${proposalId}: native approvalId must equal proposalId`);
      return;
    }
    const predecessorReservation = this.reservations.get(proposalId);
    if (predecessorReservation && !this.ownedReservations.has(predecessorReservation)) {
      // A predecessor may still be finishing its POST (or cancelling retry).
      // Wait for its confirmed outcome before deduping or retrying ourselves.
      await predecessorReservation;
      return this.handleSourceRequested(sourceId, request);
    }
    if (this.published.has(proposalId)) {
      const tracked = this.published.get(proposalId)!;
      if (tracked.sourceId !== sourceId || !this.sameRequester(tracked.requester, request.requester)) return;
      try { this.requestAuthority(sourceId, request, tracked.signerDid, tracked.actAs); }
      catch { return; }
      // Restore this registration's loop hold without re-publishing the card.
      this.loopBlocker?.block(proposalId, tracked.owner, `awaiting operator approval (${request.kind})`, request.expiresAtMs);
      this.ensureSweepTimer();
      // Dedup by proposalId (#24): a reconnect/replay of the same event, or a
      // reconcile racing a live event for the same proposal, must never
      // re-publish.
      return;
    }
    // #48 fix: check-and-reserve the slot SYNCHRONOUSLY, with no `await`
    // between the `has`/`get` checks above/below and the `set` below. This
    // is what actually closes the TOCTOU window — the old code reserved
    // (`published.set`) only AFTER awaiting `buildApprovalRequestedPayload`
    // (signing), so every concurrent duplicate observed the pre-reservation
    // state and each proceeded to sign+publish independently.
    const existingReservation = this.reservations.get(proposalId);
    if (existingReservation) {
      // Someone else is already reserving/publishing this exact proposal —
      // await their outcome and skip; never sign or publish a second time.
      await existingReservation;
      return;
    }
    let settleReservation!: () => void;
    const reservation = new Promise<void>((resolve) => {
      settleReservation = resolve;
    });
    this.reservations.set(proposalId, reservation);
    this.ownedReservations.add(reservation);
    try {
      await this.publishSourceRequest(sourceId, request);
    } finally {
      this.reservations.delete(proposalId);
      this.ownedReservations.delete(reservation);
      settleReservation();
    }
  }

  private scheduleRecovery(): void {
    const deps = this.syncDeps;
    if (!deps || this.syncInFlight || this.disposed) return;
    // A publish may itself be awaiting preflight. Let its reservation finish
    // before reconcile inspects it, without awaiting recovery from preflight.
    void Promise.all(this.reservations.values()).then(() => this.syncWithKernel(deps)).catch((err: unknown) => {
      this.logger.error(`approval recovery sync failed: ${String(err)}`);
    });
  }

  private async refreshStaleEntitlement(): Promise<void> {
    if (this.syncDeps && this.now() - this.lastEntitlementCheck >= ENTITLEMENT_CHECK_INTERVAL_MS) {
      await this.runPreflight(this.syncDeps.http, this.syncDeps.operatorDid);
    }
  }

  private async prepareSourcePayload(
    sourceId: string, request: ApprovalSourceRequest, authority: ReturnType<GatewayApprovalsBridge["requestAuthority"]>,
  ): Promise<KernelApprovalRequestedPayload | undefined> {
    const proposalId = request.proposalId;
    if (request.expiresAtMs !== undefined && request.expiresAtMs <= this.now()) {
      await this.retireProposal(proposalId);
      return;
    }
    await this.refreshStaleEntitlement();
    if (this.disposed) return;
    const detail = {
      ...this.requestDetail(sourceId, request.detail, authority.signer.did),
      ...(this.isDegraded() ? {
        bridge: { degraded: true, reason: this.degradedReason, fix: "/auth/agents" },
      } : {}),
    };
    try {
      return await buildApprovalRequestedPayload(sourceId, { ...request, detail }, authority.signer);
    } catch (err) {
      if (this.disposed) return;
      this.logger.error(`failed to sign operator.approval.requested for ${proposalId}`);
      this.sources.get(sourceId)?.onPublishFailed?.(proposalId);
      await this.failClosedIfBlocking(sourceId, request, "could not sign the card");
      return;
    }
  }

  private async publishSourceRequest(sourceId: string, request: ApprovalSourceRequest): Promise<void> {
    const proposalId = request.proposalId;
    let authority: ReturnType<GatewayApprovalsBridge["requestAuthority"]>;
    try {
      authority = this.requestAuthority(sourceId, request);
    } catch {
      this.logger.error(`approval requester identity unavailable for ${proposalId}; withholding card`);
      this.sources.get(sourceId)?.onPublishFailed?.(proposalId);
      await this.failClosedIfBlocking(sourceId, request, "requester identity unavailable");
      return;
    }
    const payload = await this.prepareSourcePayload(sourceId, request, authority);
    if (!payload || this.disposed) return;
    // Sealed identity refresh may retire the signer while signing is in flight.
    try {
      authority.assertCurrent?.();
      this.requestAuthority(sourceId, request, payload.signerDid, authority.actAs);
    } catch {
      this.sources.get(sourceId)?.onPublishFailed?.(proposalId);
      await this.failClosedIfBlocking(sourceId, request, "requester identity unavailable");
      return;
    }
    const rejectionKey = `${sourceId}:${proposalId}`;
    if (this.holdRejectedPublish(sourceId, proposalId, payload.contentHash)) return;
    this.published.set(proposalId, {
      requester: request.requester ? structuredClone(request.requester) : undefined,
      signerDid: payload.signerDid,
      actAs: authority.actAs,
      sourceId,
      owner: request.owner,
      kind: request.kind,
      summary: request.summary,
      detail: payload.detail,
      expiresAtMs: request.expiresAtMs,
      sourceRevision: request.sourceRevision,
      contentHash: payload.contentHash,
    });
    try {
      await this.persistProposals();
      await this.publishWithRetry(sourceId, proposalId, payload, authority.kernel);
      this.rejectedPublishes.delete(rejectionKey);
      if (this.disposed) return;
      this.logger.info(
        `published operator.approval.requested for ${proposalId} (source=${sourceId}, kind=${payload.kind})`,
      );
      // The owning session / cron run now waits on an operator (#64). The
      // reason names the kind only — never the command text.
      this.loopBlocker?.block(
        proposalId,
        request.owner,
        `awaiting operator approval (${payload.kind})`,
        request.expiresAtMs,
      );
      this.ensureSweepTimer();
      await this.publishNativeApprovalBinding(request);
      if (!this.disposed && this.isDegraded()) {
        // Fire-and-forget: channel delivery must never hold the publish reservation.
        void this.warnDegradedPublish(proposalId, payload.kind);
      }
    } catch (err) {
      // The caller releases the reservation in finally. Do not keep a
      // phantom publication when a retired instance cancels a failed POST.
      this.forget(proposalId);
      if (this.disposed && isRetryablePublishError(err)) return;
      this.recordPublishFailure(sourceId, proposalId, payload.contentHash, err);
      if (this.disposed) return;
      await this.failClosedIfBlocking(sourceId, request, `the kernel refused or could not receive the card (${String(err)})`);
    }
  }
  private holdRejectedPublish(sourceId: string, proposalId: string, contentHash: string): boolean {
    const key = `${sourceId}:${proposalId}`;
    const rejected = this.rejectedPublishes.get(key);
    if (rejected?.contentHash === contentHash && Date.now() <= rejected.retryAtMs) {
      this.sources.get(sourceId)?.onPublishFailed?.(proposalId, { retryAtMs: rejected.retryAtMs });
      return true;
    }
    if (rejected && rejected.contentHash !== contentHash) this.rejectedPublishes.delete(key);
    return false;
  }

  private recordPublishFailure(sourceId: string, proposalId: string, contentHash: string, err: unknown): void {
    let failure: { retryAtMs: number } | undefined;
    let logFailure = true;
    if (err instanceof KernelNotifyError && err.status >= 400 && err.status < 500 && !isRetryablePublishError(err)) {
      const key = `${sourceId}:${proposalId}`;
      const previous = this.rejectedPublishes.get(key);
      const sameRevision = previous?.contentHash === contentHash;
      const delayMs = sameRevision ? Math.min(previous.delayMs * 2, 30 * 60_000) : 15_000;
      failure = { retryAtMs: Date.now() + delayMs };
      this.rejectedPublishes.set(key, { contentHash, delayMs, ...failure });
      logFailure = !sameRevision;
    }
    if (logFailure) {
      this.logger.error(`failed to publish operator.approval.requested for ${proposalId}: ${String(err)}`);
    }
    if (!this.disposed) this.sources.get(sourceId)?.onPublishFailed?.(proposalId, failure);
  }

  private messageSigner(): MessageSigner {
    if (this.config.agentSigner) {
      if (this.config.agentSigner.did !== this.config.agentDid) throw new Error("Signing identity mismatch");
      return { did: this.config.agentDid, signer: this.config.agentSigner };
    }
    if (!this.config.agentPrivateKeyHex) throw new Error("Approval signing identity unavailable");
    return { did: this.config.agentDid, privateKeyHex: this.config.agentPrivateKeyHex };
  }

  private sameRequester(a: ApprovalSourceRequest["requester"], b: ApprovalSourceRequest["requester"]): boolean {
    if ((a === undefined) !== (b === undefined)) return false;
    return canonicalize([a?.agentId ?? null, a?.sessionKey ?? null])
      === canonicalize([b?.agentId ?? null, b?.sessionKey ?? null]);
  }

  private resolveRequesterIdentity(
    getRequester: NonNullable<GatewayApprovalsBridgeConfig["getRequester"]>,
    request: Pick<ApprovalSourceRequest, "requester" | "owner">,
    expectedDid?: string,
    expectedActAs?: string,
  ): ApprovalRequester {
    const context = request.requester;
    const agentId = context && approvalRequesterAgentId(context);
    if (!agentId) throw new Error("Approval requester identity unavailable");
    if (request.owner?.sessionKey && request.owner.sessionKey !== context!.sessionKey) {
      throw new Error("Approval requester ownership conflict");
    }
    const identity = getRequester(agentId);
    if (!identity || (expectedDid && (identity.signer.did !== expectedDid || identity.actAs !== expectedActAs))) {
      throw new Error("Approval requester identity unavailable");
    }
    identity.assertCurrent?.();
    return identity;
  }

  private requestAuthority(
    sourceId: string,
    request: Pick<ApprovalSourceRequest, "requester" | "owner">,
    expectedDid?: string,
    expectedActAs?: string,
  ): { signer: MessageSigner; kernel: KernelNotifyClient; actAs?: string;
    assertCurrent?: () => void; publishBinding?: NonNullable<ApprovalRequesterIdentity["publishApprovalBinding"]> } {
    const getRequester = this.config.getRequester;
    if (getRequester) {
      // A reset owner is the command's target, not its operator originator.
      const administration = ["system-agent", "imajin-catalog", "session-reset"].includes(sourceId)
        && request.requester === undefined && (sourceId === "session-reset" || !request.owner);
      if (!administration) {
        const identity = this.resolveRequesterIdentity(getRequester, request, expectedDid, expectedActAs);
        return {
          signer: { did: identity.signer.did, signer: identity.signer },
          kernel: identity.kernel, actAs: identity.actAs, assertCurrent: identity.assertCurrent,
          publishBinding: identity.publishApprovalBinding,
        };
      }
    }
    const signer = this.messageSigner();
    if (expectedDid && signer.did !== expectedDid) throw new Error("Approval requester identity changed");
    return { signer, kernel: this.kernel, publishBinding: this.publishApprovalBinding };
  }

  private requestDetail(sourceId: string, detail: Record<string, unknown> | undefined, did: string) {
    // The native exec adapter's legacy requestedBy is not requester evidence.
    return this.config.getRequester && sourceId === "gateway-exec" ? { ...detail, requestedBy: did } : detail;
  }

  /** Authenticated reconnect replay: closed sockets may have dropped startup bindings. */
  async republishApprovalBindings(): Promise<void> {
    if (this.disposed) return;
    await Promise.all(Array.from(this.published, ([proposalId, tracked]) =>
      this.publishNativeApprovalBinding({ proposalId, owner: tracked.owner, requester: tracked.requester }, true),
    ));
  }

  /** Publishes a signed public binding from the local owner's active loop only. */
  private async publishNativeApprovalBinding(
    request: Pick<ApprovalSourceRequest, "proposalId" | "owner" | "requester">,
    replay = false,
  ): Promise<void> {
    if (this.disposed) return;
    // A reset scope grant is resolved by its signed operator decision, not
    // exec/plugin.approval.resolve. Its owner still blocks the Runs loop.
    if (this.published.get(request.proposalId)?.sourceId === "session-reset") return;
    if (!request.owner || !this.loopTracker?.lookupRef) return;
    try {
      const tracked = this.published.get(request.proposalId);
      if (!tracked || (this.config.getRequester && !tracked.signerDid)) return;
      const authority = this.requestAuthority(tracked.sourceId, request, tracked.signerDid, tracked.actAs);
      // The local source owns this ref. Never trust detail.sessionKey or a
      // client-selected destination; lookupRef only returns active loops.
      const loop = this.loopTracker.lookupRef(request.owner);
      if (!loop?.loopId || loop.agentDid !== authority.signer.did) return;
      const previous = this.executionRegistry.getBinding(request.proposalId);
      if (replay && previous?.loopId !== loop.loopId) return;
      const payload: ApprovalLoopBinding = {
        loopId: loop.loopId,
        principalDid: this.config.operatorDid,
        agentDid: authority.signer.did,
        approvalId: request.proposalId,
      };
      this.executionRegistry.bind(payload);
      if (!authority.publishBinding) return;
      const binding = await signMessage(payload, { ...authority.signer, type: "agent" });
      if (this.disposed) return;
      authority.assertCurrent?.();
      this.requestAuthority(tracked.sourceId, request, tracked.signerDid, tracked.actAs);
      await authority.publishBinding(binding);
    } catch {
      // Signer/provider diagnostics can contain secret material.
      this.logger.warn(`failed to publish approval loop binding for ${request.proposalId}`);
    }
  }

  /**
   * Publishes the card, retrying ONLY failures that can succeed on a retry
   * (network error, 5xx, 408, 429) with `publishRetryDelaysMs` backoff.
   * A deterministic kernel rejection (any other 4xx — e.g. a 400 on a
   * malformed `detail`) is thrown immediately: retrying it only delays the
   * operator-visible failure (#52).
   */
  private async publishWithRetry(
    sourceId: string,
    proposalId: string,
    payload: KernelApprovalRequestedPayload,
    kernel: KernelNotifyClient,
    attempt = 0,
  ): Promise<void> {
    if (this.disposed) throw new Error("approvals bridge retired");
    try {
      const tracked = this.published.get(proposalId);
      if (!tracked) throw new Error("Approval requester identity unavailable");
      this.requestAuthority(sourceId, tracked, payload.signerDid, tracked.actAs);
      await kernel.publishApprovalRequested(payload);
    } catch (err) {
      if (this.disposed) throw err;
      const delay = this.publishRetryDelaysMs[attempt];
      if (delay === undefined || !isRetryablePublishError(err)) throw err;
      this.logger.warn(
        `publish of ${proposalId} (source=${sourceId}) failed transiently, retrying in ${delay}ms: ${String(err)}`,
      );
      if (delay > 0) await this.waitForRetry(delay);
      await this.publishWithRetry(sourceId, proposalId, payload, kernel, attempt + 1);
    }
  }

  private waitForRetry(delay: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.shutdown.signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, delay);
      this.shutdown.signal.addEventListener("abort", finish, { once: true });
      if (this.disposed) finish();
    });
  }

  /**
   * #52 fail-loud: a source flagged `failClosedOnPublishError` has a live
   * caller blocked on this item (an ask-gated exec waiting on the Gateway).
   * If its card cannot be published nobody can ever decide it, so the caller
   * would sit until its own timeout and be SIGTERMed with no explanation.
   * Instead the item is resolved with `reject` (a clean refusal), the ERROR
   * log and the operator notice name the proposal id and the reason, and the
   * exact command text is never included (it is shown on the card only).
   * The deny is awaited, but the operator notify is fire-and-forget: a slow
   * notify CLI must never hold the publish reservation. Never throws.
   */
  private async failClosedIfBlocking(sourceId: string, request: ApprovalSourceRequest, reason: string): Promise<void> {
    const source = this.sources.get(sourceId);
    if (!source?.failClosedOnPublishError) return;
    const proposalId = request.proposalId;
    let outcome: FailClosedOutcome;
    try {
      if (!this.executionRegistry.claim(proposalId)) return;
      // `applied: false` means the Gateway approval was already settled (e.g.
      // the operator approved it on another surface) — the deny did NOT take effect.
      const { applied } = await source.resolve(proposalId, "reject", request.sourceRevision);
      outcome = applied ? "denied" : "already-resolved";
    } catch (err) {
      outcome = "deny-failed";
      this.logger.error(
        `could not deny ${sourceId} approval ${proposalId} after its /jin card failed to publish: ${String(err)}`,
      );
    }
    const text = describeFailClosedOutcome(sourceId, proposalId, outcome, reason);
    this.logger.error(text);
    if (!this.notifyOperator) return;
    void this.notifyOperator(text).catch((err: unknown) => {
      this.logger.error(`failed to notify the operator about the unpublished ${sourceId} approval ${proposalId}: ${String(err)}`);
    });
  }

  /**
   * Handles one inbound kernel `bus_event` frame — from the live WS push OR
   * from the durable catch-up read (#53); both go through this exact path.
   * Only ever acts on `operator.approval.decided`; every other event type is
   * ignored. Concurrent calls for the SAME proposal (a live push racing a
   * catch-up replay) share one in-flight run, so a decision is applied at
   * most once; a later replay finds the proposal no longer tracked/pending
   * and is a no-op.
   */
  async handleKernelDecision(frame: KernelBusEventFrame): Promise<DecisionOutcome> {
    if (this.disposed) return "noop";
    if (frame.eventType !== "operator.approval.decided") return "noop";
    const proposalId = (frame.payload as { proposalId?: unknown } | undefined)?.proposalId;
    if (typeof proposalId !== "string" || proposalId.length === 0) {
      return this.processKernelDecision(frame);
    }
    const inFlight = this.decisionsInFlight.get(proposalId);
    if (inFlight) return inFlight;
    const run = this.processKernelDecision(frame).finally(() => {
      this.decisionsInFlight.delete(proposalId);
    });
    this.decisionsInFlight.set(proposalId, run);
    return run;
  }

  private async processKernelDecision(frame: KernelBusEventFrame): Promise<DecisionOutcome> {
    const payload = frame.payload as
      | Partial<{
          proposalId: string;
          decision: string;
          decidedBy: string;
          contentHash: string;
          decidedAt: string;
          operatorSignature: unknown;
          mode: unknown;
          replyMessage: unknown;
        }>
      | undefined;
    const proposalId = payload?.proposalId;
    if (typeof proposalId !== "string" || proposalId.length === 0) {
      this.logger.warn("dropped malformed operator.approval.decided (missing proposalId)");
      return "rejected";
    }

    // Auth (load-bearing, #24): the decided event must be kernel-witnessed
    // (delivered over this agent's OWN authenticated, grant-scoped kernel WS
    // — see module doc) AND signed/attributed to exactly the configured
    // operator DID on every identity field the envelope carries. This is
    // CHANNEL trust only — it proves the kernel recorded a decision, never
    // that the operator actually made it (#44/`ima-jin/imajin-ai#2082`): see
    // `verifyOperatorCountersignature` below, which is what actually
    // establishes that. A decision is never applied on either check alone.
    //
    // `subject` is the ADDRESSEE of one copy of the event: the kernel
    // publishes the same signed decision once per recipient (ima-jin/imajin-
    // ai#2337, `publishApprovalDecided`) — one addressed to the operator DID
    // and one to the requesting agent's own DID. The agent's grant-bound
    // subscription (self-audience) receives the agent-addressed copy, so
    // both are legitimate; the authenticity fields (`issuer`, `decidedBy`,
    // and the operator countersignature below) still must be the operator.
    const operatorDid = this.config.operatorDid;
    const isOperator =
      frame.issuer === operatorDid &&
      (frame.subject === operatorDid || frame.subject === this.config.agentDid) &&
      payload?.decidedBy === operatorDid;
    if (!isOperator) {
      this.logger.warn(
        `rejected operator.approval.decided for ${proposalId}: signer is not the configured operator`,
      );
      return "rejected";
    }

    if (
      payload?.decision !== "withdrawn" &&
      payload?.decision !== "approve" &&
      payload?.decision !== "deny" &&
      payload?.decision !== "reject"
    ) {
      this.logger.warn(
        `ignoring operator.approval.decided for ${proposalId}: unrecognized decision ${String(payload?.decision)}`,
      );
      return "rejected";
    }
    // `payload` is narrowed non-undefined from here on (TS control-flow
    // analysis of the aliased `payload?.decision` checks above).
    const rawDecision = payload.decision;

    const tracked = this.published.get(proposalId);
    if (!tracked) {
      // Idempotent (#24): unknown to this bridge — either never published,
      // already resolved+evicted, or from a prior process lifetime that a
      // startup reconcile has not (yet) repopulated. No-op, one log line.
      this.logger.info(`operator.approval.decided for ${proposalId}: not tracked by this bridge — no-op`);
      if (rawDecision === "approve" && this.stateStore.outcomes.get(proposalId) !== "applied") {
        await this.retireProposal(proposalId);
      }
      return "noop";
    }

    const source = this.sources.get(tracked.sourceId);
    if (!source) {
      // Config changed (source disabled) between publish and decision.
      this.logger.error(
        `operator.approval.decided for ${proposalId}: source "${tracked.sourceId}" is no longer active — no-op`,
      );
      return "noop";
    }

    // #2084 check 1 (unchanged; applied uniformly to `withdrawn` too by
    // #44): the decided event must echo back EXACTLY the `contentHash` this
    // bridge signed and published for this proposal — a human countersigns
    // exactly what they were shown, so an echoed hash that doesn't match
    // means kernel-side tampering/corruption, or a decision bound to a
    // since-superseded (re-staged) version. Cheap and RPC-free, so it is
    // checked before ever contacting the source.
    if (payload.contentHash !== tracked.contentHash) {
      await this.handleDrift(
        source,
        tracked,
        proposalId,
        "operator.approval.decided contentHash does not match the staged proposal",
      );
      return "rejected";
    }

    // #44/`ima-jin/imajin-ai#2082`: verify the OPERATOR's own
    // countersignature — never the kernel's witness signature checked
    // above. Runs for EVERY decision, including `withdrawn`, before
    // anything is ever treated as accepted: a kernel-forged withdrawal must
    // be rejected exactly like a kernel-forged approve/reject before it can
    // reach a source's terminal non-apply action.
    const signatureCheck = await this.verifyOperatorCountersignature(tracked, rawDecision, payload);
    if (this.disposed) return "noop";
    if (!signatureCheck.ok) {
      this.logger.warn(`rejected operator.approval.decided for ${proposalId}: ${signatureCheck.error}`);
      return "rejected";
    }

    if (rawDecision === "withdrawn" && !source.withdrawalDecision) {
      // Sources without a terminal non-apply action retain the documented no-op.
      this.logger.info(
        `operator.approval.decided withdrawn for ${proposalId} — no source action (source has no cancel analog)`,
      );
      return "noop";
    }
    const decision: ApprovalDecision = rawDecision === "approve" ? "approve" : "reject";
    if (tracked.expiresAtMs !== undefined && tracked.expiresAtMs <= this.now()) {
      await this.retireProposal(proposalId);
      return "noop";
    }

    let current: ApprovalSourceCurrentState | null;
    try {
      current = await source.getCurrent(proposalId);
    } catch (err) {
      this.logger.error(`${tracked.sourceId}.getCurrent failed for ${proposalId}: ${String(err)}`);
      // Transient and BEFORE any state change: keep the proposal tracked and tell
      // catch-up not to advance its cursor past this event (#53).
      return "deferred";
    }
    if (this.disposed) return "noop";
    if (!current || !current.pending) {
      // Idempotent (#24): already resolved/expired/unknown at the source.
      this.logger.info(
        `operator.approval.decided for ${proposalId}: no longer pending at ${tracked.sourceId} — no-op`,
      );
      await this.retireProposal(proposalId);
      return "noop";
    }

    if (this.config.getRequester) {
      try {
        if (!tracked.signerDid || !this.sameRequester(tracked.requester, current.requester)) {
          throw new Error("Approval requester changed");
        }
        this.requestAuthority(tracked.sourceId, tracked, tracked.signerDid, tracked.actAs);
        this.requestAuthority(tracked.sourceId, { requester: current.requester, owner: tracked.owner }, tracked.signerDid, tracked.actAs);
      } catch {
        this.logger.warn(`rejected approval ${proposalId}: requester ownership or identity unavailable`);
        return "rejected";
      }
    }

    // #2084 check 2: recompute the FULL digest from the source's CURRENT
    // `sourceRevision` + `detail` and compare against what was originally
    // signed — catches drift even when only `detail` changed (e.g. a
    // proposal's description was revised) without necessarily changing the
    // source's own native revision pin. `kind`/`summary`/`source` are
    // assumed stable for the life of one proposal id (see module doc).
    const recomputedHash = current.sourceRevision
      ? await computeContentHash(
          buildDigestFields({
            proposalId,
            source: tracked.sourceId,
            kind: tracked.kind,
            summary: tracked.summary,
            detail: {
              ...this.requestDetail(tracked.sourceId, current.detail, tracked.signerDid ?? this.config.agentDid),
              // Old persisted cards retain their exact original digest during
              // rollout. Use only the locally staged legacy field, never a
              // kernel echo or an execution destination. New cards omit it.
              ...(tracked.sourceId === "gateway-exec" && tracked.detail?.sessionKey !== undefined
                ? { sessionKey: tracked.detail.sessionKey } : {}),
              ...(tracked.detail?.bridge !== undefined ? { bridge: tracked.detail.bridge } : {}),
            },
            sourceRevision: current.sourceRevision,
          }),
        )
      : null;
    if (this.disposed) return "noop";
    if (!recomputedHash || recomputedHash !== tracked.contentHash) {
      await this.handleDrift(source, tracked, proposalId, "contentHash no longer matches the staged proposal");
      return "rejected";
    }

    try {
      // Async key/source/hash reads cannot let an approval cross its native deadline.
      if (this.published.get(proposalId) !== tracked) return "noop";
      if (tracked.expiresAtMs !== undefined && tracked.expiresAtMs <= this.now()) {
        await this.retireProposal(proposalId);
        return "noop";
      }
      // No await between the final identity check, claim and source execution.
      if (this.config.getRequester) {
        this.requestAuthority(tracked.sourceId, tracked, tracked.signerDid, tracked.actAs);
      }
      if (!this.executionRegistry.claim(proposalId)) {
        this.logger.info(`approval ${proposalId} was claimed by another execution rail — no-op`);
        this.forget(proposalId);
        return "noop";
      }
      const result = await source.resolve(proposalId, decision, tracked.sourceRevision);
      this.logger.info(`applied ${decision} for ${proposalId} (source=${tracked.sourceId}, applied=${result.applied})`);
      this.stateStore.outcomes.set(proposalId, "applied");
      this.forget(proposalId);
      return "applied";
    } catch (err) {
      if (err instanceof ApprovalContentDriftError) {
        await this.handleDrift(source, tracked, proposalId, err.message);
        return "rejected";
      }
      // The Gateway/source treats a repeat of the SAME decision as
      // idempotent success and errors cleanly on a genuine conflict (#24) —
      // log, never crash the bridge.
      this.logger.warn(`approval.resolve failed for ${proposalId} (${decision}): ${String(err)}`);
      this.forget(proposalId);
      return "rejected";
    }
  }

  /**
   * #44/`ima-jin/imajin-ai#2082`: verifies `payload.operatorSignature`
   * (when present) directly against the operator DID's registered Ed25519
   * public key — never the kernel's witness signature, and never a
   * `contentHash` value read off the wire event. The fields verified are
   * reconstructed from `tracked.contentHash` (THIS bridge's own record of
   * what it published in the matching `operator.approval.requested`),
   * with exactly one wire prefix removed: /jin signs the bare lowercase
   * digest, not the sha256:-prefixed bus value (#102). Optional mode and
   * replyMessage are included verbatim when present. The wire echo check
   * above remains exact; no event-supplied hash replaces the staged pin.
   *
   * Mirrors the kernel's own config semantics
   * (`OPERATOR_COUNTERSIGN_REQUIRED`, see `GatewayApprovalsBridgeConfig`):
   * while `requireOperatorCountersignature` is off (default), an absent
   * signature is tolerated (today's v1 behavior) — but a signature that IS
   * supplied is verified unconditionally, and a malformed or invalid one is
   * ALWAYS rejected regardless of the flag.
   */
  private async verifyOperatorCountersignature(
    tracked: TrackedProposal,
    rawDecision: string,
    payload: { decidedAt?: string; operatorSignature?: unknown; mode?: unknown; replyMessage?: unknown },
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    // The reset contract signs exactly three fields; generic decision modes
    // or replies must never turn this one-shot grant into another authority.
    if (["session-reset", "connection-send"].includes(tracked.sourceId) && (payload.mode !== undefined || payload.replyMessage !== undefined)) {
      return { ok: false, error: "one-shot decisions do not accept mode or replyMessage" };
    }
    const parsed = parseOperatorSignature(payload.operatorSignature);
    if (!parsed.ok) {
      return { ok: false, error: `malformed operatorSignature: ${parsed.error}` };
    }
    if (!parsed.value) {
      if (this.config.requireOperatorCountersignature || ["imajin-catalog", "session-reset", "connection-send"].includes(tracked.sourceId)) {
        return { ok: false, error: "operatorSignature is required on this bridge but was not supplied" };
      }
      return { ok: true };
    }
    if (typeof payload.decidedAt !== "string" || payload.decidedAt.length === 0) {
      return { ok: false, error: "decidedAt is required when operatorSignature is present" };
    }
    const contentHash = tracked.contentHash.replace(/^sha256:/, "");
    if (!/^[0-9a-f]{64}$/.test(contentHash)) {
      return { ok: false, error: "invalid staged contentHash for operator signature" };
    }
    if (payload.mode !== undefined && typeof payload.mode !== "string") {
      return { ok: false, error: "mode must be a string when present" };
    }
    if (payload.replyMessage !== undefined && typeof payload.replyMessage !== "string") {
      return { ok: false, error: "replyMessage must be a string when present" };
    }
    const operatorPublicKeyHex = await this.keyResolver.resolveOperatorPublicKey(this.config.operatorDid);
    if (!operatorPublicKeyHex) {
      return { ok: false, error: "could not resolve the operator DID to a registered public key" };
    }
    return verifyOperatorSignature(
      {
        contentHash,
        decision: rawDecision,
        decidedAt: payload.decidedAt,
        ...(payload.mode !== undefined ? { mode: payload.mode } : {}),
        ...(payload.replyMessage !== undefined ? { replyMessage: payload.replyMessage } : {}),
      },
      parsed.value,
      operatorPublicKeyHex,
    );
  }

  /**
   * Shared handling for a detected content-hash drift, whether caught
   * before ever calling `resolve` (pre-check) or via a thrown
   * `ApprovalContentDriftError` from `resolve` itself (race-window
   * fallback). Publishes the best-effort kernel mismatch notice, then
   * branches on the source's `onDriftPolicy`.
   */
  private async handleDrift(
    source: ApprovalSource,
    tracked: TrackedProposal,
    proposalId: string,
    reason: string,
  ): Promise<void> {
    if (this.disposed) return;
    this.logger.warn(`content hash mismatch for ${proposalId} (source=${tracked.sourceId}) — refusing to apply decision`);
    try {
      const authority = this.requestAuthority(tracked.sourceId, tracked, tracked.signerDid, tracked.actAs);
      await authority.kernel.publishMismatch(proposalId, reason);
    } catch (err) {
      this.logger.error(`failed to publish operator.approval.mismatch for ${proposalId}: ${String(err)}`);
    }
    if (this.disposed) return;
    if (source.onDriftPolicy === "restage") {
      // Keep the loop-block hold across the restage (#66): only the tracked
      // entry is evicted so the re-list republishes the card, and the re-block
      // is idempotent — the Runs lane sees one continuous block instead of an
      // unblock→block pair. If the item did not come back (resolved meanwhile)
      // the hold is released; a failed republish releases it via `forget`.
      this.published.delete(proposalId);
      try {
        await this.reconcileSource(source);
      } finally {
        if (!this.published.has(proposalId)) this.loopBlocker?.release(proposalId);
      }
    }
    // "leave" (default, #24 parity): keep the stale entry tracked until a
    // full reconcile/reconnect naturally repopulates it.
  }
}

// --- Live wiring (SDK/network — isolated from the pure class above) ---

type SecretSource = "secretRef" | "config" | "env" | "none";

/**
 * Resolves a SecretInput the same way `notification-injector.ts`'s
 * `resolveHookToken` does: config SecretRef -> config plain string -> env
 * fallback -> none. Only the SecretRef branch touches the plugin SDK (via a
 * dynamic import), so the plain-string/env/none paths never need it to
 * resolve on disk.
 */
async function resolveApprovalsSecret(
  api: unknown,
  raw: SecretInput | undefined,
  envVar: string,
): Promise<{ value: string | undefined; source: SecretSource }> {
  if (raw && typeof raw === "object") {
    try {
      const { isSecretRef } = await import("openclaw/plugin-sdk/secret-input-runtime");
      if (isSecretRef(raw)) {
        const { resolveSecretRefValues } = await import("openclaw/plugin-sdk/secret-ref-runtime");
        const config =
          (api as { runtime?: { config?: { current?: () => unknown } } })?.runtime?.config?.current?.() ?? {};
        const resolved = await resolveSecretRefValues([raw], { config, env: process.env });
        const value = resolved.values().next().value;
        const trimmed = typeof value === "string" ? value.trim() : "";
        if (trimmed) return { value: trimmed, source: "secretRef" };
      }
    } catch {
      console.warn(
        `[imajin-approvals-bridge] SecretRef for ${envVar} failed to resolve — falling back`,
      );
    }
  } else if (typeof raw === "string" && raw.trim()) {
    return { value: raw.trim(), source: "config" };
  }
  const envValue = process.env[envVar]?.trim();
  if (envValue) return { value: envValue, source: "env" };
  return { value: undefined, source: "none" };
}

/** Live `KernelNotifyClient` over `POST /notify/api/send`. */
export interface StartGatewayApprovalsBridgeDeps {
  /** Dynamic active sealed identities; does not grant operator handlers to their sockets. */
  getRequesterIdentity?: (agentId: string) => ApprovalRequesterIdentity | undefined;
  /** Internal per-request source; never opens an admin connection at startup. */
  sessionResetSource?: ApprovalSource;
  /** Internal tool send source, bound to each calling agent's sealed identity. */
  connectionSendSource?: ApprovalSource;
  /** Retire resources even while asynchronous source startup is pending. */
  signal?: AbortSignal;
  did?: string;
  keypairPath?: string;
  signer?: ImajinSigner;
  actAs?: string;
  nodeUrl: string;
  /**
   * Wires the opt-in `"imajin-catalog"` source (#36 item 3). Omitted unless
   * the imajin provider (`../imajin-provider.ts`) was registered — a config
   * with `approvals.sources` naming `"imajin-catalog"` but no accessor here
   * logs a warning and never starts that one source.
   */
  imajinCatalog?: {
    listDiscoveredModels: () => readonly ImajinRuntimeModel[];
    isDiscoveryReady: () => boolean;
  };
  /**
   * Resolves an operator DID to its registered Ed25519 public key (#44) —
   * this plugin's EXISTING DID resolver (`ImajinClient.getIdentity`, `GET
   * /registry/api/identity/:did`), reused rather than adding a second one.
   * Required to verify any `operatorSignature` the kernel supplies on
   * `operator.approval.decided`; when omitted, a *present* signature is
   * unverifiable and therefore rejected (fails closed) — see
   * `verifyOperatorCountersignature`.
   */
  identityClient?: IdentityLookupClient;
  /**
   * Authenticated kernel HTTP access (this plugin's existing
   * `ImajinClient.requestRaw`, same challenge-response session) used for the
   * `operator:approvals` entitlement preflight and the decided-event
   * catch-up read (#53). When omitted the bridge behaves exactly as before
   * #53 (no preflight, no catch-up) and logs a warning.
   */
  kernelHttp?: KernelHttp;
  /** `wsNotifications.stateDir` — where the catch-up cursor is persisted (defaults next to `keypairPath`, see `resolveStateDir`). */
  stateDir?: string;
  /** `wsNotifications.directSend` — the existing Telegram path, used for the degraded-bridge warning on each publish. */
  directSend?: DirectSendConfig;
  /**
   * The loops-rail tracker (#46/#64). When set, the loop owning a pending
   * approval is marked blocked until the approval is decided or expires.
   * Observe-only: a failing block/unblock never affects the approval flow.
   */
  loopTracker?: ApprovalLoopTracker;
  /** Shared runtime claims, also injected into session commands and legacy callbacks. */
  executionRegistry?: ApprovalExecutionRegistry;
  publishApprovalBinding?: (binding: SignedMessage<ApprovalLoopBinding>) => Promise<void>;
}

/** What `startGatewayApprovalsBridge` hands back to `index.ts`. */
export interface StartedGatewayApprovalsBridge {
  onKernelFrame: (frame: unknown) => void;
  /** Call on every WS (re)connect, after the kernel's auth-ok: re-runs the entitlement preflight and the decided-event catch-up (#53). Never throws. */
  onKernelConnected: () => Promise<void>;
  /** True while the agent lacks `operator:approvals` (#53). */
  isDegraded: () => boolean;
  dispose: () => void;
}
type BridgeApi = DirectChannelApi;
function createOperatorNotifier(api: BridgeApi, directSend: DirectSendConfig | undefined) {
  return directSend?.target ? (text: string) => sendDirectChannelMessage(directSend, text, api) : undefined;
}
interface LiveSourceOptions {
  api: BridgeApi;
  config: ApprovalsBridgePluginConfig;
  deps: StartGatewayApprovalsBridgeDeps;
  resources: RegistrationLifecycle;
  gatewayToken?: string;
  stateStore: ApprovalsStateStore;
  onExecReconnected: () => void;
}

/** Own a connection before awaiting start(), including partial startups. */
async function ownConnection<T extends { start: () => Promise<void>; stop: () => void }>(
  resources: RegistrationLifecycle,
  pending: Promise<T>,
): Promise<T> {
  const live = await pending;
  if (!resources.active) {
    live.stop();
    throw new Error("approvals bridge retired");
  }
  resources.add(live.stop);
  try {
    await live.start();
  } catch (err) {
    live.stop();
    throw err;
  }
  if (!resources.active) {
    live.stop();
    throw new Error("approvals bridge retired");
  }
  return live;
}

async function startWorkshopSource(options: LiveSourceOptions): Promise<ApprovalSource> {
  const { scopes: operatorScopes, defaulted } = resolveSkillWorkshopOperatorScopes(
    options.config.skillWorkshop?.operatorScopes,
  );
  assertKnownOperatorGatewayScopes(operatorScopes, "approvals.skillWorkshop.operatorScopes");
  if (defaulted) {
    console.log(
      `[imajin-approvals-bridge] approvals.skillWorkshop.operatorScopes not set — defaulting to ${JSON.stringify(operatorScopes)} (set ["operator.approvals"] to opt out)`,
    );
  }
  const live = await ownConnection(options.resources, createLiveSkillWorkshopConnection(options.api, {
    gatewayTokenOverride: options.gatewayToken,
    clientDisplayName: "Imajin Gateway approvals bridge (skill-workshop)",
    operatorScopes,
  }));
  return createSkillWorkshopSource(live.client, { requireAgentContext: Boolean(options.deps.getRequesterIdentity) });
}

async function startCatalogSource(options: LiveSourceOptions): Promise<ApprovalSource | undefined> {
  const catalog = options.deps.imajinCatalog;
  if (!catalog) {
    console.warn(
      '[imajin-approvals-bridge] approvals.sources includes "imajin-catalog" but no catalog accessor was wired (imajin provider not registered) — source not started',
    );
    return undefined;
  }
  const live = await ownConnection(options.resources, createLiveImajinCatalogConnection(options.api, {
    gatewayTokenOverride: options.gatewayToken,
    clientDisplayName: "Imajin Gateway approvals bridge (imajin-catalog)",
  }));
  return createImajinCatalogSource({
    listDiscoveredModels: catalog.listDiscoveredModels,
    isDiscoveryReady: catalog.isDiscoveryReady,
    gateway: live.client,
  }, {
    state: options.stateStore.catalog,
    persistState: () => options.stateStore.persist(),
  });
}

async function startExecSource(options: LiveSourceOptions): Promise<ApprovalSource> {
  const live = await ownConnection(options.resources, createLiveGatewayExecConnection(options.api, {
    gatewayTokenOverride: options.gatewayToken,
    clientDisplayName: "Imajin Gateway approvals bridge (gateway-exec)",
    // Broadcasts missed while disconnected are not replayed; re-list them.
    onReconnected: options.onExecReconnected,
  }));
  // The kernel's internal-only outcome route is not agent authority.
  // Do not wire it with a shared credential.
  return createGatewayExecSource(live.client, { agentDid: options.deps.did! });
}

async function startApprovalSources(options: LiveSourceOptions): Promise<Map<string, ApprovalSource>> {
  const factories: Record<string, () => Promise<ApprovalSource | undefined>> = {
    "system-agent": async () => {
      const live = await ownConnection(options.resources, createLiveGatewayApprovalsClient(options.api, {
        gatewayTokenOverride: options.gatewayToken,
        clientDisplayName: "Imajin Gateway approvals bridge (system-agent)",
      }));
      return createSystemAgentSource(live.client);
    },
    "skill-workshop": () => startWorkshopSource(options),
    "imajin-catalog": () => startCatalogSource(options),
    "gateway-exec": () => startExecSource(options),
  };
  const enabledSourceIds = resolveEnabledApprovalSourceIds(options.config.sources);
  logExecApprovalPreflight(enabledSourceIds, options.api.runtime?.config?.current?.(), console);
  const sources = new Map<string, ApprovalSource>();
  for (const sourceId of enabledSourceIds) {
    if (!options.resources.active) break;
    try {
      const source = await factories[sourceId]();
      if (source) sources.set(sourceId, source);
    } catch (err) {
      if (!options.resources.active) break;
      const consequence = sourceId === "gateway-exec" ? " — ask-gated exec will NOT reach /jin" : "";
      console.error(`[imajin-approvals-bridge] failed to start ${sourceId} source${consequence}: ${String(err)}`);
    }
  }
  return sources;
}

/**
 * Orchestrates the whole bridge for `index.ts`: resolves secrets, opens one
 * Gateway loopback connection per enabled source (#33's `approvals.sources`,
 * each behind its own try/catch so one source's Gateway hiccup never blocks
 * another), constructs the kernel HTTP client, runs the startup reconcile,
 * and returns a frame handler for the plugin's existing kernel WS plus a
 * `dispose()`. Returns `undefined` when the feature is not fully configured,
 * or when every enabled source failed to start (see
 * `isApprovalsBridgeConfigured`).
 */
export async function startGatewayApprovalsBridge(
  api: { runtime?: { config?: { current?: () => Record<string, unknown> } } },
  config: ApprovalsBridgePluginConfig | undefined,
  deps: StartGatewayApprovalsBridgeDeps,
): Promise<StartedGatewayApprovalsBridge | undefined> {
  if (deps.signal?.aborted) return undefined;
  const resources = new RegistrationLifecycle();
  const dispose = () => resources.dispose();
  deps.signal?.addEventListener("abort", dispose, { once: true });
  resources.add(() => deps.signal?.removeEventListener("abort", dispose));
  try {
    const started = await startOwnedGatewayApprovalsBridge(api, config, deps, resources);
    if (!started || !resources.active) {
      resources.dispose();
      return undefined;
    }
    return started;
  } catch (err) {
    resources.dispose();
    throw err;
  }
}

async function prepareBridgeCredentials(
  api: BridgeApi,
  config: ApprovalsBridgePluginConfig | undefined,
  deps: StartGatewayApprovalsBridgeDeps,
  resources: RegistrationLifecycle,
): Promise<{ identity: { agentSigner: ImajinSigner }; gatewayToken?: string } | undefined> {
  if (!isApprovalsBridgeConfigured(config, deps.did)) {
    if (config?.enabled) {
      console.warn(
        "[imajin-approvals-bridge] approvals.enabled is true but approvals.operatorDid or the agent DID is missing — bridge not started",
      );
    }
    return undefined;
  }

  const gatewayTokenResult = await resolveApprovalsSecret(api, config!.gatewayToken, "IMAJIN_APPROVALS_GATEWAY_TOKEN");
  if (!resources.active) return undefined;

  let identity: { agentSigner: ImajinSigner };
  try {
    if (!deps.signer || deps.signer.did !== deps.did) throw new Error("Signing identity unavailable");
    identity = { agentSigner: deps.signer };
  } catch {
    console.error("[imajin-approvals-bridge] agent signing identity unavailable");
    return undefined;
  }

  if (!resources.active) return undefined;
  return { identity, gatewayToken: gatewayTokenResult.value };
}

async function loadApprovalsState(deps: StartGatewayApprovalsBridgeDeps, operatorDid: string): Promise<ApprovalsStateStore> {
  const stateDir = resolveStateDir(deps.stateDir, deps.keypairPath);
  const store = new ApprovalsStateStore(
    stateDir ? path.join(stateDir, APPROVALS_STATE_FILENAME) : undefined,
    { nodeUrl: deps.nodeUrl, agentDid: deps.did!, operatorDid },
  );
  await store.load();
  return store;
}

async function loadApprovalsCursor(deps: StartGatewayApprovalsBridgeDeps): Promise<ApprovalsCursorStore> {
  const stateDir = resolveStateDir(deps.stateDir, deps.keypairPath);
  const cursorStore = new ApprovalsCursorStore(
    stateDir ? path.join(stateDir, APPROVALS_CURSOR_FILENAME) : undefined,
    { nodeUrl: deps.nodeUrl, agentDid: deps.did! },
  );
  await cursorStore.load();
  return cursorStore;
}

async function startOwnedGatewayApprovalsBridge(
  api: BridgeApi,
  config: ApprovalsBridgePluginConfig | undefined,
  deps: StartGatewayApprovalsBridgeDeps,
  resources: RegistrationLifecycle,
): Promise<StartedGatewayApprovalsBridge | undefined> {
  const credentials = await prepareBridgeCredentials(api, config, deps, resources);
  if (!credentials) return undefined;
  const { identity, gatewayToken } = credentials;
  const stateStore = await loadApprovalsState(deps, config!.operatorDid!);
  const cursorStore = await loadApprovalsCursor(deps);
  const kernel = createAgentNotifyClient({
    nodeUrl: deps.nodeUrl,
    signer: identity.agentSigner,
    actAs: deps.actAs,
    signal: resources.signal,
    operatorDid: config!.operatorDid!,
  });

  // Late-bound: the Gateway connection opens before the bridge exists.
  let bridgeRef: GatewayApprovalsBridge | undefined;
  const sources = await startApprovalSources({
    api, config: config!, deps, resources, stateStore,
    gatewayToken,
    onExecReconnected: () => {
      void bridgeRef?.reconcile().catch((err: unknown) => {
        console.error(`[imajin-approvals-bridge] gateway-exec reconnect reconcile failed: ${String(err)}`);
      });
    },
  });

  if (!resources.active) return undefined;
  if (deps.sessionResetSource) sources.set(deps.sessionResetSource.id, deps.sessionResetSource);
  if (deps.connectionSendSource) sources.set(deps.connectionSendSource.id, deps.connectionSendSource);
  if (sources.size === 0) {
    console.warn("[imajin-approvals-bridge] no approval sources could be started — bridge not started");
    return undefined;
  }

  const keyResolver = deps.identityClient
    ? createIdentityClientOperatorKeyResolver(deps.identityClient)
    : undefined;

  const bridge = new GatewayApprovalsBridge(
    {
      operatorDid: config!.operatorDid!,
      agentDid: deps.did!,
      getRequester: deps.getRequesterIdentity ? (agentId) => {
        if (!resources.active) return undefined;
        const requester = deps.getRequesterIdentity!(agentId);
        if (!requester) return undefined;
        return {
          ...requester,
          kernel: createAgentNotifyClient({
            nodeUrl: deps.nodeUrl, signer: requester.signer, actAs: requester.actAs,
            assertCurrent: requester.assertCurrent,
            operatorDid: config!.operatorDid!, signal: resources.signal,
          }),
        };
      } : undefined,
      ...identity,
      requireOperatorCountersignature: config!.requireOperatorCountersignature ?? false,
    },
    sources,
    kernel,
    undefined,
    keyResolver,
    createOperatorNotifier(api, deps.directSend),
    {
      loopTracker: deps.loopTracker,
      executionRegistry: deps.executionRegistry,
      publishApprovalBinding: deps.publishApprovalBinding,
      loopBlockSweepIntervalMs: resolveLoopBlockSweepIntervalMs(config!.loopBlockSweepIntervalMs),
      publicationLedger: processPublicationLedger(JSON.stringify([deps.nodeUrl, deps.did, config!.operatorDid])),
      stateStore,
      kernelSync: deps.kernelHttp ? {
        http: deps.kernelHttp, cursorStore, operatorDid: config!.operatorDid!,
      } : undefined,
    },
  );
  bridgeRef = bridge;
  resources.add(() => bridge.dispose());

  const operatorDid = config!.operatorDid!;
  const kernelHttp = deps.kernelHttp;
  if (!resources.active) return undefined;

  if (kernelHttp) {
    // #53 startup preflight: know whether the kernel will push decisions to this
    // agent BEFORE the first reconcile publishes any card, so those cards are
    // already surfaced as unappliable when the grant is missing.
    bridge.startEntitlementMonitoring({ http: kernelHttp, cursorStore, operatorDid });
    await bridge.runPreflight(kernelHttp, operatorDid);
  } else {
    console.warn(
      "[imajin-approvals-bridge] no kernel HTTP client wired — operator:approvals preflight and decided-event catch-up are disabled",
    );
  }

  if (!resources.active) return undefined;
  try {
    await bridge.reconcile();
  } catch (err) {
    console.error(`[imajin-approvals-bridge] startup reconcile failed: ${String(err)}`);
  }

  // Serialized: two reconnects in quick succession share one sync run.
  let syncInFlight: Promise<void> | undefined;
  const onKernelConnected = (): Promise<void> => {
    if (!resources.active) return Promise.resolve();
    syncInFlight ??= (async () => {
      // WS sends before auth-ok may be dropped. Bindings do not depend on
      // operator:approvals entitlement and must replay even without HTTP.
      await bridge.republishApprovalBindings();
      if (kernelHttp) await bridge.syncWithKernel({ http: kernelHttp, cursorStore, operatorDid });
    })()
      .catch((err: unknown) => {
        console.error(`[imajin-approvals-bridge] connect-time sync failed: ${String(err)}`);
      })
      .finally(() => {
        syncInFlight = undefined;
      });
    return syncInFlight;
  };

  return {
    onKernelFrame: (frame: unknown) => {
      if (!resources.active) return;
      if (!isKernelBusEventFrame(frame)) return;
      void bridge.handleKernelDecision(frame).catch((err: unknown) => {
        console.error(`[imajin-approvals-bridge] failed to handle kernel decision frame: ${String(err)}`);
      });
    },
    onKernelConnected,
    isDegraded: () => bridge.isDegraded(),
    dispose: () => resources.dispose(),
  };
}
