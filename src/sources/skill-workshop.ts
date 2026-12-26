/**
 * Skill Workshop `ApprovalSource` (#33) — the first new source added to the
 * generic gateway-approvals bridge, surfacing pending `skills.proposals.*`
 * proposals (created via `skill_workshop` / `/learn` / self-learning) on
 * /jin so they no longer pile up unseen in the OpenClaw Control UI's
 * Workshop tab.
 *
 * Every Gateway method name, scope, and param shape referenced here was
 * verified directly against the installed `openclaw@2026.9.3` package
 * (`node_modules/openclaw/dist/method-scopes-*.mjs` and
 * `node_modules/openclaw/dist/skills-*.mjs`), plus
 * `openclaw/docs/tools/skill-workshop.md` — not guessed:
 *
 *   - `skills.proposals.list` (scope `operator.read`) returns
 *     `{ proposals: [{id, kind: "create"|"update", status, title,
 *     description, skillName, skillKey, createdAt, updatedAt,
 *     scanState: "clean"|"failed"}], installedSkills }`. Some Gateway
 *     versions also include `revisionHash`; otherwise
 *     `skills.proposals.inspect` returns the real top-level `revisionHash`
 *     for `{proposalId, agentId?}` (scope `operator.read`).
 *   - `skills.proposals.apply` / `skills.proposals.reject` (scope
 *     `operator.admin`) take `{proposalId, expectedRevisionHash,
 *     correlationId?, reason?}`. The Gateway itself throws a
 *     `SkillProposalRevisionChangedError`-shaped request error (surfaced as
 *     a `GatewayClientRequestError` with `details: {expectedRevisionHash,
 *     currentRevisionHash}`) when `expectedRevisionHash` no longer matches
 *     the live proposal — i.e. the fail-closed revision check on APPLY is
 *     already enforced server-side; this source only needs to detect and
 *     translate that specific error, not reimplement the check.
 *   - `skills.proposals.events.list` (scope `operator.read`) IS a real
 *     method, but it is scoped to one already-known `proposalId`'s own
 *     event/revision history (`{proposalId, afterSequence, limit}`) — it is
 *     not a cross-proposal "a new proposal appeared" feed, and no such feed
 *     is exposed anywhere in the SDK at this version. `subscribe()` below is
 *     therefore an honest interval poll of `skills.proposals.list` (the same
 *     method `list()` uses), diffing against request fingerprints seen in
 *     this process — not an invented push stream.
 *
 * `detail.diffSummary` is populated from the proposal's `description`
 * (bounded separately below): `skills.proposals.list`'s lightweight
 * projection carries no diff-only field distinct from the human
 * `description` — a real content diff would require `skills.proposals.
 * inspect`'s full draft body. Inspect is used only to hydrate missing
 * revisions, cached by agent/id/updatedAt when that timestamp is available.
 * This is the same disclosed-heuristic posture as the system-agent source's
 * `keysTouched: []` (see `system-agent.ts`).
 */
import type { ApprovalDecision, ApprovalSource, ApprovalSourceCurrentState, ApprovalSourceRequest } from "./types.js";
import { ApprovalContentDriftError } from "./types.js";
import { createOperatorGatewayClient } from "../gateway-operator-client.js";

// --- Wire types (Gateway side, `skills.proposals.*`) ---

export type SkillWorkshopProposalKind = "create" | "update";
export type SkillWorkshopScanState = "clean" | "failed";

/** One `skills.proposals.list` entry (`manifestEntryFromRecord` projection). */
export interface SkillWorkshopProposalSummary {
  id: string;
  kind: SkillWorkshopProposalKind;
  status: string;
  title?: string;
  description: string;
  skillName: string;
  skillKey?: string;
  scanState: SkillWorkshopScanState;
  updatedAt?: string;
  revisionHash?: string;
}
type RevisionedProposal = SkillWorkshopProposalSummary & { revisionHash: string };

export interface SkillWorkshopListResult {
  proposals: SkillWorkshopProposalSummary[];
}

