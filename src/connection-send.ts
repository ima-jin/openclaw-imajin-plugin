import { createHash, randomUUID } from "node:crypto";
import { canonicalize } from "./approval-bridge.js";
import { ConnectionSendError, directConnectionInput, type DirectConnectionInput } from "./client.js";
import type { ApprovalSource, ApprovalSourceRequest } from "./sources/types.js";

export interface ConnectionRequestLimits {
  perHour?: number;
  perDay?: number;
}

export function validConnectionRequestLimits(value: unknown): value is ConnectionRequestLimits {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, limit]) =>
    (key === "perHour" || key === "perDay")
    && typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0);
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const CONNECTION_APPROVAL_TTL_MS = 5 * 60_000;
const refused = () => new ConnectionSendError("Connection request requires a fresh approval on /jin → Operator approvals; denied, expired or unavailable");
const limited = () => new ConnectionSendError("Connection request refused by local rate limit");

/** Shared by all sessions of an agent DID; never reset by a new tool instance. */
export class ConnectionSendLimiter {
  private readonly attempts = new Map<string, number[]>();

  check(agentDid: string, limits: ConnectionRequestLimits = {}, now = Date.now()): void {
    if (!validConnectionRequestLimits(limits)) throw limited();
    const recent = (this.attempts.get(agentDid) ?? []).filter((at) => at > now - DAY);
    this.attempts.set(agentDid, recent);
    if (recent.length >= (limits.perDay ?? 20)
      || recent.filter((at) => at > now - HOUR).length >= (limits.perHour ?? 5)) throw limited();
  }

  consume(agentDid: string, limits: ConnectionRequestLimits = {}, now = Date.now()): void {
    this.check(agentDid, limits, now);
    this.attempts.get(agentDid)!.push(now);
  }
}

interface SendRequest {
  agentId?: string;
  agentDid: string;
  input: DirectConnectionInput;
  sessionKey?: string;
  limits?: ConnectionRequestLimits;
  assertCurrent: () => void;
  send: (input: DirectConnectionInput) => Promise<Record<string, unknown>>;
}

/** The existing signed OpenClaw approval bridge is the only decision ingress. */
export function createConnectionSendApprovals(now = Date.now) {
  const limiter = new ConnectionSendLimiter();
  const pending = new Map<string, {
    card: ApprovalSourceRequest;
    request: SendRequest;
    finish: (error?: Error, result?: Record<string, unknown>) => void;
    stopTimer: () => void;
  }>();
  let observer: ((card: ApprovalSourceRequest) => void) | undefined;
  let disposed = false;

  function cancelAll() {
    for (const entry of pending.values()) entry.finish(refused());
  }

  const source: ApprovalSource = {
    id: "connection-send",
    withdrawalDecision: "reject",
    failClosedOnPublishError: true,
    async list() { return [...pending.values()].map((entry) => structuredClone(entry.card)); },
    subscribe(onRequested) {
      observer = onRequested;
      return () => { observer = undefined; cancelAll(); };
    },
    async getCurrent(id) {
      const entry = pending.get(id);
      if (!entry) return null;
      try {
        entry.request.assertCurrent();
        if (disposed || entry.card.expiresAtMs! <= now()) throw refused();
        return { pending: true, sourceRevision: entry.card.sourceRevision, detail: structuredClone(entry.card.detail),
          requester: structuredClone(entry.card.requester) };
      } catch {
        entry.finish(refused());
        return { pending: false, sourceRevision: null };
      }
    },
    async resolve(id, decision, revision) {
      const entry = pending.get(id);
      if (!entry) return { applied: false };
      // Consume synchronously, before any await: duplicate decisions cannot send twice.
      pending.delete(id);
      entry.stopTimer();
      try {
        if (disposed || decision !== "approve" || revision !== entry.card.sourceRevision
          || entry.card.expiresAtMs! <= now()) throw refused();
        entry.request.assertCurrent();
        limiter.consume(entry.request.agentDid, entry.request.limits, now());
        entry.finish(undefined, await entry.request.send(entry.request.input));
      } catch (error) {
        entry.finish(error instanceof ConnectionSendError ? error : new ConnectionSendError("Connection request unavailable"));
      }
      return { applied: true };
    },
  };

  return {
    source,
    async request(request: SendRequest): Promise<Record<string, unknown>> {
      request = {
        ...request, input: directConnectionInput(request.input.recipient, request.input.note),
        limits: request.limits ? { ...request.limits } : undefined,
      };
      request.assertCurrent();
      // Check before publishing any approval or making any kernel call.
      limiter.check(request.agentDid, request.limits, now());
      if (disposed || !observer || pending.size >= 128) throw refused();
      const expiresAtMs = now() + CONNECTION_APPROVAL_TTL_MS;
      const detail = {
        agentDid: request.agentDid, recipient: request.input.recipient,
        note: request.input.note ?? null, method: "POST", path: "/connections/api/invites",
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
      const card: ApprovalSourceRequest = {
        proposalId: `connection-send:${randomUUID()}`, kind: "connection-send:once",
        summary: `Send a direct connection request to ${request.input.recipient} as ${request.agentDid}?`,
        sourceRevision: createHash("sha256").update(canonicalize(detail)).digest("hex"),
        detail, expiresAtMs, owner: { sessionKey: request.sessionKey },
        requester: { agentId: request.agentId, sessionKey: request.sessionKey },
      };
      return new Promise((resolve, reject) => {
        const finish = (error?: Error, result?: Record<string, unknown>) => {
          clearTimeout(timer);
          pending.delete(card.proposalId);
          if (error) reject(error);
          else resolve(result!);
        };
        const timer = setTimeout(() => finish(refused()), expiresAtMs - now());
        timer.unref?.();
        pending.set(card.proposalId, { card, request, finish, stopTimer: () => clearTimeout(timer) });
        try { observer!(structuredClone(card)); }
        catch { finish(refused()); }
      });
    },
    dispose() { disposed = true; observer = undefined; cancelAll(); },
  };
}
