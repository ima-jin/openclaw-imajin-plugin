import { afterEach, describe, expect, it, vi } from "vitest";
import { createControllerLookup, createControllerStatusLookup, CONTROLLER_LOOKUP_TIMEOUT_MS } from "./agent-controllers.js";
import { ImajinClient } from "./client.js";

const AGENT = "did:imajin:agent";
const HUMAN = "did:imajin:controller";
function fixture() {
  const client = { requestRaw: vi.fn<ImajinClient["requestRaw"]>() };
  const warn = vi.fn();
  const lookup = createControllerLookup(client, warn);
  return { client, warn, lookup };
}
function response(body: unknown, status = 200) {
  return { status, contentType: "application/json", text: JSON.stringify(body) };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("live agent controllers", () => {
  it("distinguishes a verified non-controller from an unavailable lookup for chat routing", async () => {
    const f = fixture();
    const lookup = createControllerStatusLookup(f.client, f.warn);
    f.client.requestRaw.mockResolvedValueOnce(response({ controller: false, via: null }))
      .mockResolvedValueOnce(response({}, 500))
      .mockResolvedValueOnce(response({ controller: "true" }))
      .mockRejectedValueOnce(new Error("private transport detail"));
    expect(await lookup(AGENT, HUMAN)).toBe(false);
    expect(await lookup(AGENT, HUMAN)).toBeUndefined();
    expect(await lookup(AGENT, HUMAN)).toBeUndefined();
    expect(await lookup(AGENT, HUMAN)).toBeUndefined();
  });
  it.each(["owner", "employee", "org_owner", "org_admin", "runtime_operate"])("accepts the kernel's %s controller", async (via) => {
    const f = fixture();
    f.client.requestRaw.mockResolvedValue(response({ controller: true, via }));
    expect(await f.lookup(AGENT, HUMAN)).toBe(true);
    expect(f.client.requestRaw).toHaveBeenCalledWith(
      `/auth/api/agents/${encodeURIComponent(AGENT)}/controllers/${encodeURIComponent(HUMAN)}`,
      { method: "GET", onBehalfOf: "self", redirect: "error", signal: expect.any(AbortSignal) },
    );
    expect(f.warn).not.toHaveBeenCalled();
  });

  it("does not cache authority: revocation is observed on the next lookup", async () => {
    const f = fixture();
    f.client.requestRaw.mockResolvedValueOnce(response({ controller: true, via: "runtime_operate" }))
      .mockResolvedValueOnce(response({ controller: false, via: null }));
    expect(await f.lookup(AGENT, HUMAN)).toBe(true);
    expect(await f.lookup(AGENT, HUMAN)).toBe(false);
    expect(f.client.requestRaw).toHaveBeenCalledTimes(2);
  });

  it.each([403, 404, 401, 500, 302])("denies HTTP %s and logs a safe reason only once", async (status) => {
    const f = fixture();
    f.client.requestRaw.mockResolvedValue({ status, contentType: "text/plain", text: "private response detail" });
    expect(await f.lookup(AGENT, HUMAN)).toBe(false);
    expect(await f.lookup(AGENT, "did:imajin:another")).toBe(false);
    expect(f.warn).toHaveBeenCalledOnce();
    expect(f.warn).toHaveBeenCalledWith(expect.stringContaining(status === 403 ? "forbidden" : status === 404 ? "not_found" : "http_error"));
    expect(JSON.stringify(f.warn.mock.calls)).not.toContain("private");
  });

  it.each([
    null, [], {}, true, false, { controller: "true", via: "owner" },
    { controller: "false" }, { controller: 1 }, { controller: null },
  ])("denies malformed controller responses %#", async (body) => {
    const f = fixture();
    f.client.requestRaw.mockResolvedValue(response(body));
    expect(await f.lookup(AGENT, HUMAN)).toBe(false);
    expect(f.warn).toHaveBeenCalledWith("[imajin-chat] controller lookup denied: invalid_response");
  });

  it.each(["future_controller", null, undefined, 42, { private: "metadata" }])(
    "honors controller true with unknown via %# and logs once without raw metadata", async (via) => {
      const f = fixture();
      f.client.requestRaw.mockResolvedValue(response({ controller: true, via }));
      expect(await f.lookup(AGENT, HUMAN)).toBe(true);
      expect(await f.lookup(AGENT, HUMAN)).toBe(true);
      expect(f.warn).toHaveBeenCalledOnce();
      expect(f.warn).toHaveBeenCalledWith("[imajin-chat] controller lookup: unknown via; honoring kernel controller boolean");
      expect(JSON.stringify(f.warn.mock.calls)).not.toContain("metadata");
    },
  );

  it.each(["owner", "employee", "future_controller", undefined])(
    "never authorizes controller false even when via is %s", async (via) => {
      const f = fixture();
      f.client.requestRaw.mockResolvedValue(response({ controller: false, via }));
      expect(await f.lookup(AGENT, HUMAN)).toBe(false);
      expect(f.warn).toHaveBeenCalledWith("[imajin-chat] controller lookup denied: not_controller");
    },
  );

  it("denies malformed JSON without exposing it", async () => {
    const f = fixture();
    f.client.requestRaw.mockResolvedValue({ status: 200, contentType: "text/plain", text: "private invalid JSON" });
    expect(await f.lookup(AGENT, HUMAN)).toBe(false);
    expect(f.warn).toHaveBeenCalledWith("[imajin-chat] controller lookup denied: invalid_response");
  });

  it("denies a plain member and logs that reason once across messages", async () => {
    const f = fixture();
    f.client.requestRaw.mockResolvedValue(response({ controller: false, via: null }));
    expect(await f.lookup(AGENT, HUMAN)).toBe(false);
    expect(await f.lookup(AGENT, HUMAN)).toBe(false);
    expect(f.warn).toHaveBeenCalledOnce();
    expect(f.warn).toHaveBeenCalledWith("[imajin-chat] controller lookup denied: not_controller");
  });

  it("fails closed for network errors without logging raw diagnostics", async () => {
    const f = fixture();
    f.client.requestRaw.mockRejectedValue(new Error("private transport detail"));
    expect(await f.lookup(AGENT, HUMAN)).toBe(false);
    expect(await f.lookup(AGENT, HUMAN)).toBe(false);
    expect(f.warn).toHaveBeenCalledOnce();
    expect(f.warn).toHaveBeenCalledWith("[imajin-chat] controller lookup denied: unavailable");
  });

  it("bounds the entire lookup to 3 seconds even if the transport ignores abort", async () => {
    vi.useFakeTimers();
    const f = fixture();
    let finish!: (value: Awaited<ReturnType<ImajinClient["requestRaw"]>>) => void;
    f.client.requestRaw.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = f.lookup(AGENT, HUMAN);
    await vi.advanceTimersByTimeAsync(CONTROLLER_LOOKUP_TIMEOUT_MS - 1);
    const signal = f.client.requestRaw.mock.calls[0][1]!.signal!;
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(f.warn).toHaveBeenCalledOnce();
    expect(f.warn).toHaveBeenCalledWith("[imajin-chat] controller lookup denied: timeout");
    finish(response({ controller: true, via: "owner" }));
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([["invalid", HUMAN], [AGENT, "invalid"]])("denies malformed route DIDs %s / %s", async (agent, did) => {
    const f = fixture();
    expect(await f.lookup(agent, did)).toBe(false);
    expect(f.client.requestRaw).not.toHaveBeenCalled();
    expect(f.warn).toHaveBeenCalledWith("[imajin-chat] controller lookup denied: invalid_did");
  });

  it("calls as the agent's challenge-response session without x-acting-as", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/challenge")) return Response.json({
        challengeId: "fixture", challenge: "fixture-challenge", expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
      if (path.endsWith("/verify")) return Response.json({}, { headers: { "set-cookie": "session=fixture-agent" } });
      return Response.json({ controller: true, via: "org_admin" });
    });
    vi.stubGlobal("fetch", fetcher);
    const client = new ImajinClient({
      nodeUrl: "https://kernel.invalid", did: AGENT, actAs: "did:imajin:org",
      signer: { did: AGENT, signChallenge: async () => "fixture-signature" },
    });
    expect(await createControllerLookup(client)(AGENT, HUMAN)).toBe(true);
    const [url, init] = fetcher.mock.calls.at(-1)!;
    expect(String(url)).toContain(`/agents/${encodeURIComponent(AGENT)}/controllers/${encodeURIComponent(HUMAN)}`);
    const headers = new Headers(init?.headers);
    expect(headers.get("cookie")).toBe("session=fixture-agent");
    expect(headers.get("x-agent-did")).toBe(AGENT);
    expect(headers.has("x-acting-as")).toBe(false);
    expect(headers.has("x-acting-for")).toBe(false);
  });
});
