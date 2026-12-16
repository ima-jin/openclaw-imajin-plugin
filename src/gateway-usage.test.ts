import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RegistrationLifecycle } from "./registration-lifecycle.js";
import { createLoopTracker } from "./loop-tracker.js";
import { deriveLoopId } from "./loop-publisher.js";
import { mapGatewayUsage, type GatewayUsageRow } from "./gateway-usage-mapper.js";
import { createGatewayUsageClient } from "./gateway-usage-client.js";
import { createGatewayUsageOutbox } from "./gateway-usage-outbox.js";
import { registerGatewayUsage } from "./gateway-usage.js";

const did = "did:imajin:gateway";
const at = Date.parse("2026-12-01T12:00:00Z");
const usage = { input: 1000, output: 200, cacheRead: 300, cacheWrite: 100 };
const base = { did, runId: "run-1", turn: "turn-1", loopId: "openclaw.session:abc",
  provider: "anthropic", model: "claude-sonnet-4-5", usage, at };
const row = () => mapGatewayUsage(base)!;
const stopped: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(stopped.splice(0).map((stop) => stop())); vi.useRealTimers(); });

describe("gateway metadata mapper", () => {
  it.each([
    ["anthropic", "claude-sonnet-4-5", 0.006465],
    ["anthropic", "claude-opus-4-5-20251101", 0.010775],
    ["kimi", "kimi-k2.5", 0.00129],
    ["moonshot", "kimi-k2-thinking", 0.001205],
    ["ollama", "qwen3:8b", 0],
  ])("prices %s/%s including cache without credentials or text", (provider, model, cost) => {
    const result = mapGatewayUsage({ ...base, provider, model,
      usage: { ...usage, content: "private prompt", cost: { total: 999 } } })!;
    expect(result.cost_usd).toBe(cost);
    expect(result.quantity).toBe(1600);
    expect(JSON.stringify(result)).not.toMatch(/private prompt|999/);
    expect(result).toMatchObject({ tokens_cache_read: 300, tokens_cache_write: 100, session_id: base.loopId });
  });
  it.each([
    ["imajin", "claude-sonnet-4-5"], ["anthropic", "imajin/claude-sonnet-4-5"],
    ["", "model"], ["anthropic", "model with space"], [null, "model"],
  ])("ignores passthrough or invalid routing %s/%s", (provider, model) => {
    expect(mapGatewayUsage({ ...base, provider, model })).toBeUndefined();
  });
  it("keeps unknown or unmeasured costs unknown, not free", () => {
    expect(mapGatewayUsage({ ...base, model: "future-model" })?.cost_usd).toBeUndefined();
    for (const input of [undefined, -1, NaN, Infinity, 1.5, "1"]) {
      const result = mapGatewayUsage({ ...base, usage: { ...usage, input } });
      expect(result?.cost_usd).toBeUndefined();
      expect(result?.tokens_in).toBeUndefined();
    }
    expect(mapGatewayUsage({ ...base, provider: "kimi" })?.cost_usd).toBeUndefined();
    expect(mapGatewayUsage({ ...base, usage: { ...usage, input: 2_147_483_648 } })?.tokens_in).toBeUndefined();
  });
  it("keeps external ids stable across retries and distinct across turns, agents and runs", () => {
    expect(row().external_id).toBe(row().external_id);
    for (const change of [{ turn: "turn-2" }, { did: "did:imajin:other" }, { runId: "run-2" }]) {
      expect(mapGatewayUsage({ ...base, ...change })?.external_id).not.toBe(row().external_id);
    }
  });
});

