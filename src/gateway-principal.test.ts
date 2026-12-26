import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import * as ed from "@noble/ed25519";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { registerAgentPlugin } from "./agent-plugin.js";
import { publicKeyDid, type AgentIdentityConfig } from "./agent-identities.js";
import { ImajinClient } from "./client.js";
import { ApprovalBridge, canonicalize, verifyMessage } from "./approval-bridge.js";
import { APPROVALS_STATE_FILENAME } from "./approvals-state.js";
import { APPROVALS_CURSOR_FILENAME } from "./approvals-catchup.js";
import { buildSessionCommandBody, signSessionCommandBody, SESSION_COMMAND_TYPES } from "./session-commands.js";
import { beginRegistration } from "./registration-lifecycle.js";
import * as approvals from "./gateway-approvals-bridge.js";
import type { WsServiceConfig } from "./ws-service.js";
import type { SystemAgentApprovalRequestRecord } from "./sources/system-agent.js";
import { deriveLoopId } from "./loop-publisher.js";
import { deriveStepId } from "./horizon/model.js";
import type { HorizonWakeAdapter } from "./wake-bridge.js";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(), system: vi.fn(), exec: vi.fn(), loopback: vi.fn(),
  horizons: [] as Array<HorizonWakeAdapter | undefined>,
  sockets: [] as Array<{
    config: WsServiceConfig; frame?: (frame: any) => void; connected?: () => Promise<void>;
    send: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>;
  }>,
}));
vi.mock("openclaw/plugin-sdk/secret-ref-runtime", () => ({ resolveSecretRefValues: mocks.resolve }));
vi.mock("./sources/system-agent.js", async (original) => ({
  ...await original<object>(), createLiveGatewayApprovalsClient: mocks.system,
}));
vi.mock("./sources/gateway-exec.js", async (original) => ({
  ...await original<object>(), createLiveGatewayExecConnection: mocks.exec,
}));
vi.mock("./session-command-gateway.js", async (original) => ({
  ...await original<object>(), createLoopbackSessionGateway: mocks.loopback,
}));
vi.mock("./imajin-provider.js", async (original) => ({
  ...await original<object>(),
  registerImajinProvider: () => ({
    channelLinkHandler: () => vi.fn(),
    clearAuth: vi.fn(),
    peekAgentCache: () => ({}),
    baseUrl: "http://proxy.invalid", cache: {}, discovery: {},
    startDiscovery: () => ({ stop: vi.fn() }),
  }),
}));
vi.mock("./notification-injector.js", () => ({
  WAKE_RUNTIME_HOOKS: [],
  createNotificationInjector: (_api: unknown, _config: unknown, deps: { horizon?: HorizonWakeAdapter }) => {
    mocks.horizons.push(deps.horizon);
    return { inject: vi.fn(), dispose: vi.fn(), reportWake: vi.fn(), runtimeHooks: {} };
  },
}));
vi.mock("./reach-events.js", () => ({
  isReachFrame: () => false,
  createReachEventHandler: () => ({ dispose: vi.fn() }),
}));
vi.mock("./ws-service.js", async (original) => ({
  ...await original<object>(),
  ImajinWsService: class {
    socket: (typeof mocks.sockets)[number];
    constructor(config: WsServiceConfig) {
      this.socket = { config, send: vi.fn(), stop: vi.fn() };
      mocks.sockets.push(this.socket);
    }
    start = vi.fn(async () => {});
    stop() { this.socket.stop(); }
    send(frame: unknown) { this.socket.send(frame); }
    onFrame(handler: (frame: any) => void) { this.socket.frame = handler; }
    onConnected(handler: () => Promise<void>) {
      const previous = this.socket.connected;
      this.socket.connected = async () => { await previous?.(); await handler(); };
    }
  },
}));

async function key() {
  const privateKey = ed.utils.randomPrivateKey();
  const publicKey = Buffer.from(await ed.getPublicKeyAsync(privateKey)).toString("hex");
  return { did: publicKeyDid(publicKey), publicKey, privateKey: Buffer.from(privateKey).toString("hex") };
}

function systemConnection() {
  const expiresAtMs = Date.now() + 60_000;
  return {
    start: vi.fn(async () => {}), stop: vi.fn(),
    client: {
      list: vi.fn(async (): Promise<SystemAgentApprovalRequestRecord[]> => []),
      get: vi.fn(async () => ({
        status: "pending", expiresAtMs, presentation: { proposalHash: "revision" },
      })),
      resolve: vi.fn(async () => ({ applied: true })), onRequested: vi.fn(),
    },
  };
}

