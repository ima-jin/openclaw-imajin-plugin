import { describe, expect, it } from "vitest";
import { InferenceTurns } from "./inference-turn.js";

const event = { sessionId: "session-1", runId: "turn-1" };
const ctx = { agentId: "artifact", sessionKey: "agent:artifact:main", runId: event.runId, sessionId: event.sessionId };
const expected = { "X-Imajin-Session": ctx.sessionKey, "X-Imajin-Turn": event.runId };

describe("inference turn attribution", () => {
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
      ...expected, "X-Imajin-Speaker-Ref": "message:msg_123",
    });
    turns.input({ ...event, runId: "turn-2" }, ctx);
    expect(turns.headers("artifact", event.sessionId)).toEqual({ ...expected, "X-Imajin-Turn": "turn-2" });
  });

  it.each(["cron", "heartbeat", "other-agent", "invalid-ref", "cron-session"])(
    "emits correlation but no speaker reference for %s", async (kind) => {
      const turns = new InferenceTurns();
      const inputCtx = {
        ...ctx, trigger: kind, sessionKey: kind === "cron-session" ? "agent:artifact:cron:wake" : ctx.sessionKey,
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
      expect(turns.headers("artifact", id)["X-Imajin-Speaker-Ref"]).toBe(`message:msg_${id}`);
    }
    for (let i = 0; i < 2048; i++) turns.input({ sessionId: `s${i}`, runId: `r${i}` }, ctx);
    expect(turns.headers("artifact", "a")).toEqual({});
    expect(turns.headers("artifact", "s2047")["X-Imajin-Turn"]).toBe("r2047");
  });
});
