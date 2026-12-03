/**
 * One signed session.reset wish -> one operator card -> one admin RPC (#115).
 * Pending grants are memory-only: restart/replacement never restores authority.
 * The generic bridge verifies the operator signature and both content hashes.
 */
import { createHash, randomUUID } from "node:crypto";
import { canonicalize } from "./approval-bridge.js";
import { createOperatorGatewayClient } from "./gateway-operator-client.js";
import { SessionGatewayFailure, type SessionGateway } from "./session-command-gateway.js";
import type { ApprovalSource, ApprovalSourceRequest } from "./sources/types.js";

export interface SessionResetRequest {
  commandId: string;
  agentDid: string;
  principal: string;
  loopId: string;
  sessionKey: string;
  expiresAtMs: number;
}

interface ResetPin extends SessionResetRequest {
  expectedSessionId: string;
}

const refusal = (why: string) => new SessionGatewayFailure("missing_scope",
  `sessions.reset requires operator.admin through a per-request approval on /jin → Operator approvals; ${why}`);

export interface SessionResetApprovals {
  source: ApprovalSource;
  request(input: SessionResetRequest): Promise<void>;
  dispose(): void;
}

export function createSessionResetApprovals(opts: {
  agentDid: string;
  operatorDid: string;
  gateway: Pick<SessionGateway, "list">;
  isServiceOf: (principal: string) => Promise<boolean>;
  execute: (pin: ResetPin) => Promise<void>;
  now?: () => number;
}): SessionResetApprovals {
  const now = opts.now ?? Date.now;
  const pending = new Map<string, {
    pin: ResetPin; card: ApprovalSourceRequest;
    finish: (error?: Error) => void;
    consume: () => boolean;
  }>();
  const activeCommands = new Set<string>();
  let observer: ((card: ApprovalSourceRequest) => void) | undefined;
  let disposed = false;

  async function current(pin: ResetPin): Promise<boolean> {
    try {
      if (disposed || pin.expiresAtMs <= now() || !await opts.isServiceOf(pin.principal)) return false;
      const rows = await opts.gateway.list();
      return !disposed && pin.expiresAtMs > now() && rows.some((row) =>
        row.key === pin.sessionKey && row.sessionId === pin.expectedSessionId && !row.archived);
    } catch {
      return false; // An unverifiable binding cannot authorize a reset.
    }
  }

  const source: ApprovalSource = {
    id: "session-reset",
    withdrawalDecision: "reject",
    failClosedOnPublishError: true,
    async list() { return [...pending.values()].map((entry) => entry.card); },
    subscribe(onRequested) {
      observer = onRequested;
      return () => { observer = undefined; };
    },
    async getCurrent(id) {
      const entry = pending.get(id);
      if (!entry) return null;
      if (!await current(entry.pin)) {
        entry.finish(refusal("approval expired, authority changed, or target session changed"));
        return { pending: false, sourceRevision: null };
      }
      return { pending: true, sourceRevision: entry.card.sourceRevision, detail: entry.card.detail };
    },
    async resolve(id, decision, revision) {
      const entry = pending.get(id);
      if (!entry) return { applied: false };
      if (decision !== "approve" || revision !== entry.card.sourceRevision) {
        entry.finish(refusal("operator approval was denied, withdrawn, or did not match this request"));
        return { applied: true };
      }
      try {
        if (!await current(entry.pin)) throw refusal("approval expired, authority changed, or target session changed");
        // Consume synchronously before any privileged work; no second decision
        // can reuse this grant, including a reconnect/catch-up race.
        if (!entry.consume()) return { applied: false };
        await opts.execute(entry.pin);
        entry.finish();
        return { applied: true };
      } catch (error) {
        const failure = error instanceof SessionGatewayFailure ? error : new Error("approved reset execution failed");
        entry.finish(failure);
        throw failure;
      }
    },
  };

  return {
    source,
    async request(input) {
      if (disposed || !observer) throw refusal("approval bridge unavailable");
      if (input.agentDid !== opts.agentDid || input.principal !== opts.operatorDid) {
        throw refusal("acting principal is not this bridge's operator");
      }
      if (!Number.isFinite(input.expiresAtMs) || input.expiresAtMs <= now()) throw refusal("request expired");
      if (activeCommands.has(input.commandId) || activeCommands.size >= 128) throw refusal("request already pending or approval queue full");
      activeCommands.add(input.commandId);
      try {
        const row = (await opts.gateway.list()).find((session) => session.key === input.sessionKey && !session.archived);
        if (!row?.sessionId) throw new SessionGatewayFailure("session_not_found", "session is not active on this Gateway");
        if (disposed || !observer || input.expiresAtMs <= now()) throw refusal("approval bridge unavailable or request expired");
        const pin: ResetPin = { ...input, expectedSessionId: row.sessionId };
        const detail = {
          commandId: pin.commandId, agentDid: pin.agentDid, principal: pin.principal,
          loopId: pin.loopId, method: "sessions.reset", requiredScope: "operator.admin",
          expectedSessionId: pin.expectedSessionId, targetHash: createHash("sha256").update(pin.sessionKey).digest("hex"),
          expiresAt: new Date(pin.expiresAtMs).toISOString(),
        };
        const card: ApprovalSourceRequest = {
          proposalId: `session-reset:${randomUUID()}`, kind: "session-reset:once",
          summary: `Reset session ${pin.loopId} once? Requires operator.admin for this request only.`,
          sourceRevision: createHash("sha256").update(canonicalize(detail)).digest("hex"),
          detail, owner: { sessionKey: pin.sessionKey }, expiresAtMs: pin.expiresAtMs,
        };
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => finish(refusal("operator approval expired without a grant")), pin.expiresAtMs - now());
          timer.unref?.();
          const finish = (error?: Error): void => {
            clearTimeout(timer);
            pending.delete(card.proposalId);
            if (error) reject(error);
            else resolve();
          };
          pending.set(card.proposalId, { pin, card, finish, consume: () => {
            clearTimeout(timer);
            return pending.delete(card.proposalId);
          } });
          observer!(card);
        });
      } finally {
        activeCommands.delete(input.commandId);
      }
    },
    dispose() {
      disposed = true;
      observer = undefined;
      for (const entry of pending.values()) entry.finish(refusal("approval bridge stopped"));
    },
  };
}

