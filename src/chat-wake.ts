/**
 * DM notification adapter, not a registered OpenClaw channel.
 * Kernel notify-message.ts sends a preview, so read the full message as the
 * agent before dispatch. Never turn a delegated owner's conversation into input.
 */
import { join } from "node:path";
import { dmDid, type ChatMessage, type ImajinChat } from "./chat.js";
import { validateDid } from "./client.js";
import { NotificationDedupStore } from "./notification-state-store.js";
import type { WsNotificationsConfig } from "./notification-injector.js";
import type { NotificationFrame } from "./ws-service.js";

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
interface DmAddress { sender: string; conversation: string; name: string }

function textOf(message: ChatMessage): string | undefined {
  if (message.contentType !== "text") return undefined;
  const text = typeof message.content === "string" ? message.content : message.content?.text;
  return typeof text === "string" && text.trim() && text.length <= 64_000 ? text : undefined;
}

function notificationAddress(frame: NotificationFrame, agentDid: string): DmAddress | undefined {
  const data = frame.data;
  const sender = data?.senderDid;
  const conversation = data?.conversationDid;
  if (frame.scope !== "chat:message" || !frame.id || data?.type !== "dm" ||
      typeof sender !== "string" || !validateDid(sender) ||
      typeof conversation !== "string" || conversation !== dmDid(agentDid, sender) ||
      !Number.isFinite(Date.parse(frame.createdAt)) || typeof frame.body !== "string") return;
  return { sender, conversation, name: typeof data?.senderName === "string" ? data.senderName.slice(0, 256) : sender };
}

export function createChatWakeHandler(
  api: ChatWakeApi,
  config: WsNotificationsConfig,
  deps: {
    agentId: string; agentDid: string;
    isController: (agentDid: string, did: string) => Promise<boolean>;
    chat: Pick<ImajinChat, "getMessages" | "sendMessage">;
    sendFrame: (frame: unknown) => void;
    withPromptingMessage?: (messageId: string, dispatch: () => Promise<unknown>) => Promise<unknown>;
  },
) {
  const sessionKey = `agent:${deps.agentId}:main`;
  const dedup = new NotificationDedupStore(config.stateDir ? join(config.stateDir, "chat-wake-dedup.json") : undefined);
  const ready = dedup.load();
  let disposed = false;
  let queue = Promise.resolve();
  let admitted: InboundAddress | undefined;

  // The payload is only a preview. Match a persisted message, not notification
  // text supplied as instructions. Paginate past messages newer than this push.
  async function resolveMessage(frame: NotificationFrame, sender: string, conversation: string) {
    let before: string | undefined;
    for (let page = 0; page < 5 && !disposed; page++) {
      const result = await deps.chat.getMessages(conversation, { limit: 20, before });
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

  async function dispatch(message: ChatMessage, address: DmAddress) {
    const reply = api.runtime?.channel?.reply;
    if (!reply?.finalizeInboundContext || !reply.dispatchReplyWithBufferedBlockDispatcher) {
      throw new Error("OpenClaw inbound reply runtime unavailable");
    }
    const text = textOf(message)!;
    // Delegated composition carries only chat authority, even when fromDid is
    // a controller. Use persisted attribution, never notification owner claims.
    const directComposition = message.composedBy == null || message.composedBy === message.fromDid;
    const commandAuthorized = directComposition && await deps.isController(deps.agentDid, message.fromDid);
    if (disposed) throw new Error("DM adapter retired");
    const ctx = reply.finalizeInboundContext({
      Body: text, BodyForAgent: text, RawBody: text, CommandBody: text, BodyForCommands: text,
      SessionKey: sessionKey, AgentId: deps.agentId,
      From: address.sender, To: address.conversation,
      SenderId: message.fromDid, SenderName: address.name, ConversationLabel: address.conversation,
      Provider: "imajin", Surface: "imajin", OriginatingChannel: "imajin",
      OriginatingTo: address.conversation, AccountId: deps.agentId,
      ChatType: "direct", MessageSid: message.id, Timestamp: Date.parse(message.createdAt),
      CommandSource: "text", CommandAuthorized: commandAuthorized,
    });
    admitted = { channelId: "imajin", sessionKey, senderId: message.fromDid, messageId: message.id };
    let deliveryFailed = false;
    try {
      const invoke = () => reply.dispatchReplyWithBufferedBlockDispatcher({
        ctx, cfg: api.runtime?.config?.current?.() ?? api.config ?? {},
        dispatcherOptions: {
          deliver: (payload, info) => deliver(message, address, payload, info),
          onError() { deliveryFailed = true; },
        },
      });
      await (deps.withPromptingMessage ? deps.withPromptingMessage(message.id, invoke) : invoke());
    } finally {
      admitted = undefined;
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
    dispose() { disposed = true; admitted = undefined; },
  };
}
