import type { ImajinSigner } from "./client.js";
import type { KernelNotifyClient } from "./gateway-approvals-bridge.js";
import type { SignedMessage } from "./approval-bridge.js";
import type { ApprovalLoopBinding } from "./approval-execution.js";

/** Host-owned source context, never a card field, tool argument or kernel echo. */
export interface ApprovalRequesterContext {
  agentId?: string | null;
  sessionKey?: string | null;
}

export interface ApprovalRequesterIdentity {
  signer: ImajinSigner;
  actAs?: string;
  assertCurrent?: () => void;
  publishApprovalBinding?: (binding: SignedMessage<ApprovalLoopBinding>) => Promise<void>;
}

export interface ApprovalRequester extends ApprovalRequesterIdentity {
  kernel: KernelNotifyClient;
}

/** A supplied malformed or conflicting selector is an error, not an absent selector. */
export function approvalRequesterAgentId(context: ApprovalRequesterContext): string | undefined {
  const validId = (value: unknown): value is string =>
    typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
  const { agentId, sessionKey } = context;
  if (agentId != null && !validId(agentId)) return undefined;
  let sessionAgent: string | undefined;
  if (sessionKey != null) {
    if (typeof sessionKey !== "string") return undefined;
    const match = /^agent:([a-z0-9][a-z0-9_-]{0,63}):.+$/.exec(sessionKey);
    if (!match) return undefined;
    sessionAgent = match[1];
  }
  if (agentId && sessionAgent && agentId !== sessionAgent) return undefined;
  return agentId ?? sessionAgent;
}