/**
 * Not a shared client or a configurable scope. Called only by the verified
 * source.resolve approve leg. SDK startup/auth is identical to the ordinary
 * loopback client; the sole RPC uses the reviewed native session pin.
 * Params verified in openclaw@2026.10.5 SessionsResetParamsSchema.
 */
export async function executeApprovedSessionReset(
  pin: ResetPin,
  opts: { getConfig: () => Record<string, unknown>; signal: AbortSignal },
): Promise<void> {
  const { startGatewayClientWhenEventLoopReady } = await import("openclaw/plugin-sdk/gateway-runtime");
  const assertLive = () => {
    if (opts.signal.aborted || Date.now() >= pin.expiresAtMs) throw refusal("grant expired or plugin stopped");
  };
  assertLive();
  const client = await createOperatorGatewayClient({
    config: opts.getConfig(), scopes: ["operator.admin"],
    clientDisplayName: "Imajin approved session reset (once)",
  }).catch(() => {
    throw new Error("reset Gateway connection unavailable");
  });
  const stop = () => client.stop();
  opts.signal.addEventListener("abort", stop, { once: true });
  try {
    assertLive();
    const ready = await startGatewayClientWhenEventLoopReady(client, { clientOptions: {} });
    if (!ready.ready) throw refusal("Gateway did not grant the request connection");
    assertLive();
    const result = await client.request<{ ok?: boolean }>("sessions.reset", {
      key: pin.sessionKey, expectedSessionId: pin.expectedSessionId, reason: "reset",
    });
    if (result?.ok !== true) throw new Error("Gateway did not confirm reset");
  } catch (error) {
    if (error instanceof SessionGatewayFailure) throw error;
    if (error instanceof Error && /missing scope:?\s*operator\.admin/i.test(error.message)) {
      throw refusal("Gateway refused operator.admin for this request");
    }
    throw new Error("approved reset Gateway execution failed");
  } finally {
    opts.signal.removeEventListener("abort", stop);
    stop();
  }
}
