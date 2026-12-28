/**
 * DM notification adapter, not a registered OpenClaw channel.
 * Kernel notify-message.ts sends a preview, so read the full message as the
 * agent before dispatch. Never turn a delegated owner's conversation into input.
 * Agent senders must retain peer limits even when they are controllers.
 */
import { join } from "node:path";
import { AsyncResource } from "node:async_hooks";
import { dmDid, type ChatMessage, type ImajinChat } from "./chat.js";
import { validateDid } from "./client.js";
import { NotificationDedupStore } from "./notification-state-store.js";
import type { WsNotificationsConfig } from "./notification-injector.js";
import type { NotificationFrame } from "./ws-service.js";
import { PeerBudgets, PeerToolGate, PEER_PAUSE_NOTE, peerSessionKey, peerSettings, untrustedPeerText } from "./peer-boundaries.js";
import { hydratePeerHistory } from "./peer-history.js";
import { isHumanSenderSubtype } from "./peer-sender.js";
import type { ChatDeliveryFailure } from "./chat-delivery-failure.js";

// Like core's shared/detached-async-context.ts, capture the module-load root,
// never the service-start/socket callback's short-lived gateway admission.
const inboundRootKey = Symbol.for("imajin.chat.inboundRoot");
const inboundState = globalThis as typeof globalThis & { [inboundRootKey]?: AsyncResource };
const inboundRoot = inboundState[inboundRootKey] ??= new AsyncResource("imajin.chat-inbound");
export const CHAT_DRAIN_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

function isGatewayDraining(error: unknown): boolean {
  // The optional host can load another copy of the error class.
  return error instanceof Error && error.name === "GatewayDrainingError";
}

class DispatchFailure extends Error {
  constructor(readonly attempts: number, readonly draining: boolean) {
    super("DM dispatch did not complete");
  }
}

interface ReplyPayload { text?: string; mediaUrl?: string; mediaUrls?: string[] }
interface DispatchParams {
  ctx: Record<string, unknown>;
  cfg: Record<string, unknown>;
  dispatcherOptions: {
    deliver: (payload: ReplyPayload, info: { kind: string }) => Promise<void>;
    onError: () => void;
  };
}
interface ChatWakeApi {
  config?: Record<string, unknown>;
  runtime?: {
    config?: { current?: () => Record<string, unknown> };
    channel?: { reply?: {
      finalizeInboundContext: (ctx: Record<string, unknown>) => Record<string, unknown>;
      dispatchReplyWithBufferedBlockDispatcher: (params: DispatchParams) => Promise<unknown>;
    } };
  };
}
interface InboundAddress {
  messageId?: string; senderId?: string; sessionKey?: string; channelId?: string;
}
interface DmAddress { sender: string; conversation: string; name: string; group: boolean }

function textOf(message: ChatMessage): string | undefined {
  if (message.contentType !== "text") return undefined;
  const text = typeof message.content === "string" ? message.content : message.content?.text;
  return typeof text === "string" && text.trim() && text.length <= 64_000 ? text : undefined;
}

function notificationAddress(frame: NotificationFrame, agentDid: string): DmAddress | undefined {
  const data = frame.data;
  const sender = data?.senderDid;
  const conversation = data?.conversationDid;
  if (frame.scope !== "chat:message" || !frame.id || !["dm", "group"].includes(String(data?.type)) ||
      typeof sender !== "string" || !validateDid(sender) ||
      typeof conversation !== "string" || !validateDid(conversation) ||
      (data?.type === "dm" && conversation !== dmDid(agentDid, sender)) ||
      !Number.isFinite(Date.parse(frame.createdAt)) || typeof frame.body !== "string") return;
  return { sender, conversation, name: typeof data?.senderName === "string" ? data.senderName.slice(0, 256) : sender,
    group: data?.type === "group" };
}

