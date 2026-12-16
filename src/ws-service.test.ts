import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFile } from "node:fs/promises";
import {
  ImajinWsService,
  parseFrame,
  isNotificationFrame,
  isAuthFailureFrame,
  isRegisterAlsoRefusalFrame,
  computeRegisterAlsoDelayMs,
  computeReconnectDelayMs,
  AUTH_REFRESH_INTERVAL_MS,
  type NotificationFrame,
  type FrameHandler,
  type ChatMessageFrame,
} from "./ws-service.js";

const NODE_URL = "https://test.imajin.ai";
const KEYPAIR_PATH = "/fake/.jin-identity.json";
const KEYPAIR_JSON = JSON.stringify({
  did: "did:imajin:agent",
  publicKey: "aa".repeat(32),
  privateKey: "11".repeat(32),
});

it("preserves the kernel's composedBy attribution in a typed chat frame", () => {
  const frame: ChatMessageFrame = {
    type: "chat_message", conversationDid: "did:imajin:dm:fixture",
    message: { id: "msg-fixture", fromDid: "did:imajin:controller", composedBy: "did:imajin:members-bot",
      content: { type: "text", text: "/btw hello" }, createdAt: "2026-12-15T12:00:00Z" },
  };
  expect(parseFrame(JSON.stringify(frame))).toEqual(frame);
});