describe("map-mode gateway principal (#139)", () => {
  let main: Awaited<ReturnType<typeof key>>;
  let tenant: Awaited<ReturnType<typeof key>>;
  let kernel: Awaited<ReturnType<typeof key>>;
  let agents: Record<string, AgentIdentityConfig>;
  let dir: string;
  let system: ReturnType<typeof systemConnection>;
  let gateway: { send: ReturnType<typeof vi.fn>; spawn: ReturnType<typeof vi.fn>; resolveApproval: ReturnType<typeof vi.fn> };
  let wire: Array<{ path: string; body: any; headers: Record<string, string> }>;
  let bridgeStart: MockInstance<typeof approvals.startGatewayApprovalsBridge>;
  let caughtUp: object[];

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(ImajinClient.prototype, "listIncomingConnectionRequests").mockResolvedValue([]);
    mocks.sockets.length = 0;
    mocks.horizons.length = 0;
    for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
    [main, tenant, kernel] = await Promise.all([key(), key(), key()]);
    dir = await mkdtemp(join(tmpdir(), "gateway-principal-"));
    agents = Object.fromEntries(([["main", main], ["tenant", tenant]] as const).map(([id, identity]) => [id, {
      did: identity.did, actAs: "did:imajin:operator",
      keypair: { source: id === "main" ? "store" : "exec", provider: "sealed", id },
      wsNotifications: { stateDir: dir },
    }]));
    mocks.resolve.mockImplementation(async ([ref]) => new Map([["ref", ref.id === "main" ? main : tenant]]));
    system = systemConnection();
    mocks.system.mockResolvedValue(system);
    gateway = {
      send: vi.fn(async () => ({ runId: "run" })),
      spawn: vi.fn(async () => ({ sessionKey: "agent:main:child" })),
      resolveApproval: vi.fn(async () => ({ applied: true, kind: "exec" })),
    };
    mocks.loopback.mockReturnValue({ gateway, start: vi.fn(async () => {}), dispose: vi.fn() });
    vi.spyOn(ImajinClient.prototype, "getServiceOf").mockResolvedValue(["did:imajin:operator"]);
    vi.spyOn(ImajinClient.prototype, "getIdentity").mockResolvedValue({
      did: "did:imajin:operator", scope: "actor", subtype: "human", publicKey: kernel.publicKey,
    });
    wire = [];
    caughtUp = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      wire.push({ path, body, headers: init?.headers as Record<string, string> });
      if (path.endsWith("/challenge")) return Response.json({ challengeId: body.did, challenge: "challenge" });
      if (path.endsWith("/verify")) {
        const identity = body.challengeId === main.did ? main : tenant;
        expect(await ed.verifyAsync(Buffer.from(body.signature, "hex"), new TextEncoder().encode("challenge"),
          Buffer.from(identity.publicKey, "hex"))).toBe(true);
        return Response.json({}, { headers: { "set-cookie": `session=${identity.did}` } });
      }
      if (path.endsWith("/token/service")) {
        const identity = body.appDid === main.did ? main : tenant;
        expect(await ed.verifyAsync(Buffer.from(body.signature, "hex"),
          new TextEncoder().encode(`${body.appDid}:${body.nonce}:${body.timestamp}`),
          Buffer.from(identity.publicKey, "hex"))).toBe(true);
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
        return Response.json({ token: `${encode({ typ: "app-service+jwt", alg: "EdDSA" })}.${encode({
          azp: body.appDid, sub: body.appDid, aud: "imajin:apps", scope: "notify:send", exp: Date.now() / 1000 + 600,
        })}.fixture`, expiresIn: 600, scopes: ["notify:send"] });
      }
      const cursor = new URL(url).searchParams.get("cursor") ?? "0";
      const events = cursor === "0" ? caughtUp : [];
      return Response.json({ events, nextCursor: caughtUp.length ? "1" : "0", entitledEventTypes: ["operator.approval.decided"] });
    }));
    bridgeStart = vi.spyOn(approvals, "startGatewayApprovalsBridge");
  });
  afterEach(async () => {
    await beginRegistration().dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("pins main for send/spawn and rejects an unexpected tenant spawn result without registering its loop", async () => {
    await ready(register());
    mocks.sockets[0].frame?.(await command("session.send", { sessionKey: "agent:main:main", message: "test" }));
    await vi.waitFor(() => expect(mocks.sockets[0].send).toHaveBeenCalledTimes(1));
    expect(gateway.send).toHaveBeenCalledWith(expect.objectContaining({ agentId: "main" }));
    mocks.sockets[0].frame?.(await command("session.spawn", { task: "test" }));
    await vi.waitFor(() => expect(mocks.sockets[0].send).toHaveBeenCalledTimes(2));
    expect(gateway.spawn).toHaveBeenCalledWith(expect.objectContaining({ agentId: "main" }));
    expect(mocks.sockets[0].send.mock.calls[1][0].type).toBe("loop.session.spawn.completed");
    gateway.spawn.mockResolvedValueOnce({ sessionKey: "agent:tenant:child" });
    mocks.sockets[0].frame?.(await command("session.spawn", { task: "test" }));
    await vi.waitFor(() => expect(mocks.sockets[0].send).toHaveBeenCalledTimes(3));
    const failure = mocks.sockets[0].send.mock.calls[2][0].attestation.payload;
    expect(failure.reason).toBe("loop_target_mismatch");
    expect(failure.childLoopId).toBeUndefined();
  });

  it.each([
    ["main", "live"], ["tenant", "live"], ["main", "catch-up"], ["tenant", "catch-up"],
  ])("attributes %s exec approvals on %s without granting tenant operator authority", async (agentId, transport) => {
    const requester = agentId === "main" ? main : tenant;
    agents.tenant.actAs = "did:imajin:tenant-principal";
    const record = {
      id: "native-exec", createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000,
      request: { command: "test", host: "gateway", cwd: "/workspace", agentId, sessionKey: `agent:${agentId}:main` },
    };
    const exec = {
      start: vi.fn(async () => {}), stop: vi.fn(),
      client: {
        list: vi.fn(async () => [record]), resolve: vi.fn(async () => ({ applied: true })),
        onRequested: vi.fn(), onFinished: vi.fn(),
      },
    };
    mocks.exec.mockResolvedValue(exec);
    const registration = register({
      approvals: { enabled: true, operatorDid: "did:imajin:operator", sources: ["gateway-exec"],
        requireOperatorCountersignature: true, notifyWebhookSecret: randomUUID() },
    });
    await registration.start();
    await vi.waitFor(() => expect(wire.some((row) => row.body?.scope === "operator.approval.requested")).toBe(true));
    const sent = wire.find((row) => row.body?.scope === "operator.approval.requested")!;
    const data = sent.body.data;
    expect(data.signerDid).toBe(requester.did);
    expect(data.detail.requestedBy).toBe(requester.did);
    expect(sent.headers["X-Acting-As"]).toBe(agents[agentId].actAs);
    expect(sent.headers["X-Webhook-Secret"]).toBeUndefined();
    const mint = wire.find((row) => row.path.endsWith("/token/service"))!;
    expect(mint.body.appDid).toBe(requester.did);
    const { signature, signerDid: _did, contentHash: _hash, ...digest } = data;
    expect(await ed.verifyAsync(Buffer.from(signature, "hex"), new TextEncoder().encode(canonicalize(digest)),
      Buffer.from(requester.publicKey, "hex"))).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("[imajin-approvals-bridge]"));
    expect(mocks.sockets[1].send).not.toHaveBeenCalled();
    const decidedAt = new Date().toISOString();
    const signedFields = { contentHash: data.contentHash.slice("sha256:".length), decision: "approve", decidedAt };
    const operatorSignature = { keyId: kernel.publicKey, alg: "ed25519", sig: Buffer.from(await ed.signAsync(
      new TextEncoder().encode(canonicalize(signedFields)), Buffer.from(kernel.privateKey, "hex"),
    )).toString("hex") };
    const decision = {
      type: "bus_event", eventType: "operator.approval.decided", issuer: "did:imajin:operator",
      subject: "did:imajin:operator", scope: "operator",
      payload: { proposalId: record.id, decidedBy: "did:imajin:operator", decision: "approve",
        decidedAt, contentHash: data.contentHash, operatorSignature },
    };
    mocks.sockets[1].frame?.(decision);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(exec.client.resolve).not.toHaveBeenCalled();
    if (transport === "live") mocks.sockets[0].frame?.(decision);
    else {
      caughtUp = [{ ...decision, id: "exec-decision", cursor: "1" }];
      await mocks.sockets[1].connected?.();
      expect(exec.client.resolve).not.toHaveBeenCalled();
      await mocks.sockets[0].connected?.();
    }
    await vi.waitFor(() => expect(exec.client.resolve).toHaveBeenCalledOnce());
    expect(exec.client.resolve).toHaveBeenCalledWith(record.id, "allow-once");
    // Replayed decisions cannot execute twice on either ingress.
    mocks.sockets[0].frame?.(decision);
    await mocks.sockets[0].connected?.();
    expect(exec.client.resolve).toHaveBeenCalledOnce();
    expect(wire.filter(row => row.path.includes("catchup")).every(row =>
      row.headers["X-Agent-DID"] === main.did && row.headers["X-Acting-As"] === undefined)).toBe(true);
    const cursorFile = JSON.parse(await readFile(join(dir, "main", APPROVALS_CURSOR_FILENAME), "utf8").catch(() => "{}"));
    if (transport === "catch-up") expect(cursorFile).toMatchObject({ agentDid: main.did, cursor: "1" });
    await registration.stop();
    expect(exec.stop).toHaveBeenCalledOnce();
  });

  it.each(["main", "tenant"])("binds a live %s approval only when an existing tracker proves ownership", async (agentId) => {
    const record = {
      id: "bound-exec", createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000,
      request: { command: "test", agentId, sessionKey: `agent:${agentId}:main` },
    };
    let pending = false;
    const exec = {
      start: vi.fn(async () => {}), stop: vi.fn(),
      client: {
        list: vi.fn(async () => pending ? [record] : []), resolve: vi.fn(async () => ({ applied: true })),
        onRequested: vi.fn(), onFinished: vi.fn(),
      },
    };
    mocks.exec.mockResolvedValue(exec);
    const registration = register({
      approvals: { enabled: true, operatorDid: "did:imajin:operator", sources: ["gateway-exec"] },
      attestation: { enabled: false },
    });
    await registration.start();
    await vi.waitFor(() => expect(exec.client.onRequested).toHaveBeenCalled());
    await registration.emit("session_start", { sessionId: "main-native" }, { agentId: "main", sessionKey: "agent:main:main" });
    // Tenant publishing remains intentionally disabled under #154's ruling.
    await registration.emit("session_start", { sessionId: "tenant-native" }, { agentId: "tenant", sessionKey: "agent:tenant:main" });
    pending = true;
    exec.client.onRequested.mock.calls[0][0](record);
    await vi.waitFor(() => expect(wire.some(row => row.body?.scope === "operator.approval.requested")).toBe(true));
    if (agentId === "main") {
      await vi.waitFor(() => expect(mocks.sockets[0].send).toHaveBeenCalledOnce());
      const { type, attestation } = mocks.sockets[0].send.mock.calls[0][0];
      expect(type).toBe("loop.approval.bound");
      expect(attestation.payload).toMatchObject({
        agentDid: main.did, loopId: deriveLoopId(main.did, "openclaw.session", "main-native"),
        approvalId: record.id,
      });
      expect(await verifyMessage(attestation, main.publicKey)).toBe(true);
      await mocks.sockets[0].connected?.();
      expect(mocks.sockets[0].send).toHaveBeenCalledTimes(2);
    } else {
      await mocks.sockets[0].connected?.();
      expect(mocks.sockets[0].send).not.toHaveBeenCalled();
    }
    expect(mocks.sockets[1].send).not.toHaveBeenCalled();
    await registration.stop();
  });

  function register(overrides: Record<string, unknown> = {}) {
    const services: any[] = [];
    const hooks = new Map<string, Array<(...args: any[]) => unknown>>();
    const config = {
      nodeUrl: "https://kernel.invalid", agents, gatewayAgent: "main",
      approvals: { enabled: true, operatorDid: "did:imajin:operator", sources: ["system-agent"],
        notifyWebhookSecret: randomUUID() },
      sessionCommands: { enabled: true, kernelPublicKeyHex: kernel.publicKey },
      ...overrides,
    };
    const registration = registerAgentPlugin({
      registrationMode: "full", config: {}, registerProvider: vi.fn(), registerTool: vi.fn(),
      on: (name: string, handler: (...args: any[]) => unknown) => {
        hooks.set(name, [...hooks.get(name) ?? [], handler]);
      },
      registerService: (service: any) => services.push(service),
    }, config);
    return {
      ...registration, start: () => services[0].start(), stop: () => services[0].stop(),
      emit: (hook: string, event: object, ctx?: object) =>
        Promise.all((hooks.get(hook) ?? []).map(handler => handler(event, ctx))),
    };
  }

  function publishes() {
    return wire.filter(row => row.path === "/api/loops" || row.path === "/auth/api/attestations");
  }

  async function verifyPublished() {
    for (const row of publishes()) {
      const { body, headers } = row;
      expect(headers.Cookie).toBe(`session=${main.did}`);
      expect(headers.Authorization).toBeUndefined();
      const isLoop = row.path === "/api/loops";
      expect(isLoop ? body.publisherDid : body.issuer_did).toBe(main.did);
      const signed = isLoop ? { type: body.type, payload: body.payload } : {
        subject_did: body.subject_did, type: body.type, context_id: body.context_id,
        context_type: body.context_type, payload: body.payload, issued_at: body.issued_at,
      };
      const signature = Buffer.from(isLoop ? body.signature.sig : body.signature, "hex");
      const message = new TextEncoder().encode(canonicalize(signed));
      expect(await ed.verifyAsync(signature, message, Buffer.from(main.publicKey, "hex"))).toBe(true);
      expect(await ed.verifyAsync(signature, message, Buffer.from(tenant.publicKey, "hex"))).toBe(false);
    }
  }

  it("publishes gateway sessions, subagents, cron and zero-cost usage with the existing sealed client", async () => {
    const registration = register({ approvals: undefined, sessionCommands: undefined });
    await registration.start();
    const ctx = { agentId: "main", sessionKey: "agent:main:main" };
    await registration.emit("session_start", { sessionId: "session", sessionKey: "agent:tenant:spoof" }, ctx);
    await registration.emit("agent_end", {
      sessionKey: "agent:tenant:spoof", messages: [{ role: "assistant", usage: { input: 0 } }],
    }, ctx);
    const child = { childSessionKey: "agent:main:subagent:child", requesterSessionKey: ctx.sessionKey };
    await registration.emit("subagent_spawned", { childSessionKey: "agent:tenant:spoof" }, child);
    await registration.emit("subagent_progress", { phase: "started" }, child);
    await registration.emit("subagent_ended", { targetSessionKey: "agent:tenant:spoof", outcome: "ok" }, child);
    await registration.emit("cron_changed", { action: "started", jobId: "owned", runAtMs: 1 }, ctx);
    await registration.emit("cron_changed", { action: "finished", jobId: "owned", status: "ok" }, ctx);
    await registration.emit("session_end", { sessionId: "session" }, ctx);
    await vi.waitFor(() => expect(publishes()).toHaveLength(9));
    const usage = publishes().find(row => row.body.type === "agent.turn.usage")!.body;
    expect(usage.subject_did).toBe(main.did);
    expect(usage.context_id).toBe(ctx.sessionKey);
    expect(usage.payload.cost.total).toBe(0);
    expect(usage.payload.usage.input).toBe(0);
    expect(JSON.stringify(publishes())).not.toContain("agent:tenant:spoof");
    expect(mocks.resolve).toHaveBeenCalledTimes(2);
    await verifyPublished();
  });

  it.each([
    undefined, {}, { agentId: "main" }, { sessionKey: "agent:tenant:main" },
    { sessionKey: "agent:mainish:main" }, { sessionKey: "agent:main:" },
    { agentId: "tenant", sessionKey: "agent:main:main" },
    { childSessionKey: "agent:tenant:subagent:child", requesterSessionKey: "agent:main:main" },
    { childSessionKey: "agent:main:subagent:child", requesterSessionKey: "agent:tenant:main" },
    { childSessionKey: "agent:main:subagent:child", sessionKey: "agent:tenant:main" },
  ])("refuses missing, tenant or conflicting trusted publishing context %#", async (ctx) => {
    const registration = register({ approvals: undefined, sessionCommands: undefined });
    await registration.start();
    for (const hook of ["session_start", "agent_end", "session_end", "subagent_spawned",
      "subagent_progress", "subagent_ended", "cron_changed", "cron_reconciled"]) {
      await registration.emit(hook, {
        sessionKey: "agent:main:main", sessionId: "spoof", childSessionKey: "agent:main:subagent:spoof",
        targetSessionKey: "agent:main:subagent:spoof", action: "started", jobId: "spoof",
      }, ctx);
    }
    expect(publishes()).toEqual([]);
  });

  it.each([undefined, "absent", "invalid-signer"])("publishing stays off without a resolved gateway: %s", async (gatewayAgent) => {
    if (gatewayAgent === "invalid-signer") mocks.resolve.mockRejectedValueOnce(new Error(randomUUID()));
    const registration = register({
      gatewayAgent: gatewayAgent === "invalid-signer" ? "main" : gatewayAgent,
      did: main.did, keypairPath: "/must-not-read",
      attestation: { enabled: true, serviceUrl: "https://must-not-call.invalid", internalApiKey: randomUUID() },
      horizon: { enabled: true, loopId: "spoof", filePath: "/must-not-read" },
    });
    await registration.start();
    for (const hook of ["session_start", "agent_end"]) {
      await registration.emit(hook, { sessionId: "session" }, { sessionKey: "agent:main:main" });
    }
    expect(registration.getGatewayIdentity()).toBeUndefined();
    expect(publishes()).toEqual([]);
  });

  it("uses only the explicitly selected gateway, even when it is not named main", async () => {
    const registration = register({ gatewayAgent: "tenant", approvals: undefined, sessionCommands: undefined });
    await registration.start();
    await registration.emit("session_start", { sessionId: "main" }, { sessionKey: "agent:main:main" });
    await registration.emit("agent_end", {}, { sessionKey: "agent:main:main" });
    expect(publishes()).toEqual([]);
    await registration.emit("session_start", { sessionId: "selected" }, { sessionKey: "agent:tenant:main" });
    await registration.emit("agent_end", {}, { sessionKey: "agent:tenant:main" });
    await vi.waitFor(() => expect(publishes()).toHaveLength(3));
    for (const { body, headers } of publishes()) {
      expect(body.publisherDid ?? body.issuer_did).toBe(tenant.did);
      expect(headers.Cookie).toBe(`session=${tenant.did}`);
    }
  });

  it.each(["loops", "usage"])("respects the independent %s opt-out", async (feature) => {
    const registration = register({
      approvals: undefined, sessionCommands: undefined,
      loops: { enabled: feature !== "loops" }, attestation: { enabled: feature !== "usage" },
    });
    await registration.start();
    const ctx = { sessionKey: "agent:main:main" };
    await registration.emit("session_start", { sessionId: "session" }, ctx);
    await registration.emit("agent_end", {}, ctx);
    await vi.waitFor(() => expect(publishes()).toHaveLength(feature === "loops" ? 1 : 2));
    expect(publishes().every(row => feature === "loops"
      ? row.body.type === "agent.turn.usage" : row.body.type.startsWith("loop."))).toBe(true);
  });

  it("respects publisher opt-outs and drops late hooks after stop", async () => {
    const registration = register({
      approvals: undefined, sessionCommands: undefined,
      loops: { enabled: false }, attestation: { enabled: false },
    });
    await registration.start();
    const ctx = { sessionKey: "agent:main:main" };
    await registration.emit("session_start", {}, ctx);
    await registration.emit("agent_end", {}, ctx);
    expect(publishes()).toEqual([]);
    await registration.stop();
    await registration.emit("agent_end", {}, ctx);
    expect(publishes()).toEqual([]);
  });

  it("does not attribute global cron snapshots or tenant orphan jobs to the gateway", async () => {
    const registration = register({ approvals: undefined, sessionCommands: undefined, attestation: { enabled: false } });
    await registration.start();
    const list = vi.fn(async () => [{ id: "tenant-job", state: { runningAtMs: 10 } }]);
    await registration.emit("cron_reconciled", { reason: "startup" }, { getCron: () => ({ list }) });
    expect(list).not.toHaveBeenCalled();
    await registration.emit("cron_reconciled", { reason: "startup" }, {
      sessionKey: "agent:main:cron:owned", getCron: () => ({ list }),
    });
    expect(list).toHaveBeenCalledOnce();
    expect(publishes()).toEqual([]);
  });

  it.each([true, false])("warns once only when horizon is enabled (%s) but loops are disabled", async (enabled) => {
    const registration = register({
      approvals: undefined, sessionCommands: undefined, loops: { enabled: false },
      attestation: { enabled: false },
      horizon: { enabled, loopId: "unbound", filePath: join(dir, "must-not-read.json") },
    });
    await registration.start();
    const warning = "[imajin-horizon] disabled: horizon requires loop lifecycle tracking";
    const ctx = { sessionKey: "agent:main:main" };
    await registration.emit("session_start", { sessionId: "first" }, ctx);
    await registration.emit("session_start", { sessionId: "second" }, ctx);
    const warnings = vi.mocked(console.warn).mock.calls.filter(([message]) => message === warning);
    expect(warnings).toEqual(enabled ? [[warning]] : []);
    expect(publishes()).toEqual([]);
  });

  async function horizonConfig() {
    const filePath = join(dir, "gateway-horizon.json");
    await writeFile(filePath, JSON.stringify({
      depthTarget: 1,
      items: [{ id: "140", title: "Gateway publishing", zone: "head", refs: ["#140"], addedAt: new Date().toISOString() }],
    }));
    return {
      enabled: true, repository: "ima-jin/openclaw-imajin-plugin", filePath,
      loopId: deriveLoopId(main.did, "openclaw.session", "session"),
    };
  }

  it("binds horizon to a trusted gateway-owned loop, signs with main and stops on replacement", async () => {
    const registration = register({ approvals: undefined, sessionCommands: undefined, horizon: await horizonConfig() });
    await registration.start();
    await registration.emit("session_start", { sessionId: "session" }, { sessionKey: "agent:tenant:main" });
    expect(publishes()).toEqual([]);
    await registration.emit("session_start", { sessionId: "session" }, { sessionKey: "agent:main:main" });
    await vi.waitFor(() => expect(publishes().some(row => row.body.type === "step.queued")).toBe(true));
    await verifyPublished();
    await vi.waitFor(async () => {
      const files = await readFile(join(dir, "main", "horizon-sync",
        (await import("./horizon/model.js")).digest([
          "https://kernel.invalid", deriveLoopId(main.did, "openclaw.session", "session"), main.did, "did:imajin:operator",
        ]) + ".json"), "utf8");
      expect(JSON.parse(files).steps).toHaveProperty(
        publishes().find(row => row.body.type === "step.queued")!.body.payload.stepId,
      );
    });
    await register({ gatewayAgent: undefined }).start();
    const count = publishes().length;
    await registration.emit("agent_end", {}, { sessionKey: "agent:main:main" });
    expect(publishes()).toHaveLength(count);
  });

  it.each(["personal", "org"])("readback is gateway-only and uses its %s principal after trusted loop binding", async acting => {
    if (acting === "personal") agents.main.actAs = main.did;
    const principal = agents.main.actAs!;
    const config = await horizonConfig();
    const stepId = deriveStepId(config.loopId, main.did, "140");
    const acquiredAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 900_000).toISOString();
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method !== "GET" || !String(url).includes("/api/loops/")) return originalFetch(url, init);
      const headers = init.headers as Record<string, string>;
      expect(headers.Cookie).toBe(`session=${main.did}`);
      expect(headers["X-Acting-As"]).toBe(acting === "org" ? principal : undefined);
      return Response.json({
        loop: { loopId: config.loopId, principal },
        horizon: { steps: [{
          stepId, publisher: main.did, state: "claimed", zone: "head",
          claim: { leaseId: `step:${stepId}`, holderDid: tenant.did,
            acquiredAt, expiresAt },
        }] },
      });
    });
    const registration = register({ approvals: undefined, sessionCommands: undefined, horizon: config });
    await registration.start();
    expect(mocks.horizons[0]).toBeDefined();
    expect(mocks.horizons[1]).toBeUndefined();
    await expect(mocks.horizons[0]!.readOpenItems({ runIds: [] })).rejects.toThrow("Gateway horizon unavailable");
    await registration.emit("session_start", { sessionId: "session" }, { sessionKey: "agent:tenant:main" });
    await expect(mocks.horizons[0]!.readOpenItems({ runIds: [] })).rejects.toThrow("Gateway horizon unavailable");
    await registration.emit("session_start", { sessionId: "session" }, { sessionKey: "agent:main:main" });
    await vi.waitFor(async () => expect((await mocks.horizons[0]!.readOpenItems({ runIds: [] }))[0])
      .toMatchObject({ runId: stepId, claimedBy: tenant.did, kernelState: "claimed" }));
    await registration.stop();
    await expect(mocks.horizons[0]!.readOpenItems({ runIds: [] })).rejects.toThrow("Gateway horizon unavailable");
  });

  it.each(["wrong-loop", "missing-file", "disabled"])("horizon refuses %s configuration", async (failure) => {
    const horizon = await horizonConfig();
    if (failure === "wrong-loop") horizon.loopId = "unowned-loop";
    if (failure === "missing-file") horizon.filePath = "";
    if (failure === "disabled") horizon.enabled = false;
    const registration = register({
      approvals: undefined, sessionCommands: undefined, horizon, attestation: { enabled: false },
    });
    await registration.start();
    await registration.emit("session_start", { sessionId: "session" }, { sessionKey: "agent:main:main" });
    await vi.waitFor(() => expect(publishes()).toHaveLength(1));
    expect(publishes().some(row => row.body.type.startsWith("step."))).toBe(false);
  });

  async function ready(registration: ReturnType<typeof register>) {
    await registration.start();
    await vi.waitFor(() => expect(system.client.onRequested).toHaveBeenCalled());
    await mocks.sockets[0].connected?.();
  }

  async function command(type: string, payload: object, overrides: Record<string, unknown> = {}) {
    const frame: any = {
      type, commandId: randomUUID(), to: main.did, principal: "did:imajin:operator", issuer: kernel.did,
      issuedAt: new Date().toISOString(), payload, ...overrides,
    };
    frame.signature = await signSessionCommandBody(buildSessionCommandBody(frame), kernel.privateKey);
    frame.countersignature = frame.signature;
    return frame;
  }

  it.each(["live", "catch-up"])("resolves an approval only through main via %s, signs its digest and scopes durable state", async (transport) => {
    const registration = register({ did: tenant.did, keypairPath: "/must-not-read", actAs: tenant.did });
    expect(registration.getGatewayIdentity()).toBeUndefined();
    await ready(registration);
    const identity = registration.getGatewayIdentity()!;
    expect(identity.agentId).toBe("main");
    expect(identity.config.did).toBe(main.did);
    const deps = bridgeStart.mock.calls[0][2];
    expect(deps.identityClient).toBe(identity.client);
    expect(deps.kernelHttp).toBe(identity.client);
    expect(deps.signer).toBe(identity.signer);
    expect(deps.keypairPath).toBeUndefined();
    expect(deps.stateDir).toBe(join(dir, "main"));
    const preflights = wire.filter((row) => row.path.includes("catchup"));
    expect(preflights.length).toBeGreaterThan(0);
    expect(preflights.every((row) => row.headers["X-Agent-DID"] === main.did)).toBe(true);
    const snapshot = await system.client.get();
    const record: SystemAgentApprovalRequestRecord = {
      id: "proposal", createdAtMs: Date.now(), expiresAtMs: snapshot.expiresAtMs,
      request: { title: "Restart", description: "Restart", command: "restart", proposalHash: "revision", allowedDecisions: ["allow-once", "deny"] },
    };
    system.client.list.mockResolvedValue([record]);
    system.client.onRequested.mock.calls[0][0](record);
    await vi.waitFor(() => expect(wire.some((row) => row.body?.scope === "operator.approval.requested")).toBe(true));
    const data = wire.find((row) => row.body?.scope === "operator.approval.requested")!.body.data;
    const { signature, signerDid, contentHash: _hash, ...digest } = data;
    expect(signerDid).toBe(main.did);
    expect(await ed.verifyAsync(Buffer.from(signature, "hex"), new TextEncoder().encode(canonicalize(digest)),
      Buffer.from(main.publicKey, "hex"))).toBe(true);
    const decision = {
      type: "bus_event", eventType: "operator.approval.decided",
      issuer: "did:imajin:operator", subject: main.did, scope: "operator",
      payload: { proposalId: "proposal", decidedBy: "did:imajin:operator", decision: "approve", contentHash: data.contentHash },
    };
    mocks.sockets[1].frame?.(decision);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(system.client.resolve).not.toHaveBeenCalled();
    if (transport === "live") mocks.sockets[0].frame?.(decision);
    else {
      caughtUp = [{
        ...decision, id: "event-1", cursor: "1", correlationId: null,
        occurredAt: new Date().toISOString(), grantId: "grant",
      }];
      // Tenant reconnects reconcile only their own requests, never gateway approvals.
      const beforeTenantReconnect = wire.filter((row) => row.path.includes("catchup")).length;
      await mocks.sockets[1].connected?.();
      expect(wire.filter((row) => row.path.includes("catchup"))).toHaveLength(beforeTenantReconnect);
      await mocks.sockets[0].connected?.();
    }
    await vi.waitFor(() => expect(system.client.resolve).toHaveBeenCalledOnce());
    await vi.waitFor(async () => {
      const state = JSON.parse(await readFile(join(dir, "main", APPROVALS_STATE_FILENAME), "utf8"));
      expect(state.agentDid).toBe(main.did);
      expect(state.outcomes.proposal).toBe("applied");
    });
    if (transport === "catch-up") {
      const cursor = JSON.parse(await readFile(join(dir, "main", APPROVALS_CURSOR_FILENAME), "utf8"));
      expect(cursor.agentDid).toBe(main.did);
      expect(cursor.cursor).toBe("1");
    }
    expect(mocks.sockets[1].send).not.toHaveBeenCalled();
    await registration.stop();
    expect(registration.getGatewayIdentity()).toBeUndefined();
  });

  it("ignores every command/approval frame on tenant sockets, including main-addressed valid commands", async () => {
    const handler = vi.spyOn(ApprovalBridge.prototype, "handleFrame");
    await ready(register({ approvalBridge: { pinnedApproverPublicKeyHex: kernel.publicKey } }));
    for (const type of [...SESSION_COMMAND_TYPES, "approval.decision", "bus_event"]) {
      mocks.sockets[1].frame?.(await command(type, { sessionKey: "agent:main:main", message: "test" }));
    }
    expect(gateway.send).not.toHaveBeenCalled();
    expect(gateway.resolveApproval).not.toHaveBeenCalled();
    expect(mocks.sockets[0].send).not.toHaveBeenCalled();
    expect(mocks.sockets[1].send).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("executes a verified session command on main and cryptographically attests only on main's socket", async () => {
    await ready(register());
    mocks.sockets[0].frame?.(await command("session.approve", { approvalId: "native", kind: "exec" }));
    await vi.waitFor(() => expect(mocks.sockets[0].send).toHaveBeenCalledOnce());
    expect(gateway.resolveApproval).toHaveBeenCalledWith({ id: "native", kind: "exec", decision: "allow-once" });
    const result = mocks.sockets[0].send.mock.calls[0][0];
    expect(result).toMatchObject({ type: "loop.session.approve.completed", attestation: { from: main.did } });
    expect(await verifyMessage(result.attestation, main.publicKey)).toBe(true);
    expect(await verifyMessage(result.attestation, tenant.publicKey)).toBe(false);
    expect(mocks.sockets[1].send).not.toHaveBeenCalled();
  });

  it.each([undefined, { enabled: false, kernelPublicKeyHex: "unused" }, { enabled: true }])(
    "does not accept session commands without explicit opt-in and a kernel pin %#", async (sessionCommands) => {
      await ready(register({ sessionCommands }));
      mocks.sockets[0].frame?.(await command("session.approve", { approvalId: "native" }));
      expect(mocks.loopback).not.toHaveBeenCalled();
      expect(gateway.resolveApproval).not.toHaveBeenCalled();
      expect(mocks.sockets[0].send).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["missing nodeUrl", { nodeUrl: undefined }],
    ["missing nodeUrl", { nodeUrl: "" }],
    ["missing or invalid agents", { agents: undefined }],
    ["missing or invalid agents", { agents: null }],
    ["missing or invalid agents", { agents: [] }],
    ["missing or invalid agents", { agents: "private invalid configuration" }],
  ])("reports %s without blaming gatewayAgent %#", async (cause, overrides) => {
    const registration = register(overrides);
    await registration.start();
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      `[imajin-plugin] ${cause}; approvals and session commands disabled`,
    );
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.sockets).toHaveLength(0);
    expect(bridgeStart).not.toHaveBeenCalled();
    expect(mocks.loopback).not.toHaveBeenCalled();
    expect(registration.getGatewayIdentity()).toBeUndefined();
  });

  it.each([undefined, "", "absent", " main", "__proto__", 1, null])(
    "missing or invalid gatewayAgent disables both features without legacy fallback %#", async (gatewayAgent) => {
      const registration = register({ gatewayAgent, did: main.did, keypairPath: "/must-not-read" });
      await registration.start();
      expect(bridgeStart).not.toHaveBeenCalled();
      expect(mocks.loopback).not.toHaveBeenCalled();
      expect(registration.getGatewayIdentity()).toBeUndefined();
      expect(vi.mocked(console.warn).mock.calls).toEqual([
        ["[imajin-plugin] Duplicate top-level identity fields: did, keypairPath; "
          + "the agents map wins; top-level identity fields are ignored for runtime authority. "
          + "Configure per-agent settings under agents.<id>."],
        ["[imajin-plugin] missing or unresolvable gatewayAgent; approvals and session commands disabled"],
      ]);
      for (const socket of mocks.sockets) {
        socket.frame?.(await command("session.approve", { approvalId: "native" }));
        expect(socket.send).not.toHaveBeenCalled();
      }
      expect(gateway.resolveApproval).not.toHaveBeenCalled();
    },
  );

  it.each(["unresolved", "invalid", "duplicate-did", "duplicate-ref"])("fails closed for %s gateway identity", async (failure) => {
    if (failure === "unresolved") mocks.resolve.mockRejectedValueOnce(new Error("provider detail must remain private"));
    if (failure === "invalid") agents.main.keypair = { source: "file", provider: "sealed", id: "main" } as any;
    if (failure === "duplicate-did") agents.tenant.did = main.did;
    if (failure === "duplicate-ref") agents.tenant.keypair = agents.main.keypair;
    const registration = register({ did: main.did, keypairPath: "/must-not-read" });
    await registration.start();
    expect(registration.getGatewayIdentity()).toBeUndefined();
    expect(bridgeStart).not.toHaveBeenCalled();
    expect(mocks.loopback).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith("[imajin-plugin] missing or unresolvable gatewayAgent; approvals and session commands disabled");
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).not.toContain("provider detail");
  });

  it.each([
    ["session.send", { sessionKey: "agent:tenant:main", message: "test" }],
    ["session.send", { sessionKey: "agent:main:main", agentId: "tenant", message: "test" }],
    ["session.spawn", { task: "test", agentId: "tenant" }],
    ["session.spawn", { task: "test", parentSessionKey: "agent:tenant:main" }],
  ])("refuses tenant activity addressed to main: %s %#", async (type, payload) => {
    await ready(register());
    mocks.sockets[0].frame?.(await command(type as string, payload as object));
    await vi.waitFor(() => expect(mocks.sockets[0].send).toHaveBeenCalledOnce());
    expect(mocks.sockets[0].send.mock.calls[0][0].attestation.payload.reason).toBe("loop_target_mismatch");
    expect(gateway.send).not.toHaveBeenCalled();
    expect(gateway.spawn).not.toHaveBeenCalled();
  });

  it("still rejects a wrong kernel signer and a tenant-addressed command delivered to main", async () => {
    await ready(register());
    const wrong = await command("session.approve", { approvalId: "bad" });
    wrong.signature = await signSessionCommandBody(buildSessionCommandBody(wrong), tenant.privateKey);
    mocks.sockets[0].frame?.(wrong);
    await vi.waitFor(() => expect(mocks.sockets[0].send).toHaveBeenCalledTimes(1));
    expect(mocks.sockets[0].send.mock.calls[0][0].attestation.payload.reason).toBe("invalid_signature");
    mocks.sockets[0].frame?.(await command("session.approve", { approvalId: "bad" }, { to: tenant.did }));
    await vi.waitFor(() => expect(mocks.sockets[0].send).toHaveBeenCalledTimes(2));
    expect(mocks.sockets[0].send.mock.calls[1][0].attestation.payload.reason).toBe("misaddressed");
    expect(gateway.resolveApproval).not.toHaveBeenCalled();
  });

  it("exposes an exec-backed gateway signer, selects only the named entry and retires it on replacement", async () => {
    const registration = register({ gatewayAgent: "tenant", approvals: undefined, sessionCommands: undefined });
    await registration.start();
    expect(registration.getGatewayIdentity()?.config.did).toBe(tenant.did);
    expect(registration.getGatewayIdentity()?.ws).toBeDefined();
    await register({ gatewayAgent: undefined }).start();
    expect(registration.getGatewayIdentity()).toBeUndefined();
    mocks.sockets[1].frame?.({ type: "session.approve" });
    expect(gateway.resolveApproval).not.toHaveBeenCalled();
  });

  it("declares gateway selection and command settings in the manifest and documents rollout/identity boundaries", async () => {
    const manifest = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    const selection = manifest.configSchema.properties.gatewayAgent;
    expect(selection.type).toBe("string");
    const pattern = new RegExp(selection.pattern);
    expect(pattern.test("main")).toBe(true);
    for (const invalid of ["", "Main", "../main", " main", "a".repeat(65)]) expect(pattern.test(invalid)).toBe(false);
    expect(manifest.configSchema.properties.sessionCommands.additionalProperties).toBe(false);
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    for (const required of ['gatewayAgent: "main"', "map mode is mandatory", "never a fallback", "sealed"]) {
      expect(readme.toLowerCase()).toContain(required.toLowerCase());
    }
  });
});