/** Abstracts the plugin's own Gateway connection for `skills.proposals.*` RPCs. */
export interface SkillWorkshopGatewayClient {
  /**
   * `skills.proposals.list` is scoped to ONE agent's workshop: the Gateway
   * resolves an omitted `agentId` to the sole/default agent and fails with
   * "Pass agentId to select a configured agent" when several agents are
   * configured with no single default (verified against `openclaw@2026.9.3`,
   * `skills-*.mjs` `resolveSkillsAgentWorkspace`). The source therefore lists
   * once per agent from `listAgentIds` and passes `agentId` through.
   */
  list(agentId?: string): Promise<SkillWorkshopListResult>;
  /** Optional for older adapters whose list already supplies valid revisions. */
  inspect?(proposalId: string, agentId?: string): Promise<{ revisionHash?: unknown }>;
  /** `agents.list` (scope `operator.read`) — every configured agent id. Optional: absent/empty means one unscoped list. */
  listAgentIds?(): Promise<string[]>;
  apply(
    proposalId: string,
    expectedRevisionHash: string,
    agentId?: string,
  ): Promise<{ applied?: boolean } | undefined>;
  reject(proposalId: string, expectedRevisionHash: string, agentId?: string): Promise<unknown>;
}

const MAX_DETAIL_BYTES = 16 * 1024;
const MAX_DESCRIPTION_LENGTH = 2000;

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

/**
 * Bounds a `detail` object to `MAX_DETAIL_BYTES` (#2152's ≤16 KB cap) by
 * shrinking only `diffSummary` — `skillName`/`description` are never
 * truncated further here (already bounded at construction), per the issue's
 * "truncate the diff summary, never the identifiers" instruction.
 */
function boundDetail(detail: Record<string, unknown>): Record<string, unknown> {
  if (Buffer.byteLength(JSON.stringify(detail), "utf8") <= MAX_DETAIL_BYTES) return detail;
  const diffSummary = typeof detail.diffSummary === "string" ? detail.diffSummary : "";
  const rest = { ...detail };
  delete rest.diffSummary;
  let candidate = diffSummary;
  while (candidate.length > 0) {
    const attempt = { ...rest, diffSummary: candidate };
    if (Buffer.byteLength(JSON.stringify(attempt), "utf8") <= MAX_DETAIL_BYTES) return attempt;
    candidate = candidate.slice(0, Math.floor(candidate.length / 2));
  }
  return { ...rest, diffSummary: "" };
}