describe("register_also refusal (#197)", () => {
  const denial = { type: "error", message: "Not authorized to register for this DID" };
  const agent = "did:imajin:agent";

  async function fixture(actAs: string | undefined = "did:imajin:org") {
    vi.useFakeTimers();
    const logger = silentLogger();
    const invalidateAuthentication = vi.fn();
    const service = new ImajinWsService({
      nodeUrl: NODE_URL, did: agent, keypairPath: KEYPAIR_PATH, actAs, invalidateAuthentication,
    }, logger);
    await service.start();
    const socket = FakeSocket.instances[0];
    socket.autoPong = true;
    socket.triggerOpen();
    socket.triggerMessage('{"type":"connected"}');
    const registrations = () => socket.sent.map((raw) => JSON.parse(raw))
      .filter((frame) => frame.type === "register_also");
    return { service, socket, logger, invalidateAuthentication, registrations };
  }

  it("classifies the exact kernel wire refusal, not arbitrary auth or log text", () => {
    expect(isRegisterAlsoRefusalFrame(denial)).toBe(true);
    expect(isAuthFailureFrame(denial)).toBe(false);
    for (const frame of [
      { type: "notification", message: denial.message },
      { type: "error", message: "denied register_also (no delegation)" },
      { type: "error", message: "Not authenticated" },
      { type: "error", message: "Authentication failed" },
      { type: "error", message: 403 },
    ]) expect(isRegisterAlsoRefusalFrame(frame)).toBe(false);
    expect(isAuthFailureFrame({ type: "error", message: "Not authenticated" })).toBe(true);
  });

  it.each(["did:imajin:personal", "did:imajin:org"])(
    "retains primary traffic and shows the refused acting target %s without re-auth", async (actAs) => {
      const { service, socket, logger, invalidateAuthentication, registrations } = await fixture(actAs);
      try {
        const handler = vi.fn();
        service.onFrame(handler);
        socket.triggerMessage(JSON.stringify(denial));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(socket.closedWith).toBeNull();
        expect(FakeSocket.instances).toHaveLength(1);
        expect(invalidateAuthentication).not.toHaveBeenCalled();
        expect(global.fetch).toHaveBeenCalledTimes(3); // challenge, verify, WS token, no retry
        expect(registrations()).toEqual([{ type: "register_also", did: actAs }]);
        expect(service.status()).toEqual({
          state: "open", actAs: {
            did: actAs, state: "refused", reason: denial.message, nextRetryAt: expect.any(Number),
          },
        });
        service.status().actAs!.state = "registered";
        expect(service.status().actAs?.state).toBe("refused");
        const notification = {
          type: "notification", id: "primary", scope: "test", title: "Primary still works",
        };
        socket.triggerMessage(JSON.stringify(notification));
        service.send({ type: "notification_ack", id: "primary" });
        expect(handler).toHaveBeenCalledWith(notification);
        expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: "notification_ack", id: "primary" });
        expect(logger.warn).toHaveBeenCalledOnce();
        const warning = logger.warn.mock.calls[0][0];
        expect(warning).toContain(agent);
        expect(warning).toContain(actAs);
        expect(warning).toContain("renew the delegation grant");
        expect(warning).not.toMatch(/sess_abc123|wstok_123|privateKey/);
      } finally { service.stop(); }
    });

  it("backs off on the same socket, deduplicates warnings and resets after a matching ack", async () => {
    const { service, socket, logger, registrations } = await fixture();
    try {
      expect([0, 1, 2, 3, 4, 100].map(computeRegisterAlsoDelayMs))
        .toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
      socket.triggerMessage(JSON.stringify(denial));
      for (const delay of [60_000, 120_000, 240_000, 480_000, 900_000, 900_000]) {
        const count = registrations().length;
        socket.triggerMessage('{"type":"connected"}'); // cannot bypass a refusal window
        socket.triggerMessage(JSON.stringify(denial)); // duplicate is not another attempt
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(registrations()).toHaveLength(count);
        await vi.advanceTimersByTimeAsync(1);
        expect(registrations()).toHaveLength(count + 1);
        socket.triggerMessage(JSON.stringify(denial));
        expect(service.status().actAs?.nextRetryAt).toBeGreaterThan(Date.now());
      }
      expect(logger.warn).toHaveBeenCalledOnce();
      expect(socket.closedWith).toBeNull();
      await vi.advanceTimersByTimeAsync(900_000);
      socket.triggerMessage('{"type":"registered_also","did":"did:imajin:foreign"}');
      expect(service.status().actAs?.state).toBe("refused");
      socket.triggerMessage('{"type":"registered_also","did":"did:imajin:org"}');
      expect(service.status().actAs).toEqual({ did: "did:imajin:org", state: "registered" });
      const recoveredCount = registrations().length;
      await vi.advanceTimersByTimeAsync(900_000);
      expect(registrations()).toHaveLength(recoveredCount);
      // A new connection starts a fresh registration, and a new refusal warns again.
      socket.close(1006);
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(FakeSocket.instances[1]).toBeDefined());
      const second = FakeSocket.instances[1];
      second.triggerOpen();
      second.triggerMessage('{"type":"connected"}');
      second.triggerMessage(JSON.stringify(denial));
      expect(service.status().actAs?.nextRetryAt).toBe(Date.now() + 60_000);
      expect(logger.warn.mock.calls.filter(([message]) => message.includes("actAs"))).toHaveLength(2);
    } finally { service.stop(); }
  });

  it("preserves refusal backoff across network reconnects and cancels timers on stop", async () => {
    const { service, socket, registrations } = await fixture();
    socket.triggerMessage(JSON.stringify(denial));
    socket.close(1006);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(FakeSocket.instances[1]).toBeDefined());
    const second = FakeSocket.instances[1];
    second.autoPong = true;
    second.triggerOpen();
    second.triggerMessage('{"type":"connected"}');
    const sent = () => second.sent.map((raw) => JSON.parse(raw))
      .filter((frame) => frame.type === "register_also");
    expect(sent()).toEqual([]);
    expect(service.status().actAs?.state).toBe("refused");
    await vi.advanceTimersByTimeAsync(service.status().actAs!.nextRetryAt! - Date.now() - 1);
    expect(sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent()).toEqual([{ type: "register_also", did: "did:imajin:org" }]);
    expect(registrations()).toHaveLength(1);
    socket.triggerMessage('{"type":"registered_also","did":"did:imajin:org"}');
    expect(service.status().actAs?.state).toBe("refused"); // stale socket cannot clear refusal
    second.triggerMessage(JSON.stringify(denial));
    service.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(sent()).toHaveLength(1);
  });

  it("does not invent an actAs registration from unsolicited refusal/ack frames", async () => {
    const { service, socket } = await fixture("");
    try {
      socket.triggerMessage(JSON.stringify(denial));
      socket.triggerMessage('{"type":"registered_also","did":"did:imajin:org"}');
      expect(service.status()).toEqual({ state: "open" });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(socket.sent.map((raw) => JSON.parse(raw).type)).not.toContain("register_also");
    } finally { service.stop(); }
  });

  it.each([
    { type: "auth_required" },
    { type: "error", message: "Authentication failed" },
    { type: "error", message: "Not authenticated. Send auth message first." },
  ])("still refreshes and reconnects on genuine auth failure %j during registration", async (frame) => {
    const { service, socket, invalidateAuthentication } = await fixture();
    try {
      socket.triggerMessage(JSON.stringify(frame));
      expect(socket.closedWith).toEqual({ code: 4001, reason: "auth refresh" });
      expect(invalidateAuthentication).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
      expect(FakeSocket.instances).toHaveLength(2);
      expect(global.fetch).toHaveBeenCalledTimes(6);
      expect(service.status().actAs?.state).toBe("unregistered");
    } finally { service.stop(); }
  });
});

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));

