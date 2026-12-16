import { AsyncLocalStorage } from "node:async_hooks";

interface Turn {
  agentId: string;
  sessionKey: string;
  runId: string;
  messageId?: string;
}

/** Correlation identifiers only: no content, credentials, or speaker DIDs. */
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@%+-]{0,511}$/.test(value);
}

export const INFERENCE_ATTRIBUTION_HEADERS = new Set([
  "x-imajin-session", "x-imajin-turn", "x-session-id", "x-turn-id",
  "x-imajin-speaker-ref", "x-imajin-speaker-did",
]);

/** Host session IDs join llm_input to stream options, never to transcript text. */
export class InferenceTurns {
  private readonly turns = new Map<string, Turn>();
  private readonly messages = new AsyncLocalStorage<{ agentId: string; messageId: string; active: boolean }>();

  input(event: { sessionId?: unknown; runId?: unknown }, ctx: {
    agentId?: unknown; sessionKey?: unknown; trigger?: unknown;
  } = {}): void {
    if (!identifier(event.sessionId)) return;
    // Retire the prior turn even when the replacement has incomplete context.
    this.turns.delete(event.sessionId);
    if (!identifier(ctx.agentId) || !identifier(ctx.sessionKey) || !identifier(event.runId)
      || !ctx.sessionKey.startsWith(`agent:${ctx.agentId}:`)) return;
    const message = this.messages.getStore();
    const autonomous = ctx.trigger === "cron" || ctx.trigger === "heartbeat" || ctx.sessionKey.includes(":cron:");
    this.turns.set(event.sessionId, {
      agentId: ctx.agentId, sessionKey: ctx.sessionKey, runId: event.runId,
      ...(!autonomous && ctx.sessionKey === `agent:${ctx.agentId}:main` && message?.active
        && message.agentId === ctx.agentId
        ? { messageId: message.messageId } : {}),
    });
    if (this.turns.size > 2048) this.turns.delete(this.turns.keys().next().value!);
  }

  end(_event: unknown, ctx: { agentId?: unknown; sessionId?: unknown; runId?: unknown } = {}): void {
    if (!identifier(ctx.sessionId)) return;
    const turn = this.turns.get(ctx.sessionId);
    if (turn?.agentId === ctx.agentId && turn?.runId === ctx.runId) this.turns.delete(ctx.sessionId);
  }

  headers(agentId: string, sessionId: unknown): Record<string, string> {
    const turn = typeof sessionId === "string" ? this.turns.get(sessionId) : undefined;
    if (turn?.agentId !== agentId) return {};
    return {
      "X-Imajin-Session": turn.sessionKey,
      "X-Imajin-Turn": turn.runId,
      ...(turn.messageId ? { "X-Imajin-Speaker-Ref": `message:${turn.messageId}` } : {}),
    };
  }

  /** Only the plugin's verified kernel DM adapter may establish this scope. */
  async withMessage<T>(agentId: string, messageId: string, dispatch: () => Promise<T>): Promise<T> {
    const scope = { agentId, messageId, active: identifier(messageId) && !messageId.startsWith("did:") };
    try {
      return await this.messages.run(scope, dispatch);
    } finally {
      scope.active = false;
    }
  }

  clear(): void {
    this.turns.clear();
    this.messages.disable();
  }
}