function isValidRevision(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function toApprovalSourceRequest(proposal: RevisionedProposal): ApprovalSourceRequest {
  const description = truncate(proposal.description || proposal.title || proposal.id, MAX_DESCRIPTION_LENGTH);
  return {
    proposalId: proposal.id,
    kind: `skill-workshop:${proposal.kind}`,
    summary: description,
    sourceRevision: proposal.revisionHash,
    detail: boundDetail({
      skillName: proposal.skillName,
      kind: proposal.kind,
      scan: proposal.scanState,
      description,
      // See module doc: no richer diff is available from `list()`'s
      // lightweight projection, so the bounded description doubles as the
      // diff summary rather than inventing one from unavailable data.
      diffSummary: description,
    }),
  };
}

/** Narrow, disclosed shape-check for a Gateway RPC error carrying `SkillProposalRevisionChangedError`'s details (see module doc). */
function isRevisionChangedError(err: unknown): err is Error & { details?: { currentRevisionHash?: unknown } } {
  return (
    err instanceof Error &&
    err.name === "GatewayClientRequestError" &&
    typeof (err as { details?: unknown }).details === "object" &&
    (err as { details?: { currentRevisionHash?: unknown } }).details !== null &&
    "currentRevisionHash" in ((err as { details?: object }).details ?? {})
  );
}

/**
 * Narrow, disclosed shape-check for the exact failure #35 is about: a
 * Gateway RPC error indicating this source's own connection lacks a
 * required operator scope (`FORBIDDEN: missing scope: operator.read`, seen
 * on every poll before #35 — see this module's doc header and
 * `gateway-operator-client.ts`). Mirrors `isRevisionChangedError`'s
 * duck-typing convention (no SDK import) rather than importing the real
 * `isGatewayClientRequestError`/`gatewayCode` shape from the plugin SDK, to
 * keep this pure-adapter section free of SDK imports.
 */
function isMissingScopeError(err: unknown): err is Error {
  if (!(err instanceof Error) || err.name !== "GatewayClientRequestError") return false;
  const gatewayCode = (err as { gatewayCode?: unknown }).gatewayCode;
  return gatewayCode === "FORBIDDEN" || /missing scope/i.test(err.message);
}

/** How much longer `subscribe()`'s poll interval grows after a missing-scope error, so a persistently misconfigured connection stops hammering the Gateway with a request it already knows will fail (#35). */
const MISSING_SCOPE_BACKOFF_MULTIPLIER = 10;

async function currentPending(
  client: SkillWorkshopGatewayClient,
  agentId?: string,
): Promise<SkillWorkshopProposalSummary[]> {
  const result = await (agentId ? client.list(agentId) : client.list());
  return (result.proposals ?? []).filter((proposal) => proposal.status === "pending");
}

/**
 * Wraps a `SkillWorkshopGatewayClient` as a generic `ApprovalSource` (#33).
 * `onDriftPolicy` is `"restage"`: a proposal revised after the operator saw
 * it is never applied against its new content — it is evicted and
 * immediately re-listed so the operator sees a fresh card bound to the
 * current revision hash (see the module doc + `types.ts`).
 *
 * #35: a missing-scope error from `client.list()` (e.g. a connection opened
 * without `operator.read`) is logged exactly ONCE per source instance —
 * with an actionable pointer at `approvals.skillWorkshop.operatorScopes` —
 * instead of the pre-#35 behaviour of a fresh `console.error` on every
 * single poll. `subscribe()`'s poll additionally backs off
 * (`MISSING_SCOPE_BACKOFF_MULTIPLIER`× its normal interval) after such an
 * error, while still never crashing the bridge.
 */
export function createSkillWorkshopSource(
  client: SkillWorkshopGatewayClient,
  opts: { pollIntervalMs?: number; requireAgentContext?: boolean } = {},
): ApprovalSource {
  const pollIntervalMs = opts.pollIntervalMs ?? 15_000;
  const known = new Map<string, { fingerprint: string; retryAtMs?: number }>();
  const revisions = new Map<string, { updatedAt: string; revisionHash: string }>();
  const revisionWarned = new Set<string>();
  /** Which agent's workshop each listed proposal belongs to — apply/reject must target the same agent. */
  const agentByProposal = new Map<string, string>();
  const ambiguous = new Set<string>();
  let missingScopeWarned = false;
  let agentListWarned = false;

  function warnMissingScopeOnce(err: Error): void {
    if (missingScopeWarned) return;
    missingScopeWarned = true;
    console.warn(
      "[imajin-approvals-bridge] skill-workshop source needs operatorScopes " +
        '["operator.read", "operator.admin"] on its Gateway connection (list needs operator.read; ' +
        "apply/reject need operator.admin); set approvals.skillWorkshop.operatorScopes in plugin config " +
        `to grant them — see docs/approvals-bridge.md. (${err.message})`,
    );
  }

  function sourceRequest(proposal: RevisionedProposal): ApprovalSourceRequest {
    const agentId = agentByProposal.get(proposal.id);
    return {
      ...toApprovalSourceRequest(proposal),
      ...(agentId || opts.requireAgentContext ? { requester: { agentId } } : {}),
    };
  }

  /** A failed inspect excludes only this proposal, never other valid cards. */
  async function hydrate(
    proposal: SkillWorkshopProposalSummary,
    agentId?: string,
  ): Promise<RevisionedProposal | null> {
    const key = JSON.stringify([agentId ?? null, proposal.id]);
    if (isValidRevision(proposal.revisionHash)) {
      revisions.delete(key);
      return { ...proposal, revisionHash: proposal.revisionHash };
    }
    const updatedAt = typeof proposal.updatedAt === "string" && proposal.updatedAt.length > 0
      ? proposal.updatedAt
      : undefined;
    const cached = revisions.get(key);
    if (updatedAt && cached?.updatedAt === updatedAt) {
      return { ...proposal, revisionHash: cached.revisionHash };
    }
    revisions.delete(key);
    try {
      if (!client.inspect) throw new Error("skills.proposals.inspect is unavailable");
      const inspected = await (agentId ? client.inspect(proposal.id, agentId) : client.inspect(proposal.id));
      if (!isValidRevision(inspected?.revisionHash)) throw new Error("inspect returned no valid revisionHash");
      if (updatedAt) revisions.set(key, { updatedAt, revisionHash: inspected.revisionHash });
      return { ...proposal, revisionHash: inspected.revisionHash };
    } catch (err) {
      if (!revisionWarned.has(key)) {
        revisionWarned.add(key);
        console.warn(
          `[imajin-approvals-bridge] skill-workshop proposal ${proposal.id} ` +
            `(agent ${agentId ?? "default"}) has no verified revisionHash; withholding approval: ${String(err)}`,
        );
      }
      return null;
    }
  }

  /** Every list/current/poll uses the same fail-closed revision hydration. */
  async function pendingFor(agentId?: string, requireRevisionFor?: string): Promise<RevisionedProposal[]> {
    try {
      const list = await currentPending(client, agentId);
      const hydrated = await Promise.all(list.map((proposal) => hydrate(proposal, agentId)));
      if (list.some((proposal, index) => proposal.id === requireRevisionFor && hydrated[index] === null)) {
        throw new Error(`skill-workshop proposal ${requireRevisionFor} is pending but its revisionHash could not be verified`);
      }
      return hydrated.filter((proposal): proposal is RevisionedProposal => proposal !== null);
    } catch (err) {
      if (isMissingScopeError(err)) warnMissingScopeOnce(err);
      throw err;
    }
  }

  /** Configured agent ids, or `[]` to fall back to one unscoped list (older gateway / single agent). */
  async function resolveAgentIds(): Promise<string[]> {
    if (!client.listAgentIds) {
      if (opts.requireAgentContext) throw new Error("skill-workshop requires scoped agent enumeration");
      return [];
    }
    try {
      return [...new Set((await client.listAgentIds()).filter((id) => id.length > 0))];
    } catch (err) {
      if (opts.requireAgentContext) throw new Error("skill-workshop agent enumeration unavailable");
      if (isMissingScopeError(err)) {
        warnMissingScopeOnce(err);
        throw err;
      }
      if (!agentListWarned) {
        agentListWarned = true;
        console.warn(
          `[imajin-approvals-bridge] skill-workshop could not enumerate agents (agents.list): ${String(err)} — ` +
            "falling back to the Gateway's default agent only",
        );
      }
      return [];
    }
  }

  /**
   * Pending proposals across EVERY configured agent. One agent failing is
   * logged loudly and does not hide the others; only when every agent fails
   * does this throw (so the bridge logs the list failure).
   */
  async function pending(requireRevisionFor?: string): Promise<RevisionedProposal[]> {
    const agentIds = await resolveAgentIds();
    if (agentIds.length === 0) {
      if (opts.requireAgentContext) throw new Error("skill-workshop requires scoped agent enumeration");
      return pendingFor(undefined, requireRevisionFor);
    }
    const settled = await Promise.allSettled(agentIds.map((agentId) => pendingFor(agentId, requireRevisionFor)));
    const seen = new Set<string>();
    const merged: RevisionedProposal[] = [];
    let firstError: unknown;
    let failures = 0;
    settled.forEach((outcome, index) => {
      if (outcome.status === "rejected") {
        failures += 1;
        firstError ??= outcome.reason;
        if (!isMissingScopeError(outcome.reason)) {
          console.error(
            `[imajin-approvals-bridge] skill-workshop list failed for agent ${agentIds[index]}: ${String(outcome.reason)}`,
          );
        }
        return;
      }
      for (const proposal of outcome.value) {
        const previousAgent = agentByProposal.get(proposal.id);
        if (seen.has(proposal.id) || (previousAgent && previousAgent !== agentIds[index])) {
          ambiguous.add(proposal.id);
          agentByProposal.delete(proposal.id);
          continue;
        }
        if (ambiguous.has(proposal.id)) continue;
        seen.add(proposal.id);
        agentByProposal.set(proposal.id, agentIds[index]);
        merged.push(proposal);
      }
    });
    if (failures === agentIds.length || (requireRevisionFor && failures > 0)) throw firstError;
    return merged.filter((proposal) => !ambiguous.has(proposal.id));
  }

  return {
    id: "skill-workshop",
    withdrawalDecision: "reject",
    onDriftPolicy: "restage",
    decisionLabels: { approve: "Apply", reject: "Reject" },

    onPublishFailed(proposalId: string, failure?: { retryAtMs: number }): void {
      const previous = known.get(proposalId);
      if (previous && failure) {
        known.set(proposalId, { fingerprint: previous.fingerprint, retryAtMs: failure.retryAtMs });
      } else {
        // Transient failures retry on the next poll.
        known.delete(proposalId);
      }
    },

    async list(): Promise<ApprovalSourceRequest[]> {
      const list = await pending();
      const requests = list.map(sourceRequest);
      for (const request of requests) {
        const fingerprint = JSON.stringify(request);
        const previous = known.get(request.proposalId);
        if (previous?.fingerprint !== fingerprint) known.set(request.proposalId, { fingerprint });
      }
      return requests;
    },

    subscribe(onRequested) {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let backoff = false;

      const scheduleNext = (): void => {
        if (stopped) return;
        const delay = backoff ? pollIntervalMs * MISSING_SCOPE_BACKOFF_MULTIPLIER : pollIntervalMs;
        timer = setTimeout(runPoll, delay);
        timer.unref?.();
      };

      const runPoll = (): void => {
        void pending()
          .then((list) => {
            backoff = false;
            for (const proposal of list) {
              const request = sourceRequest(proposal);
              const fingerprint = JSON.stringify(request);
              const previous = known.get(proposal.id);
              if (previous?.fingerprint === fingerprint &&
                  (previous.retryAtMs === undefined || Date.now() <= previous.retryAtMs)) continue;
              known.set(proposal.id, { fingerprint });
              onRequested(request);
            }
          })
          .catch((err: unknown) => {
            if (isMissingScopeError(err)) {
              // Already logged once by `pending()` above — back off instead of
              // repeating the same doomed request every interval.
              backoff = true;
            } else {
              console.error(`[imajin-approvals-bridge] skill-workshop poll failed: ${String(err)}`);
            }
          })
          .finally(() => scheduleNext());
      };

      scheduleNext();
      return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
      };
    },

    async getCurrent(proposalId: string): Promise<ApprovalSourceCurrentState | null> {
      if (ambiguous.has(proposalId)) throw new Error("skill-workshop proposal ownership is ambiguous");
      // Ask only the owning agent when known: a failure listing some OTHER
      // agent must never make this proposal look resolved.
      const owner = agentByProposal.get(proposalId);
      const list = owner ? await pendingFor(owner, proposalId) : await pending(proposalId);
      const match = list.find((proposal) => proposal.id === proposalId);
      if (!match) return { pending: false, sourceRevision: null };
      // #2084: return the CURRENT `detail` too (built the same way `list()`
      // does) so the bridge can recompute its full `contentHash` digest and
      // catch a proposal whose detail changed after the operator decided,
      // even in the (Skill Workshop-unlikely, but not bridge-assumed) case
      // where `revisionHash` itself did not.
      const { detail, requester } = sourceRequest(match);
      return { pending: true, sourceRevision: match.revisionHash, detail, requester };
    },

    async resolve(
      proposalId: string,
      decision: ApprovalDecision,
      expectedSourceRevision: string,
    ): Promise<{ applied: boolean }> {
      if (!isValidRevision(expectedSourceRevision)) {
        throw new Error(`skill-workshop proposal ${proposalId} requires a non-empty expectedSourceRevision`);
      }
      const agentId = agentByProposal.get(proposalId);
      if (ambiguous.has(proposalId) || (opts.requireAgentContext && !agentId)) {
        throw new Error("skill-workshop proposal ownership unavailable");
      }
      try {
        if (decision === "approve") {
          const result = await (agentId
            ? client.apply(proposalId, expectedSourceRevision, agentId)
            : client.apply(proposalId, expectedSourceRevision));
          return { applied: result?.applied !== false };
        }
        await (agentId
          ? client.reject(proposalId, expectedSourceRevision, agentId)
          : client.reject(proposalId, expectedSourceRevision));
        return { applied: true };
      } catch (err) {
        if (isRevisionChangedError(err)) {
          throw new ApprovalContentDriftError(
            proposalId,
            `skill-workshop proposal ${proposalId} revision changed before decision ` +
              `(expected ${expectedSourceRevision}, current ${String(err.details?.currentRevisionHash)})`,
          );
        }
        throw err;
      }
    },
  };
}