// The `ws` package is a real dependency, so an unmocked dynamic `import("ws")`
// would construct a real socket that tries to reach the network. Forcing it to
// fail exercises the native-WebSocket fallback deterministically — the exact
// path the auth handshake bug lived in (see ws-service.ts's connect()).
vi.mock("ws", () => {
  throw new Error("ws not available in this sandbox");
});

function silentLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

class FakeSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeSocket[] = [];

  readyState = 0;
  autoPong = false;
  sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  private listeners: Record<string, Array<(evt: any) => void>> = {};

  constructor(
    public url: string,
    public opts?: { headers?: Record<string, string> },
  ) {
    FakeSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (evt: any) => void): void {
    (this.listeners[type] ??= []).push(cb);
  }

  send(data: string): void {
    this.sent.push(data);
    if (this.autoPong && JSON.parse(data).type === "ping") {
      queueMicrotask(() => this.triggerMessage('{"type":"pong"}'));
    }
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.closedWith = { code, reason };
    this.emit("close", { code: code ?? 1000, reason: reason ?? "" });
  }

  emit(type: string, evt: unknown): void {
    for (const cb of this.listeners[type] ?? []) cb(evt);
  }

  triggerOpen(): void {
    this.readyState = FakeSocket.OPEN;
    this.emit("open", {});
  }

  triggerMessage(data: string): void {
    this.emit("message", { data });
  }
}

function mockFetchRoutes(overrides: Record<string, () => Response | Promise<Response>> = {}) {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const key = `${method} ${new URL(url).pathname}`;

    if (overrides[key]) return overrides[key]();
    if (key === "POST /auth/api/login/challenge") {
      return jsonResponse({ challengeId: "chal_1", challenge: "deadbeef" });
    }
    if (key === "POST /auth/api/login/verify") {
      return jsonResponse(
        { did: "did:imajin:agent" },
        { "set-cookie": "imajin_session=sess_abc123; Path=/; HttpOnly" },
      );
    }
    if (key === "GET /chat/api/ws-token") {
      return jsonResponse({ token: "wstok_123" });
    }
    throw new Error(`unhandled fetch: ${key}`);
  });
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: new Headers(headers),
  } as unknown as Response;
}