function credential(overrides: object = {}, scopes = ["usage:emit"]) {
  const head = Buffer.from(JSON.stringify({ typ: "app-service+jwt", alg: "EdDSA" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    sub: did, azp: did, aud: "imajin:apps", exp: at / 1000 + 600, scope: scopes.join(" "), ...overrides,
  })).toString("base64url");
  return { token: `${head}.${payload}.fixture`, expiresIn: 600, scopes };
}
function client(fetcher: typeof fetch, signal?: AbortSignal) {
  return createGatewayUsageClient({
    nodeUrl: "https://kernel.invalid", signer: { did, signChallenge: vi.fn(async () => "signature-fixture") },
    fetchImpl: fetcher, now: () => at, signal,
  });
}
describe("gateway usage auth and acknowledgements", () => {
  it("uses signed service mint and never cookies; accepts deduplicated acknowledgement", async () => {
    const fetcher = vi.fn(async (url, init) => {
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).has("cookie")).toBe(false);
      if (String(url).endsWith("/service")) {
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({ appDid: did, signature: "signature-fixture" });
        return Response.json(credential());
      }
      expect(JSON.parse(String(init?.body))).toEqual([row()]);
      expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer /);
      return Response.json({ inserted: 0, skipped: 1, rejected: [] }, { status: 202 });
    });
    const send = client(fetcher);
    expect(await send(row())).toBe(true);
    expect(await send(row())).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it.each([
    { sub: "did:imajin:other" }, { azp: "did:imajin:other" }, { aud: "wrong" }, { exp: 0 }, { scope: "" },
  ])("does not send incurred rows with invalid token claims %j", async (claims) => {
    const fetcher = vi.fn(async () => Response.json(credential(claims)));
    expect(await client(fetcher)(row())).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([401, 403, 429, 500])("retains rows on HTTP %s without exposing response bodies", async (status) => {
    const fetcher = vi.fn(async (url) => String(url).endsWith("/service")
      ? Response.json(credential()) : Response.json({ error: "private server detail" }, { status }));
    expect(await client(fetcher)(row())).toBe(false);
  });
  it.each([
    { inserted: 0, skipped: 0, rejected: [{ index: 0 }] },
    { inserted: 0, skipped: 0, rejected: [] }, {}, null,
  ])("does not acknowledge an unsuccessful 202 envelope %j", async (receipt) => {
    const fetcher = vi.fn(async (url) => Response.json(String(url).endsWith("/service") ? credential() : receipt,
      { status: String(url).endsWith("/service") ? 200 : 202 }));
    expect(await client(fetcher)(row())).toBe(false);
  });
  it("rejects missing scopes, cancellation and failed signers without sending usage", async () => {
    const fetcher = vi.fn(async () => Response.json(credential({}, [])));
    expect(await client(fetcher)(row())).toBe(false);
    const aborted = AbortSignal.abort();
    expect(await client(fetcher, aborted)(row())).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("refreshes after a 401 on the next retry, not on a 403", async () => {
    let status = 401;
    const fetcher = vi.fn(async (url) => String(url).endsWith("/service")
      ? Response.json(credential()) : new Response(null, { status }));
    const send = client(fetcher);
    await send(row());
    status = 403;
    await send(row());
    await send(row());
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/service"))).toHaveLength(2);
  });
  it("bounds a hung signer and never sends a credential after shutdown", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn();
    const send = createGatewayUsageClient({
      nodeUrl: "https://kernel.invalid/", signer: { did, signChallenge: () => new Promise(() => {}) },
      signal: controller.signal, fetchImpl: fetcher,
    });
    const pending = send(row());
    controller.abort();
    expect(await pending).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("gateway hooks and durable delivery", () => {
  async function setup(principal?: string) {
    const stateDir = await mkdtemp(join(tmpdir(), "gateway-usage-"));
    const lifecycle = new RegistrationLifecycle();
    const hooks = new Map<string, (...args: any[]) => unknown>();
    const events: any[] = [];
    const tracker = createLoopTracker({ did, emit: (event) => events.push(event) });
    const send = vi.fn(async (_row: GatewayUsageRow) => true);
    const outbox = registerGatewayUsage({
      agentId: "main", nodeUrl: "https://kernel.invalid", signer: { did, signChallenge: async () => "" },
      principal, stateDir, tracker, lifecycle, on: (name, handler) => { hooks.set(name, handler); }, send,
    });
    stopped.push(() => lifecycle.dispose());
    const ctx = { sessionKey: "agent:main:main", agentId: "main" };
    return { stateDir, lifecycle, hooks, events, tracker, send, outbox, ctx };
  }
  it.each([undefined, "did:imajin:business"])("captures each provider call and joins a real loop, acting as %s", async (principal) => {
    const f = await setup(principal);
    f.hooks.get("llm_input")!({ runId: "run-1", sessionId: "session-1" }, f.ctx);
    for (const [i, provider, model] of [[0, "anthropic", "claude-sonnet-4-5"], [1, "kimi", "kimi-k2.5"], [2, "ollama", "qwen3:8b"]] as const) {
      const event = { message: { role: "assistant", provider, model, usage, timestamp: at + i } };
      expect(f.hooks.get("before_message_write")!(event, f.ctx)).toBeUndefined();
      f.hooks.get("before_message_write")!(structuredClone(event), f.ctx);
    }
    f.hooks.get("llm_output")!({ runId: "run-1", usage: { input: 99999 } }, f.ctx);
    await f.outbox.idle();
    expect(f.send).toHaveBeenCalledTimes(3);
    const loopId = deriveLoopId(did, "openclaw.session", "session-1");
    expect(f.events[0].loopId).toBe(loopId);
    for (const [row] of f.send.mock.calls) {
      expect(row.session_id).toBe(loopId);
      expect(row.acting_for).toBe(principal);
    }
  });
  it.each(["agent:main:subagent:child", "agent:main:cron:wake", "agent:main:warp-events:wake"])("joins non-main execution %s", async (key) => {
    const f = await setup();
    if (key.includes(":subagent:")) f.tracker.onSubagentSpawned({ childSessionKey: key, runId: "run-1" });
    else if (key.includes(":cron:")) f.tracker.onCronChanged({ action: "started", jobId: "wake", sessionKey: key, runId: "run-1", runAtMs: at });
    const ctx = { sessionKey: key, agentId: "main" };
    f.hooks.get("llm_input")!({ runId: "run-1", sessionId: "s1" }, ctx);
    f.hooks.get("llm_output")!({ runId: "run-1", provider: "kimi", model: "kimi-k2.5", usage }, ctx);
    await f.outbox.idle();
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0][0].session_id).toBe(f.tracker.lookupSession(key)?.loopId);
  });
  it("ignores other agents, conflicting context, passthrough calls and retired lifecycle", async () => {
    const f = await setup();
    const event = { runId: "run-1", provider: "anthropic", model: "claude-sonnet-4-5", usage };
    for (const ctx of [{ sessionKey: "agent:tenant:main" }, { ...f.ctx, agentId: "tenant" }, {}]) {
      f.hooks.get("llm_output")!(event, ctx);
    }
    f.hooks.get("llm_output")!({ ...event, provider: "imajin" }, f.ctx);
    await f.lifecycle.dispose();
    f.hooks.get("llm_output")!(event, f.ctx);
    await f.outbox.idle();
    expect(f.send).not.toHaveBeenCalled();
  });
  it("never double-attributes imajin per-call or aggregate usage, even with native model IDs", async () => {
    const f = await setup();
    f.hooks.get("llm_input")!({ runId: "turn-1", sessionId: "s1" }, f.ctx);
    const message = { role: "assistant", provider: "imajin", model: "claude-sonnet-4-5", usage };
    f.hooks.get("before_message_write")!({ message }, { ...f.ctx, runId: "turn-1" });
    f.hooks.get("llm_output")!({ ...message, runId: "turn-1", lastAssistant: message }, f.ctx);
    f.hooks.get("llm_input")!({ runId: "turn-2", sessionId: "s1" }, f.ctx);
    f.hooks.get("llm_output")!({ ...message, runId: "turn-2" }, f.ctx);
    await f.outbox.idle();
    expect(f.send).not.toHaveBeenCalled();
  });
  it("buffers offline, replays after restart, retains history and retries within five minutes", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "gateway-outbox-")), "usage.json");
    const send = vi.fn(async () => false);
    const first = createGatewayUsageOutbox({ path, scope: did, send });
    first.enqueue(row());
    await first.idle();
    await first.stop();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    send.mockResolvedValue(true);
    const replay = createGatewayUsageOutbox({ path, scope: did, send });
    stopped.push(() => replay.stop());
    await replay.idle();
    expect(JSON.parse(await readFile(path, "utf8")).acknowledged).toEqual([row().external_id]);
    expect(JSON.parse(await readFile(path, "utf8")).rows).toHaveLength(1);
    replay.enqueue(row());
    await replay.idle();
    expect(send).toHaveBeenCalledTimes(3); // startup + enqueue on first outbox, one replay
  });
  it("never reattributes an old outbox to a replacement identity", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "gateway-outbox-")), "usage.json");
    await writeFile(path, JSON.stringify({ scope: "other", rows: [row()], acknowledged: [] }));
    const send = vi.fn(async () => true);
    const outbox = createGatewayUsageOutbox({ path, scope: did, send });
    stopped.push(() => outbox.stop());
    await outbox.idle();
    expect(send).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(path, "utf8")).scope).toBe("other");
  });
  it("retries offline rows on the 30-second timer without blocking a turn", async () => {
    vi.useFakeTimers();
    const path = join(await mkdtemp(join(tmpdir(), "gateway-outbox-")), "usage.json");
    const send = vi.fn(async () => false);
    const outbox = createGatewayUsageOutbox({ path, scope: did, send });
    stopped.push(() => outbox.stop());
    expect(outbox.enqueue(row())).toBeUndefined();
    await outbox.idle();
    const attempts = send.mock.calls.length;
    send.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(30_000);
    await outbox.idle();
    expect(send).toHaveBeenCalledTimes(attempts + 1);
    expect(JSON.parse(await readFile(path, "utf8")).acknowledged).toContain(row().external_id);
  });
});
