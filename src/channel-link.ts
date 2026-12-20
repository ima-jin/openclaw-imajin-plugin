import type { AgentInferenceAuth } from "./inference-auth.js";

export const CHANNEL_LINK_COMMAND = "imajin_link";
export const CHANNEL_LINK_FAILURE = "Could not create your private Telegram approval link. Try /imajin_link again in this bot's DM, or use authenticated TUI/Control UI.";
const OWNER_ONLY = "Use /imajin_link without arguments in a private Telegram DM as this bot's configured owner.";
const TTL_MS = 15 * 60_000;

/** Only the host's native command dispatcher may construct this context. */
export interface ChannelLinkContext {
  channel: string;
  senderId?: string;
  from?: string;
  agentId?: string;
  sessionKey?: string;
  accountId?: string;
  args?: string;
  messageThreadId?: string | number;
  threadParentId?: string;
  isAuthorizedSender: boolean;
  senderIsOwner?: boolean;
  assertOwnerCurrent?: () => void;
}

export interface ChannelLinkReply {
  text: string;
  channelData?: {
    telegram: {
      linkPreview: false;
      buttons: Array<Array<{ text: string; url: string }>>;
    };
  };
}

interface ChannelLinkDeps {
  auth: Pick<AgentInferenceAuth, "identity" | "credential">;
  prepareIdentities: () => Promise<void>;
  isActive: () => boolean;
  fetcher?: typeof fetch;
  now?: () => number;
}

/** Reject ambiguous/group destinations, even when an owner posted the command. */
function privateOwner(ctx: ChannelLinkContext): boolean {
  return ctx.channel === "telegram" && ctx.isAuthorizedSender === true
    && ctx.senderIsOwner === true && typeof ctx.assertOwnerCurrent === "function"
    && typeof ctx.senderId === "string" && /^[1-9]\d{0,19}$/.test(ctx.senderId)
    && ctx.from === `telegram:${ctx.senderId}`
    && !ctx.sessionKey?.includes(":group:") && !ctx.sessionKey?.includes(":channel:")
    && ctx.messageThreadId === undefined && ctx.threadParentId === undefined
    && !ctx.args?.trim();
}

function approvalUrl(body: unknown, nodeUrl: string, now: number): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { url, expiresAt } = body as Record<string, unknown>;
  if (typeof url !== "string" || typeof expiresAt !== "string" || !URL.canParse(url)) return;
  const parsed = new URL(url);
  const expiry = Date.parse(expiresAt);
  if (url !== parsed.href || parsed.protocol !== "https:" || parsed.origin !== new URL(nodeUrl).origin
    || parsed.username || parsed.password || parsed.search || parsed.hash
    || !/^\/auth\/channel-link\/[A-Za-z0-9_-]{32}$/.test(parsed.pathname)
    || !Number.isFinite(expiry) || expiry <= now || expiry > now + TTL_MS) return;
  return url;
}

function exceptionName(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  // Error names are mutable too; only fixed, known classes may enter diagnostics.
  return ["Error", "TypeError", "SyntaxError", "RangeError", "ReferenceError",
    "URIError", "EvalError", "AggregateError", "AbortError", "TimeoutError"].includes(name) ? name : "Error";
}

/**
 * Native private replies stay on the originating bot account/DM. Never publish
 * this result as an ingress receipt, tool result, model prompt, or diagnostic.
 */
export function createChannelLinkHandler(nodeUrl: string, deps: ChannelLinkDeps) {
  const fetcher = deps.fetcher ?? ((...args) => fetch(...args));
  const now = deps.now ?? Date.now;
  let end = nodeUrl.length;
  while (end > 0 && nodeUrl[end - 1] === "/") end--;
  const endpoint = `${nodeUrl.slice(0, end)}/auth/api/channel-link/agent`;
  return async (ctx: ChannelLinkContext): Promise<ChannelLinkReply> => {
    if (!privateOwner(ctx)) return { text: OWNER_ONLY };
    // Snapshot host routing facts before any asynchronous preparation.
    const { senderId, agentId, sessionKey, accountId, from, assertOwnerCurrent } = ctx;
    if (!agentId || (sessionKey && !sessionKey.startsWith(`agent:${agentId}:`))) {
      return { text: OWNER_ONLY };
    }
    const assertCurrent = () => {
      if (!deps.isActive() || ctx.senderId !== senderId || ctx.agentId !== agentId
        || ctx.sessionKey !== sessionKey || ctx.accountId !== accountId || ctx.from !== from
        || !privateOwner(ctx)) throw new Error("Link invocation unavailable");
      assertOwnerCurrent!();
    };
    try {
      assertCurrent();
      await deps.prepareIdentities();
      assertCurrent();
      const identity = deps.auth.identity(agentId);
      const ownerDid = identity.config.actAs;
      if (!ownerDid || ownerDid === identity.config.did) return { text: OWNER_ONLY };
      const checkIdentity = () => {
        assertCurrent();
        if (deps.auth.identity(agentId) !== identity || identity.config.actAs !== ownerDid) {
          throw new Error("Link identity unavailable");
        }
      };
      const { token } = await deps.auth.credential(agentId);
      checkIdentity();
      const response = await fetcher(endpoint, {
        method: "POST", redirect: "error",
        headers: {
          "Content-Type": "application/json", "Cache-Control": "no-store",
          Authorization: `Bearer ${token}`, "X-Acting-As": ownerDid,
        },
        body: JSON.stringify({ channel: "telegram", channelUid: senderId }),
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status !== 201) {
        await response.body?.cancel().catch(() => {
          // Body cleanup must not replace the kernel's failure reason.
        });
        console.warn(`kernel_status=${response.status}`);
        return { text: CHANNEL_LINK_FAILURE };
      }
      const url = approvalUrl(await response.json(), nodeUrl, now());
      checkIdentity();
      if (!url) {
        console.warn("invalid_url");
        return { text: CHANNEL_LINK_FAILURE };
      }
      return {
        text: "Approve your Telegram account for this bot using your personal owner identity (not an org identity). "
          + "The private approval button expires in 15 minutes. After approval, send your next message here.",
        // Native command history and message-sent hooks record text, not buttons.
        channelData: { telegram: { linkPreview: false, buttons: [[{ text: "Approve Telegram link", url }]] } },
      };
    } catch (error) {
      // Failure diagnostics must remain value-free: exceptions may contain credentials or URLs.
      console.warn(`exception=${exceptionName(error)}`);
      return { text: CHANNEL_LINK_FAILURE };
    }
  };
}

export function registerChannelLinkCommand(
  api: { registerCommand?: (definition: Record<string, unknown>) => void },
  handler: (ctx: ChannelLinkContext) => Promise<ChannelLinkReply>,
): void {
  api.registerCommand?.({
    name: CHANNEL_LINK_COMMAND,
    description: "Privately link the configured owner's Telegram account to this bot",
    channels: ["telegram"], acceptsArgs: true, requireAuth: true,
    requiredScopes: ["operator.admin"],
    handler,
  });
}