export function createChatWakeHandler(
  api: ChatWakeApi,
  config: WsNotificationsConfig,
  deps: {
    agentId: string; agentDid: string;
    actingDid?: string;
    isController: (agentDid: string, did: string) => Promise<boolean | undefined>;
    senderType: (did: string) => Promise<"agent" | "human">;
    chat: Pick<ImajinChat, "getMessages" | "sendMessage">;
    sendFrame: (frame: unknown) => void;
    reportFailure: (failure: ChatDeliveryFailure) => Promise<void>;
    withPromptingMessage?: (messageId: string, dispatch: () => Promise<unknown>, sessionKey: string) => Promise<unknown>;
  },
) {
  const sessionKey = `agent:${deps.agentId}:main`;
  const dedup = new NotificationDedupStore(config.stateDir ? join(config.stateDir, "chat-wake-dedup.json") : undefined);
  const budgets = new PeerBudgets(config.peer ?? {}, config.stateDir ? join(config.stateDir, "peer-budgets.json") : undefined);
  const ready = Promise.all([dedup.load(), budgets.load()]);
  // Attach a handler immediately; a corrupt counter file must fail closed,
  // not become an unhandled rejection before the first peer message.
  void ready.catch(() => {});
  const limits = peerSettings(config.peer);
  let disposed = false;
  let queue = Promise.resolve();
  let cancelRetry: (() => void) | undefined;
  let admitted: InboundAddress | undefined;
  const peerGate = new PeerToolGate(deps.agentId, async (turn, text) => {
    if (disposed) return;
    await deps.chat.sendMessage(turn.conversation, text, {
      recipientDid: turn.sender, replyToMessageId: turn.messageId, onBehalfOf: "self",
    });
  });

  // The payload is only a preview. Match a persisted message, not notification
  // text supplied as instructions. Paginate past messages newer than this push.
  async function resolveMessage(frame: NotificationFrame, sender: string, conversation: string) {
    let before: string | undefined;
    for (let page = 0; page < 5 && !disposed; page++) {
      const result = await deps.chat.getMessages(conversation, { limit: 20, before, onBehalfOf: "self" });
      const candidates = result.messages.filter((message) =>
        message.conversationDid === conversation && message.fromDid === sender &&
        !!message.id && Number.isFinite(Date.parse(message.createdAt)) &&
        Date.parse(message.createdAt) <= Date.parse(frame.createdAt) &&
        textOf(message)?.slice(0, 200) === frame.body);
      candidates.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      if (candidates[0]) return candidates[0];
      const oldest = [...result.messages].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
      if (!result.hasMore || !oldest || before === oldest.id) return;
      before = oldest.id;
    }
  }

  async function deliver(message: ChatMessage, address: DmAddress, payload: ReplyPayload, info: { kind: string }) {
    if (disposed) throw new Error("DM adapter retired");
    if (info.kind === "tool") return; // No private tool output in chat.
    if (payload.mediaUrl || payload.mediaUrls?.length) throw new Error("DM text lane does not support media");
    if (!payload.text?.trim()) return;
    await deps.chat.sendMessage(address.conversation, payload.text, {
      recipientDid: address.sender, replyToMessageId: message.id, onBehalfOf: "self",
    });
  }

  function assertPeerPrefix(current: Record<string, unknown>, key: string) {
    const hooks = current.hooks as { allowedSessionKeyPrefixes?: unknown } | undefined;
    const prefixes = hooks?.allowedSessionKeyPrefixes;
    if (!Array.isArray(prefixes) || !prefixes.some((prefix) =>
      typeof prefix === "string" && prefix.length > 0 && key.startsWith(prefix))) {
      throw new Error("Peer session prefix not admitted by hooks configuration");
    }
  }

  async function admitPeer(message: ChatMessage, address: DmAddress, current: Record<string, unknown>): Promise<boolean> {
    assertPeerPrefix(current, peerSessionKey(deps.agentId, address.conversation));
    const result = await budgets.admit(address.conversation);
    if (result === "allow") return true;
    console.info("[imajin-chat] peer wake dropped: conversation exchange cap");
    if (result === "note") await deliver(message, address, { text: PEER_PAUSE_NOTE }, { kind: "final" });
    return false;
  }

  async function prepareTurn(message: ChatMessage, address: DmAddress) {
    // Delegated composition carries only chat authority, even when fromDid is
    // a controller. Use persisted attribution, never notification owner claims.
    const directComposition = message.composedBy == null || message.composedBy === message.fromDid;
    const controller = directComposition
      ? await deps.isController(deps.agentDid, message.fromDid).catch(() => undefined) : false;
    const commandAuthorized = controller === true;
    // A delegated bot cannot launder its text through a controller's DID.
    const author = directComposition ? message.fromDid : message.composedBy!;
    // Controller authority never determines turn trust. Only persisted sender
    // attribution / live kernel identity may establish a human main-session turn.
    // Unknown kinds and unavailable lookups consume the same budget as agents.
    const senderKind = message.senderSubtype
      ?? await deps.senderType(message.fromDid).catch(() => undefined);
    const authorKind = directComposition ? senderKind
      : await deps.senderType(author).catch(() => undefined);
    const peer = controller === undefined || !isHumanSenderSubtype(senderKind) || !isHumanSenderSubtype(authorKind);
    if (disposed) throw new Error("DM adapter retired");
    const current = api.runtime?.config?.current?.() ?? api.config ?? {};
    if (peer) {
      if (!await admitPeer(message, address, current)) return;
    } else {
      await budgets.human(address.conversation);
    }
    if (disposed) throw new Error("DM adapter retired");
    const selectedKey = peer ? peerSessionKey(deps.agentId, address.conversation) : sessionKey;
    const history = peer ? await hydratePeerHistory(deps.chat, message, deps, config.peer) : "";
    if (disposed) throw new Error("DM adapter retired");
    const incoming = peer ? untrustedPeerText(author, textOf(message)!) : textOf(message)!;
    const text = history ? `${incoming}\n\n${history}` : incoming;
    return { peer, author, selectedKey, text, commandAuthorized };
  }

  async function dispatch(message: ChatMessage, address: DmAddress) {
    // Charge admission/history once, not once per failed gateway admission.
    const turn = await prepareTurn(message, address);
    if (!turn) return;
    for (let attempt = 0; ; attempt++) {
      if (disposed) throw new Error("DM adapter retired");
      try {
        await dispatchAttempt(message, address, turn, attempt + 1);
        return;
      } catch (error) {
        if (!(error instanceof DispatchFailure) || !error.draining ||
            attempt >= CHAT_DRAIN_RETRY_DELAYS_MS.length || disposed) throw error;
        await new Promise<void>((resolve) => {
          const finish = () => { clearTimeout(timer); cancelRetry = undefined; resolve(); };
          const timer = setTimeout(finish, CHAT_DRAIN_RETRY_DELAYS_MS[attempt]);
          cancelRetry = finish;
        });
      }
    }
  }

  async function dispatchAttempt(
    message: ChatMessage, address: DmAddress,
    turn: NonNullable<Awaited<ReturnType<typeof prepareTurn>>>, attempts: number,
  ) {
    // Resolve after all async preparation, and again on every retry. A reload
    // may replace the facade while membership/history is being read.
    const reply = api.runtime?.channel?.reply;
    if (!reply?.finalizeInboundContext || !reply.dispatchReplyWithBufferedBlockDispatcher) {
      throw new Error("OpenClaw inbound reply runtime unavailable");
    }
    const { peer, author, selectedKey, text, commandAuthorized } = turn;
    const current = api.runtime?.config?.current?.() ?? api.config ?? {};
    if (peer) assertPeerPrefix(current, selectedKey);
    const ctx = reply.finalizeInboundContext({
      Body: text, BodyForAgent: text, RawBody: text,
      CommandBody: peer ? "" : text, BodyForCommands: peer ? "" : text,
      SessionKey: selectedKey, AgentId: deps.agentId,
      From: address.sender, To: address.conversation,
      SenderId: message.fromDid, SenderName: peer ? author : address.name, ConversationLabel: address.conversation,
      Provider: "imajin", Surface: "imajin", OriginatingChannel: "imajin",
      OriginatingTo: address.conversation, AccountId: deps.agentId,
      ChatType: address.group ? "group" : "direct", MessageSid: message.id, Timestamp: Date.parse(message.createdAt),
      CommandSource: "text", CommandAuthorized: commandAuthorized,
    });
    admitted = { channelId: "imajin", sessionKey: selectedKey, senderId: message.fromDid, messageId: message.id };
    let deliveryFailed = false;
    let deliveryStarted = false;
    try {
      if (peer) peerGate.bind(address.conversation, address.sender, message.id);
      // Core resetByType only accepts direct/group/thread, not arbitrary
      // prefixes. Pass a peer-only config snapshot to its normal dispatcher:
      // idle resets archive prior history without mutating operator/main config.
      const session = (current.session ?? {}) as Record<string, unknown>;
      const cfg = peer ? { ...current, session: { ...session,
        resetByChannel: { ...(session.resetByChannel as Record<string, unknown>),
          imajin: { mode: "idle", idleMinutes: limits.idleMinutes } },
      } } : current;
      const invoke = () => reply.dispatchReplyWithBufferedBlockDispatcher({
        ctx, cfg,
        dispatcherOptions: {
          deliver: (payload, info) => {
            deliveryStarted = true;
            return deliver(message, address, payload, info);
          },
          onError() { deliveryFailed = true; },
        },
      });
      await (deps.withPromptingMessage ? deps.withPromptingMessage(message.id, invoke, selectedKey) : invoke());
    } catch (error) {
      // Never replay a partially delivered turn, a delivery callback failure,
      // or an arbitrary model/tool failure whose effects may already exist.
      throw new DispatchFailure(attempts, !deliveryStarted && !deliveryFailed && isGatewayDraining(error));
    } finally {
      admitted = undefined;
      if (peer) peerGate.release(selectedKey);
    }
    if (disposed || deliveryFailed) throw new DispatchFailure(attempts, false);
  }

  async function process(frame: NotificationFrame) {
    if (disposed || !config.injectScopes?.includes("chat:message")) return;
    const address = notificationAddress(frame, deps.agentDid);
    if (!address) return;
    const ack = () => deps.sendFrame({ type: "notification_ack", id: frame.id });
    // senderDid is the kernel's projection of message.fromDid, never actAs.
    if (address.sender === deps.agentDid) { ack(); return; }
    await ready;
    if (disposed) return;
    if (dedup.has(`notification:${frame.id}`)) { ack(); return; }
    const message = await resolveMessage(frame, address.sender, address.conversation);
    if (!message || disposed) return;
    const messageKey = `message:${address.conversation}:${message.id}`;
    if (!dedup.has(messageKey)) {
      await dispatch(message, address);
      await dedup.add(messageKey);
    }
    await dedup.add(`notification:${frame.id}`);
    ack();
  }

  return {
    beforeToolCall: peerGate.beforeToolCall.bind(peerGate),
    /** Only an actively verified DM may pass the org channel admission hook. */
    admits(ctx: InboundAddress): boolean {
      return !disposed && !!admitted && Object.entries(admitted).every(([key, value]) =>
        ctx[key as keyof InboundAddress] === value);
    },
    handle(frame: NotificationFrame): Promise<void> {
      // Socket callbacks inherit service startup's async-local root. Merely
      // rereading the dispatch function or using setTimeout retains that root.
      const next = inboundRoot.runInAsyncScope(() => queue.then(() => process(frame)));
      queue = next.catch(async (error: unknown) => {
        if (disposed) return; // Reconnect redrives the still-unacked frame.
        console.warn("[imajin-chat] DM delivery unavailable");
        const address = notificationAddress(frame, deps.agentDid);
        if (!address) return;
        try {
          await deps.reportFailure({
            notificationId: frame.id, conversationDid: address.conversation,
            attempts: error instanceof DispatchFailure ? error.attempts : 1,
            reason: error instanceof DispatchFailure && error.draining ? "gateway_draining" : "delivery_unavailable",
          });
        } catch {
          console.error("[imajin-chat] delivery failure signal unavailable; notification remains unacked");
        }
      });
      return queue;
    },
    dispose() { disposed = true; cancelRetry?.(); admitted = undefined; peerGate.dispose(); },
  };
}
