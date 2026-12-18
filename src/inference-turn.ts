import { AsyncLocalStorage } from "node:async_hooks";

interface Turn {
  agentId: string;
  sessionKey: string;
  runId: string;
  reference?: string;
  speakerKey: string;
}

interface TurnContext {
  agentId: string;
  sessionKey: string;
  trigger?: unknown;
  channel?: unknown;
  messageProvider?: unknown;
  senderId?: unknown;
}

function speakerKey(ctx: Pick<TurnContext, "channel" | "messageProvider" | "senderId">): string {
  return JSON.stringify([ctx.channel ?? ctx.messageProvider, ctx.senderId]);
}

/** Correlation identifiers only: no content, credentials, or speaker DIDs. */
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@%+-]{0,511}$/.test(value);
}

export const INFERENCE_ATTRIBUTION_HEADERS = new Set([
  "x-imajin-session", "x-imajin-turn", "x-session-id", "x-turn-id",
  "x-imajin-speaker-ref", "x-imajin-speaker-reference", "x-imajin-speaker-did",
]);

export function speakerReference(value: unknown, kind: "msg" | "att"): value is string {
  return typeof value === "string" && new RegExp(`^${kind}_[a-zA-Z0-9_-]{1,150}$`).test(value);
}

/** Host session IDs join llm_input to stream options, never to transcript text. */
export class InferenceTurns {
  private readonly turns = new Map<string, Turn>();
  private readonly receipts = new Map<string, { reference: string; at: number }>();
  private readonly messages = new AsyncLocalStorage<{ agentId: string; sessionKey: string; messageId: string; active: boolean }>();

  receipt(agentId: string, sessionKey: string, channel: string, senderId: string, reference: string): void {
    if (!speakerReference(reference, "att") || !sessionKey.startsWith(`agent:${agentId}:`)) return;
    this.receipts.set(JSON.stringify([agentId, sessionKey, channel, senderId]), { reference, at: Date.now() });
    if (this.receipts.size > 2048) this.receipts.delete(this.receipts.keys().next().value!);
  }

  private reference(ctx: TurnContext): string | undefined {
    const message = this.messages.getStore();
    if (message?.active && message.agentId === ctx.agentId && ctx.sessionKey === message.sessionKey) {
      return message.messageId;
    }
    const key = JSON.stringify([ctx.agentId, ctx.sessionKey, ctx.channel ?? ctx.messageProvider, ctx.senderId]);
    const receipt = this.receipts.get(key);
    this.receipts.delete(key);
    if (!receipt) return;
    const age = Date.now() - receipt.at;
    return age >= 0 && age < 60_000 ? receipt.reference : undefined;
  }

  private turnReference(ctx: TurnContext, runId: string, previous?: Turn): string | undefined {
    if (ctx.trigger === "cron" || ctx.trigger === "heartbeat" || ctx.sessionKey.includes(":cron:")) return;
    const current = this.reference(ctx);
    if (current) return current;
    return previous?.agentId === ctx.agentId && previous.sessionKey === ctx.sessionKey
      && previous.runId === runId && previous.speakerKey === speakerKey(ctx) ? previous.reference : undefined;
  }

  input(event: { sessionId?: unknown; runId?: unknown }, ctx: {
    agentId?: unknown; sessionKey?: unknown; trigger?: unknown;
    channel?: unknown; messageProvider?: unknown; senderId?: unknown;
  } = {}): void {
    if (!identifier(event.sessionId)) return;
    const previous = this.turns.get(event.sessionId);
    // Retire the prior turn even when the replacement has incomplete context.
    this.turns.delete(event.sessionId);
    if (!identifier(ctx.agentId) || !identifier(ctx.sessionKey) || !identifier(event.runId)
      || !ctx.sessionKey.startsWith(`agent:${ctx.agentId}:`)) return;
    const reference = this.turnReference({ ...ctx, agentId: ctx.agentId, sessionKey: ctx.sessionKey }, event.runId, previous);
    this.turns.set(event.sessionId, {
      agentId: ctx.agentId, sessionKey: ctx.sessionKey, runId: event.runId,
      speakerKey: speakerKey(ctx),
      ...(reference ? { reference } : {}),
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
      ...(turn.reference ? { "X-Imajin-Speaker-Reference": turn.reference } : {}),
    };
  }

  /** Only the plugin's verified kernel DM adapter may establish this scope. */
  async withMessage<T>(
    agentId: string, messageId: string, dispatch: () => Promise<T>, sessionKey = `agent:${agentId}:main`,
  ): Promise<T> {
    const scope = { agentId, sessionKey, messageId,
      active: sessionKey.startsWith(`agent:${agentId}:`) && speakerReference(messageId, "msg") };
    try {
      return await this.messages.run(scope, dispatch);
    } finally {
      scope.active = false;
    }
  }

  clear(): void {
    this.turns.clear();
    this.receipts.clear();
    this.messages.disable();
  }
}
