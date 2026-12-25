import { afterEach, describe, expect, it, vi } from "vitest";
import { InferenceTurns } from "./inference-turn.js";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

const event = { sessionId: "session-1", runId: "turn-1" };
const ctx = { agentId: "artifact", sessionKey: "agent:artifact:main", runId: event.runId, sessionId: event.sessionId };
const expected = { "X-Imajin-Session": ctx.sessionKey, "X-Imajin-Turn": event.runId };
afterEach(() => vi.useRealTimers());

describe("inference turn attribution", () => {
  it("binds a verified peer message only to its exact session, never main or another conversation", async () => {
    const turns = new InferenceTurns();
    const peer = "agent:artifact:imajin-peer:did:imajin:dm:one";
    await turns.withMessage("artifact", "msg_peer", async () => {
      turns.input(event, { ...ctx, sessionKey: peer });
      expect(turns.headers("artifact", event.sessionId)["X-Imajin-Speaker-Reference"]).toBe("msg_peer");
      for (const sessionKey of [ctx.sessionKey, "agent:artifact:imajin-peer:did:imajin:dm:two"]) {
        turns.input({ ...event, runId: sessionKey }, { ...ctx, sessionKey });
        expect(turns.headers("artifact", event.sessionId)["X-Imajin-Speaker-Reference"]).toBeUndefined();
      }
    }, peer);
  });
  it("joins only the same calling agent and host session, never guessing missing context", () => {
    const turns = new InferenceTurns();
    turns.input(event, ctx);
    expect(turns.headers("artifact", event.sessionId)).toEqual(expected);
    expect(turns.headers("main", event.sessionId)).toEqual({});
    expect(turns.headers("artifact", "other")).toEqual({});
    expect(turns.headers("artifact", undefined)).toEqual({});
    turns.clear();
    expect(turns.headers("artifact", event.sessionId)).toEqual({});
  });

  it.each([undefined, "", "bad\nid", "bad id", "x".repeat(513), 17])(
    "rejects malformed identifier case %# and retires incomplete replacement turns", (invalid) => {
      for (const field of ["sessionId", "runId", "agentId", "sessionKey"] as const) {
        const turns = new InferenceTurns();
        turns.input({ ...event, ...(["sessionId", "runId"].includes(field) ? { [field]: invalid } : {}) },
          { ...ctx, ...(["agentId", "sessionKey"].includes(field) ? { [field]: invalid } : {}) });
        expect(turns.headers("artifact", event.sessionId)).toEqual({});
      }
      const turns = new InferenceTurns();
      turns.input(event, ctx);
      turns.input({ ...event, runId: invalid }, ctx);
      expect(turns.headers("artifact", event.sessionId)).toEqual({});
    },
  );

  it("preserves opaque channel session keys rather than hashing or truncating them", () => {
    const turns = new InferenceTurns();
    const sessionKey = "agent:artifact:whatsapp:group:12345@g.us";
    turns.input(event, { ...ctx, sessionKey });
    expect(turns.headers("artifact", event.sessionId)).toEqual({ ...expected, "X-Imajin-Session": sessionKey });
  });

  it("refuses conflicting session ownership and ignores stale or foreign completion", () => {
    const turns = new InferenceTurns();
    turns.input(event, { ...ctx, sessionKey: "agent:other:main" });
    expect(turns.headers("artifact", event.sessionId)).toEqual({});
    turns.input(event, ctx);
    turns.end({}, { ...ctx, agentId: "other" });
    turns.end({}, { ...ctx, runId: "older-turn" });
    turns.end({}, {});
    expect(turns.headers("artifact", event.sessionId)).toEqual(expected);
    turns.end({}, ctx);
    expect(turns.headers("artifact", event.sessionId)).toEqual({});
  });

  it("carries only the verified prompting message across asynchronous work and not the next turn", async () => {
    const turns = new InferenceTurns();
    await turns.withMessage("artifact", "msg_123", async () => {
      await Promise.resolve();
      turns.input(event, ctx);
    });
    expect(turns.headers("artifact", event.sessionId)).toEqual({
      ...expected, "X-Imajin-Speaker-Reference": "msg_123",
    });
    turns.input({ ...event, runId: "turn-2" }, ctx);
    expect(turns.headers("artifact", event.sessionId)).toEqual({ ...expected, "X-Imajin-Turn": "turn-2" });
  });

  it.each(["cron", "heartbeat", "other-agent", "invalid-ref", "cron-session", "other-session"])(
    "emits correlation but no speaker reference for %s", async (kind) => {
      const turns = new InferenceTurns();
      const inputCtx = {
        ...ctx, trigger: kind, sessionKey: kind === "cron-session" ? "agent:artifact:cron:wake"
          : kind === "other-session" ? "agent:artifact:subagent:child" : ctx.sessionKey,
      };
      await turns.withMessage(kind === "other-agent" ? "other" : "artifact",
        kind === "invalid-ref" ? "did:imajin:human" : "msg_123", async () => turns.input(event, inputCtx));
      expect(turns.headers("artifact", event.sessionId)).toEqual({ ...expected, "X-Imajin-Session": inputCtx.sessionKey });
    },
  );

  it("isolates concurrent DM dispatches and caps retained host session bindings", async () => {
    const turns = new InferenceTurns();
    await Promise.all(["a", "b"].map((id) => turns.withMessage("artifact", `msg_${id}`, async () => {
      await Promise.resolve();
      turns.input({ sessionId: id, runId: `turn-${id}` }, ctx);
    })));
    for (const id of ["a", "b"]) {
      expect(turns.headers("artifact", id)["X-Imajin-Speaker-Reference"]).toBe(`msg_${id}`);
    }
    for (let i = 0; i < 2048; i++) turns.input({ sessionId: `s${i}`, runId: `r${i}` }, ctx);
    expect(turns.headers("artifact", "a")).toEqual({});
    expect(turns.headers("artifact", "s2047")["X-Imajin-Turn"]).toBe("r2047");
  });

  it("does not inherit an old or invalid message scope into delayed work", async () => {
    const turns = new InferenceTurns();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let delayed!: Promise<void>;
    await turns.withMessage("artifact", "msg_123", async () => {
      delayed = wait.then(() => turns.input(event, ctx));
      await turns.withMessage("artifact", "did:imajin:human", async () => turns.input(event, ctx));
      expect(turns.headers("artifact", event.sessionId)).toEqual(expected);
    });
    release();
    await delayed;
    expect(turns.headers("artifact", event.sessionId)).toEqual(expected);
  });

  it("uses an admitted channel receipt once and preserves it only within the same host run", () => {
    const turns = new InferenceTurns();
    const channelCtx = { ...ctx, channel: "telegram", senderId: "12345" };
    turns.receipt("artifact", ctx.sessionKey, "telegram", "12345", "att_123");
    turns.input(event, channelCtx);
    const headers = { ...expected, "X-Imajin-Speaker-Reference": "att_123" };
    expect(turns.headers("artifact", event.sessionId)).toEqual(headers);
    turns.input(event, channelCtx);
    expect(turns.headers("artifact", event.sessionId)).toEqual(headers);
    turns.input(event, { ...channelCtx, senderId: "other-human" });
    expect(turns.headers("artifact", event.sessionId)).toEqual(expected);
    turns.input({ ...event, runId: "next-turn" }, channelCtx);
    expect(turns.headers("artifact", event.sessionId)).toEqual({ ...expected, "X-Imajin-Turn": "next-turn" });
  });

  it.each(["agent", "session", "channel", "sender", "cron", "heartbeat", "expired", "clock", "invalid", "clear", "owner"])(
    "does not borrow a channel receipt across %s boundaries", (boundary) => {
      vi.useFakeTimers();
      const turns = new InferenceTurns();
      const channelCtx = { ...ctx, channel: "telegram", senderId: "12345", trigger: "message" };
      turns.receipt("artifact", boundary === "owner" ? "agent:other:main" : ctx.sessionKey,
        "telegram", "12345", boundary === "invalid" ? "did:imajin:human" : "att_123");
      if (boundary === "agent") channelCtx.agentId = "other";
      if (boundary === "session") channelCtx.sessionKey = "agent:artifact:other";
      if (boundary === "channel") channelCtx.channel = "whatsapp";
      if (boundary === "sender") channelCtx.senderId = "67890";
      if (boundary === "cron" || boundary === "heartbeat") channelCtx.trigger = boundary;
      if (boundary === "expired") vi.setSystemTime(Date.now() + 60_000);
      if (boundary === "clock") vi.setSystemTime(Date.now() - 1000);
      if (boundary === "clear") turns.clear();
      turns.input(event, channelCtx);
      expect(turns.headers(channelCtx.agentId, event.sessionId)["X-Imajin-Speaker-Reference"]).toBeUndefined();
    },
  );
});

