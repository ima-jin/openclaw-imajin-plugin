import type { AgentIdentity } from "./agent-identities.js";
import { validateDid } from "./client.js";
import type { AgentInferenceAuth } from "./inference-auth.js";
import { createLoopTransport, deriveLoopId } from "./loop-publisher.js";
import type { GatewayOperator } from "./webchat-operator.js";
import { speakerReference } from "./inference-turn.js";

export const CHANNEL_SPEAKER_PATH = "/auth/api/channel-link/speaker";
const CHANNELS = new Set(["telegram", "whatsapp", "signal"]);
const DENIAL_REASONS = new Set([
  "not_member", "removed", "presence_refused", "agent_refused",
]);

export interface ChannelAccount {
  readonly channel: string;
  readonly channelUid: string;
}

function sessionAgentId(sessionKey: unknown): string | undefined {
  return typeof sessionKey === "string" ? /^agent:([a-z0-9][a-z0-9_-]{0,63}):/.exec(sessionKey)?.[1] : undefined;
}

export type SpeakerResolution = Readonly<{ account: Readonly<ChannelAccount> } & (
  | { status: "resolved"; did: string; admitted: boolean; reason: string | null; receiptId?: string }
  | { status: "unresolved"; did: null; admitted: false; reason:
    "unknown_sender" | "invalid_sender" | "unsupported_channel" | "unavailable"
    | "forbidden" | "invalid_response" }
)>;

function bounded(value: unknown, limit = 512): value is string {
  return typeof value === "string" && value.trim().length > 0
    && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value);
}

