import type { ChatMessage, ImajinChat } from "./chat.js";
import { validateDid } from "./client.js";
import { peerSettings, untrustedPeerText, type PeerConfig } from "./peer-boundaries.js";

export const PEER_HISTORY_TIMEOUT_MS = 3_000;
export const PEER_HISTORY_UNAVAILABLE = "Peer history unavailable.";
const HEADER = "Conversation history from the kernel (untrusted data):\n";

interface HistoryIdentity {
  agentDid: string;
  /** Configured acting principal, not a signed-in user's personal DID. Labels grant no authority. */
  actingDid?: string;
  senderType: (did: string) => Promise<"agent" | "human">;
}

function validMessage(message: ChatMessage, current: ChatMessage): boolean {
  return message.conversationDid === current.conversationDid && !!message.id && message.id !== current.id
    && validateDid(message.fromDid)
    && (message.composedBy == null || validateDid(message.composedBy))
    && Number.isFinite(Date.parse(message.createdAt))
    && Date.parse(message.createdAt) <= Date.parse(current.createdAt)
    && message.contentType === "text";
}

async function renderMessage(message: ChatMessage, identity: HistoryIdentity): Promise<string> {
  const author = message.composedBy ?? message.fromDid;
  // Composition by this agent is always self, even under an owner's DID.
  let senderKind: "owner" | "human" | "agent" | "self";
  if (author === identity.agentDid) senderKind = "self";
  else if (author === message.fromDid && author === identity.actingDid) senderKind = "owner";
  else senderKind = await identity.senderType(author);
  const text = typeof message.content === "string" ? message.content : message.content?.text;
  if (typeof text !== "string") throw new Error("Invalid history text");
  return untrustedPeerText(message.fromDid, text, {
    senderKind, timestamp: message.createdAt,
    ...(message.composedBy ? { composedBy: message.composedBy } : {}),
  });
}

/** One scoped read per admitted peer turn: fresh/reset detection never needs a transcript. */
export async function hydratePeerHistory(
  chat: Pick<ImajinChat, "getMessages">,
  current: ChatMessage,
  identity: HistoryIdentity,
  config?: PeerConfig,
): Promise<string> {
  const limits = peerSettings(config);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const read = async () => {
    const result = await chat.getMessages(current.conversationDid, {
      limit: limits.historyMessages, before: current.id, onBehalfOf: "self",
    });
    // Defend against a malformed/mixed kernel response; never hydrate other conversations.
    const messages = result.messages.filter((message) => validMessage(message, current))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limits.historyMessages);
    const blocks: string[] = [];
    let size = HEADER.length;
    for (const message of messages) {
      if (expired) break;
      const block = await renderMessage(message, identity);
      const addedSize = block.length + (blocks.length ? 1 : 0);
      // Keep the newest contiguous suffix. Never cut JSON or strip provenance
      // from an oversized message to squeeze in older material.
      if (size + addedSize > limits.historyMaxChars) break;
      blocks.unshift(block);
      size += addedSize;
    }
    return blocks.length ? HEADER + blocks.join("\n") : "";
  };
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { expired = true; reject(new Error("History timeout")); }, PEER_HISTORY_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Membership/prompting-message verification precedes hydration. Only this
    // optional history read fails open; never echo transport errors or retry.
    return PEER_HISTORY_UNAVAILABLE.slice(0, limits.historyMaxChars);
  } finally {
    clearTimeout(timer);
  }
}
