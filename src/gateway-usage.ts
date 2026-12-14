import { join } from "node:path";
import type { ImajinSigner } from "./client.js";
import type { LoopTracker } from "./loop-tracker.js";
import type { RuntimeHookRegister } from "./plugin-service-runtime.js";
import type { RegistrationLifecycle } from "./registration-lifecycle.js";
import { createGatewayUsageClient } from "./gateway-usage-client.js";
import { createGatewayUsageOutbox } from "./gateway-usage-outbox.js";
import { mapGatewayUsage, usageRecord, type GatewayUsageRow } from "./gateway-usage-mapper.js";

interface Run {
  runId: string;
  sessionId?: string;
  observed: boolean;
  sequence: number;
  objects: WeakSet<object>;
}

/** The gateway identity alone owns this source; other agents cannot borrow it. */
export function registerGatewayUsage(options: {
  agentId: string; nodeUrl: string; signer: ImajinSigner; principal?: string;
  stateDir: string; tracker?: LoopTracker; lifecycle: RegistrationLifecycle; on: RuntimeHookRegister;
  send?: (row: GatewayUsageRow) => Promise<boolean>;
}) {
  const runs = new Map<string, Run>();
  const outbox = createGatewayUsageOutbox({
    path: join(options.stateDir, "usage-outbox.json"),
    scope: JSON.stringify([options.nodeUrl, options.signer.did, options.principal ?? null]),
    signal: options.lifecycle.signal,
    send: options.send ?? createGatewayUsageClient({ ...options, signal: options.lifecycle.signal }),
  });
  options.lifecycle.add(() => outbox.stop());
  const owned = (ctx: Record<string, unknown>) => options.lifecycle.active
    && (!ctx.agentId || ctx.agentId === options.agentId)
    && typeof ctx.sessionKey === "string" && ctx.sessionKey.startsWith(`agent:${options.agentId}:`);
  function bind(event: Record<string, unknown>, key: string): Run | undefined {
    if (typeof event.runId !== "string" || !event.runId) return;
    let run = runs.get(key);
    if (run?.runId !== event.runId) {
      run = { runId: event.runId, observed: false, sequence: 0, objects: new WeakSet(),
        ...(typeof event.sessionId === "string" ? { sessionId: event.sessionId } : {}) };
      runs.set(key, run);
    }
    if (runs.size > 2048) runs.delete(runs.keys().next().value!);
    options.tracker?.onSessionStart({ sessionKey: key, sessionId: run.sessionId });
    return run;
  }
  function emit(message: Record<string, unknown>, key: string, run: Run, fallbackTurn?: string) {
    if (run.objects.has(message)) return;
    run.objects.add(message);
    const timestamp = typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
      ? message.timestamp : undefined;
    const turn = typeof message.id === "string" ? message.id : String(timestamp ?? fallbackTurn ?? run.sequence++);
    const row = mapGatewayUsage({
      did: options.signer.did, principal: options.principal,
      loopId: options.tracker?.lookupSession(key)?.loopId ?? run.runId,
      runId: run.runId, turn, provider: message.provider, model: message.model,
      usage: message.usage, at: timestamp ?? Date.now(),
    });
    if (row) outbox.enqueue(row);
  }
  const guarded = (fn: (event: Record<string, unknown>, ctx: Record<string, unknown>) => void) =>
    (raw: unknown, context: unknown) => {
      try {
        const ctx = usageRecord(context);
        if (owned(ctx)) fn(usageRecord(raw), ctx);
      } catch { /* Observe hooks must never fail or delay a model turn. */ }
    };
  options.on("llm_input", guarded((event, ctx) => { bind(event, ctx.sessionKey as string); }),
    { name: "imajin-gateway:usage-input" });
  // llm_output's usage is an attempt aggregate. Capture each real assistant
  // call before transcript persistence, including intermediate tool-loop calls.
  options.on("before_message_write", guarded((event, ctx) => {
    const key = ctx.sessionKey as string;
    const run = runs.get(key);
    const message = usageRecord(event.message);
    if (!run || message.role !== "assistant") return;
    if (ctx.runId && ctx.runId !== run.runId) return;
    run.observed = true;
    emit(message, key, run);
  }), { name: "imajin-gateway:usage-message" });
  options.on("llm_output", guarded((event, ctx) => {
    const key = ctx.sessionKey as string;
    const run = bind(event, key);
    if (!run || run.observed) return;
    const last = usageRecord(event.lastAssistant);
    // Older hosts without message-write observations still report incurred
    // usage once per attempt. Never add this aggregate to per-call observations.
    emit(Object.keys(last).length ? last : event, key, run, "attempt");
  }), { name: "imajin-gateway:usage-output" });
  return outbox;
}