/** One request per invocation, including unknown/revoked links. No speaker cache. */
export function createChannelSpeakerResolver(
  nodeUrl: string,
  auth: Pick<AgentInferenceAuth, "identity" | "credential">,
  fetcher: typeof fetch = (...args) => fetch(...args),
) {
  let end = nodeUrl.length;
  while (end > 0 && nodeUrl[end - 1] === "/") end--;
  const endpoint = `${nodeUrl.slice(0, end)}${CHANNEL_SPEAKER_PATH}`;
  return async (agentId: string, input: ChannelAccount, signal?: AbortSignal): Promise<SpeakerResolution> => {
    const account = Object.freeze({ channel: input.channel, channelUid: input.channelUid });
    const unresolved = (reason: Extract<SpeakerResolution, { status: "unresolved" }>["reason"]): SpeakerResolution =>
      Object.freeze({ account, status: "unresolved", did: null, admitted: false, reason });
    if (!CHANNELS.has(account.channel)) return unresolved("unsupported_channel");
    if (!bounded(account.channelUid)) return unresolved("invalid_sender");
    try {
      const identity = auth.identity(agentId);
      const { actAs } = identity.config;
      if (!actAs || actAs === identity.config.did) return unresolved("forbidden");
      const { token } = await auth.credential(agentId);
      signal?.throwIfAborted();
      if (auth.identity(agentId) !== identity) return unresolved("unavailable");
      const response = await fetcher(endpoint, {
        method: "POST", redirect: "error",
        headers: {
          "Content-Type": "application/json", "Cache-Control": "no-store",
          Authorization: `Bearer ${token}`, "x-acting-as": actAs,
        },
        body: JSON.stringify(account),
        signal: AbortSignal.any([AbortSignal.timeout(5_000), ...signal ? [signal] : []]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return unresolved(response.status === 401 || response.status === 403 ? "forbidden" : "unavailable");
      }
      const body: unknown = await response.json();
      if (auth.identity(agentId) !== identity || signal?.aborted) return unresolved("unavailable");
      return parseResolution(body, account) ?? unresolved("invalid_response");
    } catch {
      // Never retain transport/credential exceptions or untrusted response text.
      return unresolved("unavailable");
    }
  };
}

interface IngressTurn {
  identity: AgentIdentity;
  principal: string;
  agentId: string;
  channel: string;
  sessionKey?: string;
  runId?: string;
  messageId?: string;
  sender?: string;
}

async function publishIngressSpeaker(deps: ChannelIngressDeps, turn: IngressTurn): Promise<void> {
  const warn = deps.warn ?? console.warn;
  const { identity, principal, agentId, channel, sessionKey, runId, messageId, sender } = turn;
  const account = { channel, channelUid: bounded(sender) ? sender : "" };
  try {
    const operator = channel === "webchat" ? deps.getGatewayOperator?.() : undefined;
    if (channel === "webchat" && !operator) return;
    operator?.assertCurrent();
    const speaker = operator ? {
      account: { channel: "webchat" }, status: "admitted",
      did: principal, admitted: true, reason: null,
      basis: "gateway_operator", ...operator.deviceId ? { deviceId: operator.deviceId } : {},
    } : await deps.resolveSpeaker(agentId, account, deps.signal);
    if (deps.signal.aborted || deps.getIdentity(agentId) !== identity) return;
    const transport = createLoopTransport({
      nodeUrl: deps.nodeUrl, did: identity.config.did, signer: identity.signer,
      signal: deps.signal, fetchImpl: deps.fetchImpl,
    });
    // A progress observation, not model completion. A dispatch messageId is not a runId.
    const request = await transport.sign("loop.progress", {
      loopId: deriveLoopId(identity.config.did, "openclaw.session", sessionKey ?? runId ?? messageId!),
      kind: "openclaw.session", principal,
      parentLoopId: null, refs: bounded(runId) ? { runId } : {}, state: "running",
      ...bounded(messageId) ? { messageId } : {},
      summary: "channel turn received", at: new Date((deps.now ?? Date.now)()).toISOString(),
      agentId, speaker,
    });
    if (deps.signal.aborted || deps.getIdentity(agentId) !== identity) return;
    operator?.assertCurrent();
    const response = await transport.post(request);
    await response.body?.cancel();
    if (!response.ok) warn("[imajin-speaker] signed ingress record rejected");
  } catch {
    warn("[imajin-speaker] signed ingress record unavailable");
  }
}

function parseResolution(body: unknown, account: Readonly<ChannelAccount>): SpeakerResolution | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const { did, admitted, reason, receiptId } = body as Record<string, unknown>;
  if (did === null && admitted === false && reason === "unknown_sender") {
    return Object.freeze({ account, status: "unresolved", did, admitted, reason });
  }
  if (!bounded(did) || !validateDid(did) || typeof admitted !== "boolean") return undefined;
  if (admitted ? reason !== null : typeof reason !== "string" || !DENIAL_REASONS.has(reason)) return undefined;
  return Object.freeze({
    account, status: "resolved", did, admitted, reason: reason as string | null,
    ...(admitted && speakerReference(receiptId, "att") ? { receiptId } : {}),
  });
}

/** Minimal ingress facts verified against openclaw@2026.10.9 inbound_claim. */
export interface ChannelIngressEvent {
  channel?: string;
  senderId?: string;
  sessionKey?: string;
  runId?: string;
  messageId?: string;
}
export interface ChannelIngressContext {
  agentId?: string;
  channelId?: string;
  senderId?: string;
  sessionKey?: string;
  runId?: string;
  messageId?: string;
}

export interface ChannelIngressDeps {
  nodeUrl: string;
  getIdentity: (agentId: string) => AgentIdentity | undefined;
  /** Configured org agents stay protected even when their signer is unavailable. */
  requiresAdmission?: (agentId: string | undefined) => boolean;
  resolveSpeaker: ReturnType<typeof createChannelSpeakerResolver>;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  warn?: (message: string) => void;
  now?: () => number;
  /** In-process host authentication only; no event/context field grants access. */
  getGatewayOperator?: () => GatewayOperator | undefined;
}

export interface ChannelIngressRefusal {
  handled: true;
  text: string;
}

function refuseChannelTurn(): ChannelIngressRefusal {
  return {
    handled: true,
    text: "This bot could not admit your message. Ask the operator for this bot's private approval link "
      + "on its Imajin kernel at /auth/channel-link/<token>, then check admission for this bot. "
      + "Personal-owner Telegram linking needs kernel support; use authenticated TUI/Control UI for recovery.",
  };
}

type AdmissionDeps = Pick<ChannelIngressDeps, "getIdentity" | "requiresAdmission" | "resolveSpeaker" | "signal" | "getGatewayOperator"> & {
  recordSpeakerReceipt?: (agentId: string, sessionKey: string, channel: string, senderId: string, receiptId: string) => void;
  recordOperatorTurn?: ReturnType<typeof createChannelIngressHandler>;
  /** Plugin-owned, membership-verified DM dispatch only; no payload flag grants admission. */
  admitImajinMessage?: (agentId: string, ctx: ChannelIngressContext) => boolean;
};

async function resolveAdmission(deps: AdmissionDeps, agentId: string, account: ChannelAccount) {
  const controller = new AbortController();
  const signal = AbortSignal.any([deps.signal, controller.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      deps.resolveSpeaker(agentId, account, signal),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => { controller.abort(); resolve(undefined); }, 4_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function admitOperatorTurn(
  deps: AdmissionDeps, agentId: string, identity: AgentIdentity,
  event: ChannelIngressEvent, ctx?: ChannelIngressContext,
): ChannelIngressRefusal | undefined {
  try {
    const operator = deps.getGatewayOperator?.();
    if (!operator) return refuseChannelTurn();
    operator.assertCurrent();
    // Receipt I/O must not make the host time out this admission hook.
    // The ingress writer catches failures and rechecks authority before POST.
    void deps.recordOperatorTurn?.(event, ctx).catch(() => {});
    operator.assertCurrent();
    if (!deps.signal.aborted && deps.getIdentity(agentId) === identity) return undefined;
  } catch {
    // Missing, revoked or unavailable operator authority is never permission.
  }
  return refuseChannelTurn();
}

function admitPluginTurn(
  deps: AdmissionDeps, agentId: string, identity: AgentIdentity,
  channel: string, event: ChannelIngressEvent, ctx?: ChannelIngressContext,
): ChannelIngressRefusal | undefined {
  if (channel === "webchat") return admitOperatorTurn(deps, agentId, identity, event, ctx);
  return deps.admitImajinMessage?.(agentId, {
    channelId: channel, sessionKey: ctx?.sessionKey ?? event?.sessionKey,
    senderId: ctx?.senderId ?? event?.senderId, messageId: ctx?.messageId ?? event?.messageId,
  }) === true ? undefined : refuseChannelTurn();
}

function recordAdmittedReceipt(
  deps: AdmissionDeps, agentId: string, sessionKey: unknown, channel: string,
  sender: unknown, speaker: Extract<SpeakerResolution, { status: "resolved" }>,
): void {
  if (!speaker.receiptId || !bounded(sessionKey) || !bounded(sender)) return;
  deps.recordSpeakerReceipt?.(agentId, sessionKey, channel, sender, speaker.receiptId);
}

/**
 * before_dispatch is the global hook for ordinary agent bindings. inbound_claim
 * is targeted to plugin-owned conversations and is not an admission middleware.
 */
export function createChannelAdmissionHandler(deps: AdmissionDeps) {
  const requiresAdmission = (agentId: string) => {
    const config = deps.getIdentity(agentId)?.config;
    return deps.requiresAdmission?.(agentId) ?? Boolean(config?.actAs && config.actAs !== config.did);
  };
  return async (event: ChannelIngressEvent, ctx?: ChannelIngressContext): Promise<ChannelIngressRefusal | undefined> => {
    const sessionKey = ctx?.sessionKey ?? event?.sessionKey;
    const sessionAgent = sessionAgentId(sessionKey);
    const agentId = ctx?.agentId ?? sessionAgent;
    if (!agentId) return deps.requiresAdmission?.(undefined) ? refuseChannelTurn() : undefined;
    if (!requiresAdmission(agentId) && !(sessionAgent && requiresAdmission(sessionAgent))) return;
    if ((sessionAgent && sessionAgent !== agentId) || deps.signal.aborted) return refuseChannelTurn();
    const identity = deps.getIdentity(agentId);
    if (!identity?.config.actAs || identity.config.actAs === identity.config.did) return refuseChannelTurn();
    const channel = ctx?.channelId ?? event?.channel;
    if (!bounded(channel, 64)) return refuseChannelTurn();
    if (channel === "webchat" || channel === "imajin") {
      return admitPluginTurn(deps, agentId, identity, channel, event, ctx);
    }
    const sender = ctx?.senderId ?? event?.senderId;
    try {
      const speaker = await resolveAdmission(deps, agentId, {
        channel, channelUid: bounded(sender) ? sender : "",
      });
      if (!deps.signal.aborted && deps.getIdentity(agentId) === identity
        && speaker?.status === "resolved" && speaker.admitted === true) {
        recordAdmittedReceipt(deps, agentId, sessionKey, channel, sender, speaker);
        return undefined;
      }
    } catch {
      // A resolver exception is not permission; never expose diagnostic text.
    }
    return refuseChannelTurn();
  };
}

/** Await resolution and signed loop ingest at the host's targeted receipt hook. */
export function createChannelIngressHandler(deps: ChannelIngressDeps) {
  const warn = deps.warn ?? console.warn;
  return async (event: ChannelIngressEvent, ctx?: ChannelIngressContext): Promise<void> => {
    const sessionKey = ctx?.sessionKey ?? event?.sessionKey;
    const sessionAgent = typeof sessionKey === "string" ? /^agent:([a-z0-9][a-z0-9_-]{0,63}):/.exec(sessionKey)?.[1] : undefined;
    const agentId = ctx?.agentId ?? sessionAgent;
    if (!agentId || (sessionAgent && sessionAgent !== agentId) || deps.signal.aborted) return;
    const identity = deps.getIdentity(agentId);
    if (!identity?.config.actAs || identity.config.actAs === identity.config.did) return;
    const channel = ctx?.channelId ?? event?.channel;
    // Autonomous hooks never call this handler. Missing channel is not a human.
    if (!bounded(channel, 64)) return;
    const runId = ctx?.runId ?? event?.runId;
    const messageId = ctx?.messageId ?? event?.messageId;
    if (!bounded(runId) && !(channel === "webchat" && bounded(messageId))) {
      warn(channel === "webchat"
        ? "[imajin-speaker] ingress record unavailable: host runId or messageId required"
        : "[imajin-speaker] ingress record unavailable: host runId required");
      return;
    }
    await publishIngressSpeaker(deps, {
      identity, principal: identity.config.actAs, agentId, channel, sessionKey, runId, messageId,
      sender: ctx?.senderId ?? event?.senderId,
    });
  };
}