// --- Live wiring (SDK/network — isolated from the pure adapter above) ---

/**
 * Builds the live `SkillWorkshopGatewayClient`. #35: the connection this
 * wraps may be either the SDK default (`createOperatorApprovalsGatewayClient`,
 * scopes `["operator.approvals"]` only — insufficient for
 * `skills.proposals.*` on a strict/token-mode gateway) or the #35
 * `operatorScopes`-configured one (`createOperatorGatewayClient`,
 * `../gateway-operator-client.js`), depending on `createLiveSkillWorkshopConnection`'s
 * `opts.operatorScopes` below. Either way, a missing-scope RPC error is
 * still only ever logged (once, see `createSkillWorkshopSource`'s
 * `warnMissingScopeOnce`) and backed off, never thrown past this bridge.
 */
export function createLiveSkillWorkshopGatewayClient(gatewayClient: {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}): SkillWorkshopGatewayClient {
  return {
    async list(agentId?: string) {
      const result = await gatewayClient.request<SkillWorkshopListResult>(
        "skills.proposals.list",
        agentId ? { agentId } : {},
      );
      return { proposals: result?.proposals ?? [] };
    },
    async listAgentIds() {
      const result = await gatewayClient.request<{ agents?: Array<{ id?: unknown }> }>("agents.list", {});
      return (result?.agents ?? []).flatMap((agent) => (typeof agent.id === "string" ? [agent.id] : []));
    },
    async inspect(proposalId: string, agentId?: string) {
      return gatewayClient.request<{ revisionHash?: unknown }>("skills.proposals.inspect", {
        proposalId,
        ...(agentId ? { agentId } : {}),
      });
    },
    async apply(proposalId: string, expectedRevisionHash: string, agentId?: string) {
      return gatewayClient.request<{ applied?: boolean }>("skills.proposals.apply", {
        proposalId,
        expectedRevisionHash,
        ...(agentId ? { agentId } : {}),
      });
    },
    async reject(proposalId: string, expectedRevisionHash: string, agentId?: string) {
      return gatewayClient.request("skills.proposals.reject", {
        proposalId,
        expectedRevisionHash,
        ...(agentId ? { agentId } : {}),
      });
    },
  };
}