beforeEach(() => {
  FakeSocket.instances = [];
  (global as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
  global.fetch = mockFetchRoutes() as unknown as typeof fetch;
  // `afterEach`'s `vi.restoreAllMocks()` clears any `mockResolvedValue` set on
  // this `vi.fn()` (it has no "real" implementation to restore to), so it has
  // to be re-armed before every test rather than once in the `vi.mock` factory.
  vi.mocked(readFile).mockResolvedValue(KEYPAIR_JSON);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("parseFrame", () => {
  it("parses a well-formed JSON object frame", () => {
    expect(parseFrame('{"type":"notification","id":"ntf_1"}')).toEqual({
      type: "notification",
      id: "ntf_1",
    });
  });

  it("returns null for heartbeat and empty frames", () => {
    expect(parseFrame("pong")).toBeNull();
    expect(parseFrame("")).toBeNull();
  });

  it("returns null for invalid JSON and values without a string type", () => {
    expect(parseFrame("{not-json")).toBeNull();
    expect(parseFrame("42")).toBeNull();
    expect(parseFrame("null")).toBeNull();
    expect(parseFrame('{"id":"x"}')).toBeNull();
    expect(parseFrame('{"type":123}')).toBeNull();
  });
});

describe("isNotificationFrame", () => {
  const base: NotificationFrame = {
    type: "notification",
    id: "ntf_1",
    scope: "warp.run.completed",
    title: "Run SUCCEEDED",
    body: "Nightly build succeeded",
    data: { runId: "run_1", state: "SUCCEEDED" },
    createdAt: "2026-08-31T00:00:00.000Z",
  };

  it("accepts a well-formed notification frame, including a null body", () => {
    expect(isNotificationFrame(base)).toBe(true);
    expect(isNotificationFrame({ ...base, body: null })).toBe(true);
  });

  it("rejects frames missing id, scope, or title", () => {
    const { id: _id, ...noId } = base;
    expect(isNotificationFrame(noId as unknown as NotificationFrame)).toBe(false);
    expect(isNotificationFrame({ ...base, scope: undefined } as unknown as NotificationFrame)).toBe(
      false,
    );
    expect(isNotificationFrame({ ...base, title: 5 } as unknown as NotificationFrame)).toBe(false);
  });

  it("rejects non-notification frames", () => {
    expect(isNotificationFrame({ type: "chat_message" } as any)).toBe(false);
  });
});

describe("isAuthFailureFrame", () => {
  it("recognizes the kernel's auth_required and auth error frames", () => {
    expect(isAuthFailureFrame({ type: "auth_required" })).toBe(true);
    expect(isAuthFailureFrame({ type: "error", message: "Authentication failed" })).toBe(true);
  });

  it("ignores unrelated error and data frames", () => {
    expect(isAuthFailureFrame({ type: "error", message: "Invalid message" })).toBe(false);
    expect(isAuthFailureFrame({ type: "connected" })).toBe(false);
    expect(isAuthFailureFrame({ type: "notification" })).toBe(false);
  });
});

describe("computeReconnectDelayMs", () => {
  it("reports socket lifecycle from held state without extra authentication", async () => {
    vi.useFakeTimers();
    const authenticate = vi.fn(async () => `session=${crypto.randomUUID()}`);
    const service = new ImajinWsService({ nodeUrl: NODE_URL, authenticate }, silentLogger());
    expect(service.status()).toEqual({ state: "idle" });
    expect(authenticate).not.toHaveBeenCalled();
    await service.start();
    expect(service.status()).toEqual({ state: "connecting" });
    const socket = FakeSocket.instances[0];
    socket.triggerOpen();
    expect(service.status()).toEqual({ state: "open" });
    socket.close(1006);
    expect(service.status()).toEqual({ state: "reconnecting" });
    service.stop();
    expect(service.status()).toEqual({ state: "stopped" });
    expect(authenticate).toHaveBeenCalledOnce();
  });
  it("SecretRef-backed sockets reuse and invalidate their own supplied session without reading a key file (#136)", async () => {
    vi.useFakeTimers();
    vi.mocked(readFile).mockClear();
    const authenticate = vi.fn(async () => "session=opaque-test-session");
    const invalidateAuthentication = vi.fn();
    const service = new ImajinWsService({
      nodeUrl: NODE_URL, did: "did:imajin:tenant", authenticate, invalidateAuthentication,
    }, silentLogger());
    try {
      await service.start();
      const socket = FakeSocket.instances[0];
      socket.triggerOpen();
      socket.triggerMessage(JSON.stringify({ type: "connected" }));
      socket.triggerMessage(JSON.stringify({ type: "auth_required" }));
      expect(invalidateAuthentication).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(authenticate).toHaveBeenCalledTimes(2);
      expect(readFile).not.toHaveBeenCalled();
    } finally {
      service.stop();
    }
  });
  it("doubles from the base delay on each attempt", () => {
    expect(computeReconnectDelayMs(0)).toBe(2_000);
    expect(computeReconnectDelayMs(1)).toBe(4_000);
    expect(computeReconnectDelayMs(2)).toBe(8_000);
    expect(computeReconnectDelayMs(3)).toBe(16_000);
  });

  it("caps at the max reconnect delay", () => {
    expect(computeReconnectDelayMs(10)).toBe(60_000);
    expect(computeReconnectDelayMs(100)).toBe(60_000);
  });
});

describe("ImajinWsService native WebSocket auth", () => {
  it("fetches a ws-token with the session cookie and sends the token, never the raw cookie", async () => {
    vi.useFakeTimers();
    const service = new ImajinWsService(
      { nodeUrl: NODE_URL, did: "did:imajin:agent", keypairPath: KEYPAIR_PATH },
      silentLogger(),
    );

    await service.start();

    const socket = FakeSocket.instances[0];
    expect(socket).toBeDefined();
    socket.triggerOpen();
    const authMsg = JSON.parse(socket.sent[0]);
    expect(authMsg).toEqual({ type: "auth", token: "wstok_123" });
    expect(authMsg.cookie).toBeUndefined();
    service.stop();
  });

  it("never authenticates by echoing the raw session cookie back over the socket", async () => {
    vi.useFakeTimers();
    const service = new ImajinWsService({ nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH }, silentLogger());
    await service.start();

    const socket = FakeSocket.instances[0];
    socket.triggerOpen();
    expect(socket.sent.some((m) => m.includes("sess_abc123"))).toBe(false);
    service.stop();
  });
});

describe("ImajinWsService frame routing", () => {
  async function startedService(logger = silentLogger()) {
    const service = new ImajinWsService({ nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH }, logger);
    // Inject a fake socket and exercise the private dispatch method through a
    // narrow test-only structural cast; the service's public onFrame contract
    // is the behavior under test, not the transport constructor.
    const serviceInternal = service as unknown as {
      dispatchFrame: (frame: unknown) => void;
    };
    return { service, serviceInternal, logger };
  }

  it("delivers a well-formed notification frame to registered handlers", async () => {
    const { service, serviceInternal } = await startedService();
    const handler: FrameHandler = vi.fn();
    service.onFrame(handler);
    const frame: NotificationFrame = {
      type: "notification",
      id: "ntf_1",
      scope: "warp.run.completed",
      title: "Run SUCCEEDED",
      body: "Nightly build succeeded",
      data: { runId: "run_1" },
      createdAt: "2026-08-31T00:00:00.000Z",
    };

    serviceInternal.dispatchFrame(frame);
    expect(handler).toHaveBeenCalledWith(frame);
  });

  it("drops a malformed notification without invoking handlers or crashing", async () => {
    const { service, serviceInternal, logger } = await startedService();
    const handler: FrameHandler = vi.fn();
    service.onFrame(handler);

    expect(() => serviceInternal.dispatchFrame({ type: "notification", id: "ntf_1" })).not.toThrow();
    expect(handler).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("dropped malformed notification"));
  });

  it("passes unknown frame types through for graceful log-and-ignore by the caller", async () => {
    const { service, serviceInternal } = await startedService();
    const handler: FrameHandler = vi.fn();
    service.onFrame(handler);
    const chatFrame = { type: "chat_message", conversationDid: "did:imajin:dm:1" };

    serviceInternal.dispatchFrame(chatFrame);
    expect(handler).toHaveBeenCalledWith(chatFrame);
  });

  it("isolates handler exceptions so they never crash the socket", async () => {
    const { service, serviceInternal, logger } = await startedService();
    service.onFrame(() => {
      throw new Error("boom");
    });

    expect(() =>
      serviceInternal.dispatchFrame({
        type: "notification",
        id: "ntf_1",
        scope: "s",
        title: "t",
      }),
    ).not.toThrow();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("frame handler error"));
  });
});

describe("ImajinWsService.send", () => {
  it("sends a JSON-serialized frame when the socket is open", () => {
    const service = new ImajinWsService({ nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH }, silentLogger());
    const socket = new FakeSocket("wss://test.imajin.ai/chat/ws");
    socket.readyState = FakeSocket.OPEN;
    (service as unknown as { ws: WebSocket }).ws = socket as unknown as WebSocket;

    service.send({ type: "openclaw.approval.requested", requestId: "appr_1" });

    expect(socket.sent).toEqual([JSON.stringify({ type: "openclaw.approval.requested", requestId: "appr_1" })]);
  });

  it("drops the frame and logs a warning when there is no open socket", () => {
    const logger = silentLogger();
    const service = new ImajinWsService({ nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH }, logger);

    service.send({ type: "openclaw.approval.requested" });

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("dropped outbound frame"));
  });
});