describe.skipIf(!process.env.OPENCLAW_PINNED_DIST)("published OpenClaw 2026.12.13 attribution seam", () => {
  it("passes the Agent session ID to stream options and exposes the matching host run/session at llm_input", () => {
    const dist = process.env.OPENCLAW_PINNED_DIST!;
    const bundle = (prefix: string) => readFileSync(join(dist,
      readdirSync(dist).find((name) => name.startsWith(prefix) && name.endsWith(".mjs"))!), "utf8");
    const agent = bundle("agent-core-");
    const start = agent.indexOf("createLoopConfig(e={}){");
    const end = agent.indexOf("async processEvents(", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    // Execute the real published option builder, not a copied sessionId resolver.
    const build = runInNewContext(`({${agent.slice(start, end)}}).createLoopConfig`, {
      attachInternalSyncSteeringGetter: (fn: unknown) => fn,
      resolveAgentReasoningOption: () => undefined,
      getInternalToolRepeatPolicy: () => undefined,
      getInternalToolTurnCompletion: () => undefined,
      getInternalBeforeRequest: () => undefined,
      providerToolResultObserver: { copy: () => {} },
    });
    expect(build.call({
      steeringQueue: {}, followUpQueue: {}, mutableState: {}, sessionId: "session-1",
    }).sessionId).toBe("session-1");
    const prompt = bundle("attempt-transcript-helpers-");
    expect(prompt).toContain("runLlmInput({runId:t.runId,sessionId:t.sessionId,");
    expect(bundle("openai-")).toContain("sessionKey:e.sessionKey,sessionId:e.sessionId,");
  });
});