/**
 * Opens this source's OWN Gateway connection (independent of the
 * system-agent source's connection, so one source's Gateway hiccup never
 * takes the other down). By default this reuses the same
 * `createOperatorApprovalsGatewayClient` bootstrap `system-agent.ts` uses —
 * see `createLiveSkillWorkshopGatewayClient`'s doc for the disclosed
 * connection-scope limitation this implies (#35).
 *
 * When `opts.operatorScopes` is a non-empty array, this instead opens the
 * connection via `createOperatorGatewayClient`
 * (`../gateway-operator-client.js`, #35) with exactly those scopes — the
 * interim fix for the limitation above. Callers are responsible for
 * validating `opts.operatorScopes` (see `assertKnownOperatorGatewayScopes`)
 * before calling this function.
 */
export async function createLiveSkillWorkshopConnection(
  api: { runtime?: { config?: { current?: () => Record<string, unknown> } } },
  opts: {
    gatewayTokenOverride?: string;
    clientDisplayName: string;
    pollIntervalMs?: number;
    operatorScopes?: string[];
  },
): Promise<{ client: SkillWorkshopGatewayClient; start: () => Promise<void>; stop: () => void }> {
  const { createOperatorApprovalsGatewayClient, startGatewayClientWhenEventLoopReady } = await import(
    "openclaw/plugin-sdk/gateway-runtime"
  );

  const baseConfig = (api.runtime?.config?.current?.() ?? {}) as Record<string, unknown> & {
    gateway?: Record<string, unknown> & { auth?: Record<string, unknown> };
  };
  const bootstrapConfig = opts.gatewayTokenOverride
    ? {
        ...baseConfig,
        gateway: {
          ...baseConfig.gateway,
          auth: { ...baseConfig.gateway?.auth, token: opts.gatewayTokenOverride },
        },
      }
    : baseConfig;

  const onConnectError = (err: unknown): void => {
    console.error(`[imajin-approvals-bridge] skill-workshop gateway connect error: ${String(err)}`);
  };
  const onClose = (code?: number, reason?: string): void => {
    console.warn(`[imajin-approvals-bridge] skill-workshop gateway connection closed (${code}): ${reason ?? ""}`);
  };

  const gatewayClient =
    opts.operatorScopes && opts.operatorScopes.length > 0
      ? await createOperatorGatewayClient({
          config: bootstrapConfig,
          scopes: opts.operatorScopes,
          clientDisplayName: opts.clientDisplayName,
          onConnectError,
          onClose,
        })
      : await createOperatorApprovalsGatewayClient({
          config: bootstrapConfig,
          clientDisplayName: opts.clientDisplayName,
          onConnectError,
          onClose,
        });

  return {
    client: createLiveSkillWorkshopGatewayClient(gatewayClient),
    start: async () => {
      const readiness = await startGatewayClientWhenEventLoopReady(gatewayClient, { clientOptions: {} });
      if (!readiness.ready) {
        throw new Error("gateway approvals bridge: skill-workshop gateway client failed to start");
      }
    },
    stop: () => gatewayClient.stop(),
  };
}