describe("ImajinWsService.onConnected (#53)", () => {
  it("registers principal notifications only after auth-ok and repeats on reconnect (#68)", async () => {
    vi.useFakeTimers();
    const principal = "did:imajin:ryan";
    const service = new ImajinWsService({
      nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH, actAs: principal,
    }, silentLogger());
    await service.start();
    const first = FakeSocket.instances[0];
    first.triggerOpen();
    expect(first.sent.map((raw) => JSON.parse(raw).type)).not.toContain("register_also");
    first.triggerMessage(JSON.stringify({ type: "auth_required" }));
    expect(first.closedWith).toBeNull(); // initial native token-auth prompt, not rejection
    first.triggerMessage(JSON.stringify({ type: "connected" }));
    expect(first.sent.map((raw) => JSON.parse(raw))).toContainEqual({ type: "register_also", did: principal });
    first.close(1006, "network");
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(FakeSocket.instances[1]).toBeDefined());
    const second = FakeSocket.instances[1];
    second.triggerOpen();
    expect(second.sent.map((raw) => JSON.parse(raw).type)).not.toContain("register_also");
    second.triggerMessage(JSON.stringify({ type: "connected" }));
    expect(second.sent.map((raw) => JSON.parse(raw))).toContainEqual({ type: "register_also", did: principal });
    service.stop();
  });
  it("treats an auth prompt after auth-ok as a real failure", async () => {
    vi.useFakeTimers();
    const service = new ImajinWsService({ nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH }, silentLogger());
    await service.start();
    const socket = FakeSocket.instances[0];
    socket.triggerOpen();
    socket.triggerMessage(JSON.stringify({ type: "connected" }));
    socket.triggerMessage(JSON.stringify({ type: "auth_required" }));
    expect(socket.closedWith?.code).toBe(4001);
    service.stop();
  });

  it("fires only on the kernel's `connected` frame, not on socket open or other frames", async () => {
    vi.useFakeTimers();
    const service = new ImajinWsService({ nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH }, silentLogger());
    const onConnected = vi.fn();
    service.onConnected(onConnected);
    await service.start();

    const socket = FakeSocket.instances[0];
    socket.triggerOpen();
    expect(onConnected).not.toHaveBeenCalled();
    socket.triggerMessage(JSON.stringify({ type: "pong_ish" }));
    expect(onConnected).not.toHaveBeenCalled();

    socket.triggerMessage(JSON.stringify({ type: "connected" }));
    expect(onConnected).toHaveBeenCalledTimes(1);
    service.stop();
  });

  it("fires again after a reconnect (every connect, not just the first)", async () => {
    vi.useFakeTimers();
    const service = new ImajinWsService({ nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH }, silentLogger());
    const onConnected = vi.fn();
    service.onConnected(onConnected);
    await service.start();

    const first = FakeSocket.instances[0];
    first.triggerOpen();
    first.triggerMessage(JSON.stringify({ type: "connected" }));
    expect(onConnected).toHaveBeenCalledTimes(1);

    first.close(1006, "network");
    await vi.advanceTimersByTimeAsync(2_000);
    // connect() is async (cookie reuse, dynamic `ws` import failure, ws-token fetch).
    await vi.waitFor(() => expect(FakeSocket.instances[1]).toBeDefined());
    const second = FakeSocket.instances[1];
    second.triggerOpen();
    second.triggerMessage(JSON.stringify({ type: "connected" }));

    expect(onConnected).toHaveBeenCalledTimes(2);
    service.stop();
  });

  it("isolates a throwing or rejecting handler: it is logged and later handlers still run", async () => {
    vi.useFakeTimers();
    const logger = silentLogger();
    const service = new ImajinWsService({ nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH }, logger);
    const survivor = vi.fn();
    service.onConnected(() => {
      throw new Error("sync boom");
    });
    service.onConnected(async () => {
      throw new Error("async boom");
    });
    service.onConnected(survivor);
    await service.start();

    const socket = FakeSocket.instances[0];
    socket.triggerOpen();
    expect(() => socket.triggerMessage(JSON.stringify({ type: "connected" }))).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);

    expect(survivor).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("connected handler error"));
    expect(logger.error).toHaveBeenCalledTimes(2);
    service.stop();
  });
});

