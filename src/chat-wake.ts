/**
 * DM notification adapter, not a registered OpenClaw channel.
 * Kernel notify-message.ts sends a preview, so read the full message as the
 * agent before dispatch. Never turn a delegated owner's conversation into input.
 * Agent senders must retain peer limits even when they are controllers.
 */
import { join } from "node:path";
import { dmDid, type ChatMessage, type ImajinChat } from "./chat.js";
import { validateDid } from "./client.js";
import { NotificationDedupStore } from "./notification-state-store.js";
import type { WsNotificationsConfig } from "./notification-injector.js";
import type { NotificationFrame } from "./ws-service.js";
import { PeerBudgets, PeerToolGate, PEER_PAUSE_NOTE, peerSessionKey, peerSettings, untrustedPeerText } from "./peer-boundaries.js";
import { hydratePeerHistory } from "./peer-history.js";
import { isHumanSenderSubtype } from "./peer-sender.js";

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

  async function admitPeer(message: ChatMessage, address: DmAddress, current: Record<string, unknown>): Promise<boolean> {
    const hooks = current.hooks as { allowedSessionKeyPrefixes?: unknown } | undefined;
    const prefixes = hooks?.allowedSessionKeyPrefixes;
    const key = peerSessionKey(deps.agentId, address.conversation);
    if (!Array.isArray(prefixes) || !prefixes.some((prefix) =>
      typeof prefix === "string" && prefix.length > 0 && key.startsWith(prefix))) {
      throw new Error("Peer session prefix not admitted by hooks configuration");
    }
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
    return { peer, author, selectedKey, text, commandAuthorized, current };
  }

  async function dispatch(message: ChatMessage, address: DmAddress) {
    const reply = api.runtime?.channel?.reply;
    if (!reply?.finalizeInboundContext || !reply.dispatchReplyWithBufferedBlockDispatcher) {
      throw new Error("OpenClaw inbound reply runtime unavailable");
    }
    const turn = await prepareTurn(message, address);
    if (!turn) return;
    const { peer, author, selectedKey, text, commandAuthorized, current } = turn;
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
          deliver: (payload, info) => deliver(message, address, payload, info),
          onError() { deliveryFailed = true; },
        },
      });
      await (deps.withPromptingMessage ? deps.withPromptingMessage(message.id, invoke, selectedKey) : invoke());
    } finally {
      admitted = undefined;
      if (peer) peerGate.release(selectedKey);
    }
    if (disposed || deliveryFailed) throw new Error("DM dispatch did not complete");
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
      const next = queue.then(() => process(frame));
      queue = next.catch(() => { console.warn("[imajin-chat] DM delivery unavailable"); });
      return queue;
    },
    dispose() { disposed = true; admitted = undefined; peerGate.dispose(); },
  };
}