describe("ImajinWsService reconnect and shutdown", () => {
  it("uses increasing delays when reconnects repeatedly fail", () => {
    vi.useFakeTimers();
    const logger = silentLogger();
    const service = new ImajinWsService({ nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH }, logger);
    const serviceInternal = service as unknown as {
      reconnectAttempt: number;
      scheduleReconnect: () => void;
    };

    serviceInternal.scheduleReconnect();
    serviceInternal.scheduleReconnect();
    expect(logger.info).toHaveBeenCalledWith("reconnecting in 2000ms (attempt 1)");
    expect(logger.info).toHaveBeenCalledWith("reconnecting in 4000ms (attempt 2)");
    service.stop();
  });

  it("stop cancels pending reconnect and auth-refresh timers", () => {
    vi.useFakeTimers();
    const service = new ImajinWsService({ nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH }, silentLogger());
    const serviceInternal = service as unknown as {
      scheduleReconnect: () => void;
      scheduleAuthRefresh: () => void;
    };
    serviceInternal.scheduleReconnect();
    serviceInternal.scheduleAuthRefresh();

    service.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("auth refresh clears the cookie and closes the live socket", async () => {
    vi.useFakeTimers();
    const service = new ImajinWsService({ nodeUrl: NODE_URL, keypairPath: KEYPAIR_PATH }, silentLogger());
    const socket = new FakeSocket("wss://test.imajin.ai/chat/ws");
    socket.readyState = FakeSocket.OPEN;
    const serviceInternal = service as unknown as {
      ws: WebSocket;
      sessionCookie: string;
      scheduleAuthRefresh: () => void;
    };
    serviceInternal.ws = socket as unknown as WebSocket;
    serviceInternal.sessionCookie = "imajin_session=old";
    serviceInternal.scheduleAuthRefresh();

    await vi.advanceTimersByTimeAsync(AUTH_REFRESH_INTERVAL_MS);
    expect(serviceInternal.sessionCookie).toBeNull();
    expect(socket.closedWith).toEqual({ code: 4000, reason: "auth refresh" });
    service.stop();
  });
});
