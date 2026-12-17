import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImajinClient } from "./client.js";
import { AgentIdentities } from "./agent-identities.js";
import { registerWakeSealCli, sealWakeHook, writeWakeStore } from "./wake-seal.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), resolve: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("openclaw/plugin-sdk/secret-ref-runtime", () => ({ resolveSecretRefValues: mocks.resolve }));
const did = "did:imajin:agent";
const purpose = `openclaw-wake:${did}`;
const ref = { source: "store", provider: "default", id: "WAKE_TEST" } as const;
const template = "${WAKE_TEST}";
// Inert sentinel, never a usable credential.
const value = "inert-wake-delivery-sentinel";
const failure = "Wake hook sealing failed; inspect the purpose-bound grant and sealed store without printing credentials";
const grant = { grantId: "grant/1", purpose, status: "active", expiresAt: null, consumedAt: null };
const response = (body: unknown, status = 200) => ({ status, contentType: "application/json", text: JSON.stringify(body) });
const delivery = () => ({ ok: true, purpose, value });
const stageFailure = (stage: string) => `${failure}; [imajin-wake] failed at: ${stage}`;
const invalidTokens = [
  { name: "missing gateway token", hooksToken: undefined },
  { name: "null gateway token", hooksToken: null },
  { name: "object gateway ref unsupported by core", hooksToken: ref },
  { name: "non-store gateway ref", hooksToken: { ...ref, source: "env" } },
  { name: "mismatched template ID", hooksToken: "${OTHER}" },
  { name: "literal", hooksToken: value },
  { name: "bare ID", hooksToken: ref.id },
  { name: "empty template", hooksToken: "${}" },
  { name: "lowercase ID", hooksToken: "${wake_test}" },
  { name: "digit-first ID", hooksToken: "${1WAKE}" },
  { name: "underscore-first ID", hooksToken: "${_WAKE}" },
  { name: "punctuated ID", hooksToken: "${WAKE-TEST}" },
  { name: "template prefix", hooksToken: "prefix${WAKE_TEST}" },
  { name: "template suffix", hooksToken: "${WAKE_TEST}suffix" },
  { name: "leading whitespace", hooksToken: " ${WAKE_TEST}" },
  { name: "trailing newline", hooksToken: "${WAKE_TEST}\n" },
  { name: "trailing carriage return", hooksToken: "${WAKE_TEST}\r" },
  { name: "multiple templates", hooksToken: "${WAKE_TEST}${WAKE_TEST}" },
  { name: "unterminated template", hooksToken: "${WAKE_TEST" },
  { name: "nested template", hooksToken: "${${WAKE_TEST}}" },
  { name: "shell default", hooksToken: "${WAKE_TEST:-DEFAULT}" },
  { name: "non-string template", hooksToken: [template] },
  ...[
    undefined, null, template, [], { ...ref, source: "env" }, { ...ref, source: "exec" },
    { ...ref, provider: "other" }, { ...ref, id: "-flag" }, { ...ref, id: "lowercase" },
    { ...ref, id: "1WAKE" }, { ...ref, id: "_WAKE" }, { ...ref, extra: true },
    { ...ref, id: "WAKE_TEST\n" },
  ].map((hookToken, index) => ({ name: `invalid plugin reference ${index}`, hookToken, hooksToken: template })),
  { name: "matching malformed IDs", hookToken: { ...ref, id: "WAKE_TEST\n" }, hooksToken: "${WAKE_TEST\n}" },
];

let request: ReturnType<typeof vi.fn>;
let write: ReturnType<typeof vi.fn>;
let logs: ReturnType<typeof vi.spyOn>[];
function input(overrides = {}) {
  return { nodeUrl: "https://kernel.invalid", agentDid: did, hookToken: ref, hooksToken: template,
    client: { requestRaw: request }, ...overrides };
}
beforeEach(() => {
  mocks.spawn.mockReset();
  mocks.resolve.mockReset();
  request = vi.fn().mockResolvedValueOnce(response({ grants: [grant] }))
    .mockResolvedValueOnce(response(delivery())).mockResolvedValueOnce(response({ ok: true }));
  write = vi.fn().mockResolvedValue(undefined);
  logs = ["log", "warn", "error"].map((method) =>
    vi.spyOn(console, method as "log").mockImplementation(() => {}));
});
afterEach(() => {
  expect(logs.flatMap((log) => log.mock.calls).flat().join(" ")).not.toContain(value);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("wake grant sealing", () => {
  it.each(["A", "WAKE_012", "IMAJIN_AGENT_ABCDEF0123456789_WAKE_HOOK"])("accepts exact renderer templates for %s", async (id) => {
    await sealWakeHook(input({ hookToken: { ...ref, id }, hooksToken: "${" + id + "}" }), write);
    expect(write).toHaveBeenCalledWith(id, value);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each(invalidTokens)("rejects $name before network or store access", async ({ name: _name, ...tokens }) => {
    await expect(sealWakeHook(input(tokens), write)).rejects.toThrow(stageFailure("config-shape"));
    expect(request).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("uses only the exact purpose, self session, HTTPS and no redirects; writes before ack used", async () => {
    await sealWakeHook(input(), write);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/api/vault/delegation/grants?purpose=${encodeURIComponent(purpose)}`,
      "/api/vault/delegation/grants/grant%2F1/fetch",
      "/api/vault/delegation/grants/grant%2F1/ack",
    ]);
    for (const [, options] of request.mock.calls) {
      expect(options).toMatchObject({ onBehalfOf: "self", redirect: "error", signal: expect.any(AbortSignal) });
    }
    expect(write).toHaveBeenCalledWith(ref.id, value);
    expect(request.mock.calls[2][1]).toMatchObject({ method: "POST", body: { outcome: "used" } });
    expect(write.mock.invocationCallOrder[0]).toBeLessThan(request.mock.invocationCallOrder[2]);
    expect(JSON.stringify(request.mock.calls)).not.toContain(value);
  });

  it.each([
    [], [{ ...grant, purpose: "other" }], [{ ...grant, granteeDid: "did:imajin:someone-else" }],
    [{ ...grant, status: "revoked" }], [{ ...grant, expiresAt: "2000-01-01T00:00:00Z" }],
    [{ ...grant, expiresAt: "invalid" }], [{ ...grant, consumedAt: "2026-01-01" }],
    [grant, grant], [{ ...grant, grantId: "" }], [{ ...grant, grantId: 1 }], [null],
  ])("refuses absent, ambiguous, wrong identity/purpose or unusable grants: %j", async (...grants) => {
    // it.each spreads each row, so reconstruct the listed grants.
    request.mockReset().mockResolvedValue(response({ grants }));
    await expect(sealWakeHook(input(), write)).rejects.toThrow(stageFailure("grant-lookup"));
    expect(write).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([null, {}, { grants: null }, { grants: {} }])("rejects invalid list envelopes: %j", async (body) => {
    request.mockReset().mockResolvedValue(response(body));
    await expect(sealWakeHook(input(), write)).rejects.toThrow(stageFailure("grant-lookup"));
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    null, { ...delivery(), ok: false }, { ...delivery(), purpose: "other" },
    { ...delivery(), value: "" }, { ...delivery(), value: " " }, { ...delivery(), value: 123 },
  ])("rejects invalid fetched deliveries: %j", async (body) => {
    request.mockReset().mockResolvedValueOnce(response({ grants: [grant] })).mockResolvedValueOnce(response(body));
    await expect(sealWakeHook(input(), write)).rejects.toThrow(stageFailure("fetch"));
    expect(write).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([0, 1, 2])("sanitizes HTTP errors at stage %s and never continues", async (stage) => {
    const results = [response({ grants: [grant] }), response(delivery()), response({ ok: true })];
    results[stage] = response({ error: value }, 403);
    request.mockReset();
    results.forEach((result) => request.mockResolvedValueOnce(result));
    const error = await sealWakeHook(input(), write).catch((err) => err);
    expect(error.message).toBe(stageFailure(["grant-lookup", "fetch", "ack"][stage]));
    expect(error.cause).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(stage + 1);
    expect(write).toHaveBeenCalledTimes(stage === 2 ? 1 : 0);
  });

  it.each([new Error(value), { message: value }, value])("sanitizes transport/auth exceptions", async (error) => {
    request.mockReset().mockRejectedValue(error);
    const rejected = await sealWakeHook(input(), write).catch((err) => err);
    expect(rejected.message).toBe(stageFailure("grant-lookup"));
    expect(String(rejected)).not.toContain(value);
    expect(rejected.cause).toBeUndefined();
  });

  it("sanitizes malformed JSON and store failures without acking", async () => {
    request.mockReset().mockResolvedValue({ status: 200, text: value });
    await expect(sealWakeHook(input(), write)).rejects.toThrow(stageFailure("grant-lookup"));
    request.mockReset().mockResolvedValueOnce(response({ grants: [grant] })).mockResolvedValueOnce(response(delivery()));
    write.mockRejectedValue(new Error(value));
    const error = await sealWakeHook(input(), write).catch((err) => err);
    expect(error.message).toBe(stageFailure("store-write"));
    expect(error.cause).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(["http://kernel.invalid", "https://user:pass@kernel.invalid", "https://kernel.invalid?query",
    "https://kernel.invalid#fragment", "invalid"])("refuses unsafe kernel URL %s before auth", async (nodeUrl) => {
    await expect(sealWakeHook(input({ nodeUrl }), write)).rejects.toThrow(stageFailure("config-shape"));
    expect(request).not.toHaveBeenCalled();
  });

  it.each([undefined, "inline", { ...ref, source: "env" }, { ...ref, source: "exec" },
    { ...ref, provider: "other" }, { ...ref, id: "-flag" }, { ...ref, id: "lowercase" },
    { ...ref, extra: true }])("rejects unsupported references: %j", async (hookToken) => {
    await expect(sealWakeHook(input({ hookToken }), write)).rejects.toThrow(failure);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([undefined, "did:imajin:human", "did:imajin:org"])("never sends actAs for %s", async (actAs) => {
    const calls: Array<[string, any]> = [];
    const fetch = vi.fn(async (url: any, options: any) => {
      calls.push([String(url), options]);
      if (String(url).endsWith("/challenge")) return new Response(JSON.stringify({
        challengeId: "challenge", challenge: "signed challenge", expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }));
      if (String(url).endsWith("/verify")) return new Response("{}", { headers: { "set-cookie": "session=inert; Path=/" } });
      if (String(url).includes("?purpose=")) return new Response(JSON.stringify({ grants: [grant] }));
      return new Response(JSON.stringify(String(url).endsWith("/fetch") ? delivery() : { ok: true }));
    });
    vi.stubGlobal("fetch", fetch);
    const signChallenge = vi.fn(async () => "inert-signature");
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid", did, actAs, signer: { did, signChallenge } });
    await sealWakeHook(input({ client }), write);
    expect(signChallenge).toHaveBeenCalledWith("signed challenge");
    expect(calls).toHaveLength(5);
    expect(JSON.parse(calls[0][1].body)).toEqual({ did });
    for (const [, options] of calls) {
      expect(options.redirect).toBe("error");
      expect(options.headers["X-Acting-As"]).toBeUndefined();
    }
    expect(calls[2][1].headers.Cookie).toBe("session=inert");
  });
});

describe("sealed store subprocess", () => {
  function child() {
    const process = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), { end: vi.fn() }), kill: vi.fn(),
    });
    mocks.spawn.mockReturnValue(process);
    return process;
  }
  it("sends only stdin, silences output, and preserves the host profile environment", async () => {
    const subprocess = child();
    vi.stubEnv("IMAJIN_AGENT_TOKEN", "inert-session");
    vi.stubEnv("IMAJIN_WAKE_HOOK_TOKEN", "inert-env-hook");
    vi.stubEnv("OPENCLAW_PROFILE", "test-profile");
    const result = writeWakeStore(ref.id, value);
    expect(mocks.spawn).toHaveBeenCalledWith(process.execPath, [process.argv[1], "secrets", "store", "set", ref.id],
      expect.objectContaining({ stdio: ["pipe", "ignore", "ignore"], timeout: 30_000 }));
    const options = mocks.spawn.mock.calls.at(-1)![2];
    expect(options.env.IMAJIN_AGENT_TOKEN).toBeUndefined();
    expect(options.env.IMAJIN_WAKE_HOOK_TOKEN).toBeUndefined();
    expect(options.env.OPENCLAW_PROFILE).toBe("test-profile");
    expect(JSON.stringify(mocks.spawn.mock.calls.at(-1))).not.toContain(value);
    expect(subprocess.stdin.end).toHaveBeenCalledWith(value);
    subprocess.emit("close", 0);
    await expect(result).resolves.toBeUndefined();
  });
  it.each(["", "relative/openclaw.mjs"])("refuses a non-absolute CLI entrypoint (%s)", async (entrypoint) => {
    const argv = [...process.argv];
    try {
      process.argv[1] = entrypoint;
      await expect(writeWakeStore(ref.id, value)).rejects.toThrow(failure);
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      process.argv = argv;
    }
  });
  it.each(["error", "stdin", "nonzero", "signal", "spawn"])("sanitizes %s failure", async (kind) => {
    const process = child();
    if (kind === "spawn") mocks.spawn.mockImplementationOnce(() => { throw new Error(value); });
    const result = writeWakeStore(ref.id, value);
    if (kind === "error") process.emit("error", new Error(value));
    if (kind === "stdin") process.stdin.emit("error", new Error(value));
    if (kind === "nonzero") process.emit("close", 1);
    if (kind === "signal") process.emit("close", null);
    await expect(result).rejects.toThrow(failure);
    if (kind === "stdin") expect(process.kill).toHaveBeenCalled();
  });
});

describe("CLI registration", () => {
  function cliAction(tokens: { hookToken?: unknown; hooksToken?: unknown } = {}) {
    const entry = { did, keypair: { ...ref, id: "KEYPAIR" }, wsNotifications: {
      hookToken: ("hookToken" in tokens ? tokens.hookToken : ref) as typeof ref,
    } };
    const prepare = vi.spyOn(AgentIdentities.prototype, "prepare").mockResolvedValue(undefined);
    const clear = vi.spyOn(AgentIdentities.prototype, "clear");
    vi.spyOn(AgentIdentities.prototype, "get").mockReturnValue({
      config: entry, client: { requestRaw: request } as unknown as ImajinClient,
      signer: { did, signChallenge: vi.fn() },
    });
    const child = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), { end: vi.fn() }), kill: vi.fn(),
    });
    child.stdin.end.mockImplementation(() => queueMicrotask(() => child.emit("close", 0)));
    mocks.spawn.mockReturnValue(child);
    const registerCli = vi.fn();
    registerWakeSealCli({ registerCli }, { nodeUrl: "https://kernel.invalid", agents: { main: entry } });
    const program: any = { command: () => program, description: () => program, option: () => program, action: vi.fn() };
    registerCli.mock.calls[0][0]({ program, config: {
      hooks: { token: "hooksToken" in tokens ? tokens.hooksToken : template },
    } });
    return { action: () => program.action.mock.calls[0][0]({ agent: "main" }), prepare, clear };
  }

  it.each(invalidTokens)("rejects $name at the CLI config gate without authentication", async (tokens) => {
    const cli = cliAction(tokens);
    const error = await cli.action().catch((err: Error) => err);
    expect(error.message).toBe(stageFailure("config-shape"));
    expect(error.cause).toBeUndefined();
    expect(cli.prepare).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(cli.clear).toHaveBeenCalledOnce();
  });

  it.each(["grant-lookup", "fetch", "ack"])("preserves safe %s diagnostics through the CLI", async (stage) => {
    const cli = cliAction();
    const index = ["grant-lookup", "fetch", "ack"].indexOf(stage);
    request.mockReset();
    [response({ grants: [grant] }), response(delivery()), response({ ok: true })].forEach((result, i) => {
      if (i === index) request.mockRejectedValueOnce(new Error(value));
      else request.mockResolvedValueOnce(result);
    });
    const error = await cli.action().catch((err: Error) => err);
    expect(error.message).toBe(stageFailure(stage));
    expect(error.cause).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(index + 1);
    expect(cli.clear).toHaveBeenCalledOnce();
  });

  it.each(["identity-prepare", "store-write"])("sanitizes %s exceptions through the CLI", async (stage) => {
    const cli = cliAction();
    if (stage === "identity-prepare") cli.prepare.mockRejectedValueOnce(new Error(value));
    else mocks.spawn.mockImplementationOnce(() => { throw new Error(value); });
    const error = await cli.action().catch((err: Error) => err);
    expect(error.message).toBe(stageFailure(stage));
    expect(error.cause).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(stage === "identity-prepare" ? 0 : 2);
    expect(cli.clear).toHaveBeenCalledOnce();
  });

  it.each([undefined, "did:imajin:human", "did:imajin:org"])("seals through the selected agent identity with actAs %s", async (actAs) => {
    const keypair = { ...ref, id: "AGENT_KEYPAIR" };
    const entry = { did, keypair, actAs, wsNotifications: { hookToken: ref } };
    const host = { hooks: { token: template }, plugins: { entries: { imajin: { config: { agents: { main: entry } } } } } };
    const prepare = vi.spyOn(AgentIdentities.prototype, "prepare").mockResolvedValue(undefined);
    const clear = vi.spyOn(AgentIdentities.prototype, "clear");
    // Signer resolution/validation itself is covered by agent-identities.test.ts.
    vi.spyOn(AgentIdentities.prototype, "get").mockReturnValue({
      config: entry, client: { requestRaw: request } as unknown as ImajinClient,
      signer: { did, signChallenge: vi.fn() },
    });
    const child = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), { end: vi.fn() }), kill: vi.fn(),
    });
    child.stdin.end.mockImplementation(() => queueMicrotask(() => child.emit("close", 0)));
    mocks.spawn.mockReturnValue(child);
    const registerCli = vi.fn();
    registerWakeSealCli({ registerCli }, { nodeUrl: "https://kernel.invalid", agents: { main: entry } });
    const program: any = { command: () => program, description: () => program, option: () => program, action: vi.fn() };
    registerCli.mock.calls[0][0]({ program, config: host });
    await expect(program.action.mock.calls[0][0]({ agent: "main" })).resolves.toBeUndefined();
    expect(prepare).toHaveBeenCalledWith("https://kernel.invalid", { main: entry }, host,
      undefined, undefined, new Set(["main"]));
    expect(child.stdin.end).toHaveBeenCalledWith(value);
    expect(request.mock.calls[2][1].body).toEqual({ outcome: "used" });
    expect(clear).toHaveBeenCalledOnce();
  });

  it("does not authenticate when the selected identity cannot resolve", async () => {
    vi.spyOn(AgentIdentities.prototype, "prepare").mockResolvedValue(undefined);
    const clear = vi.spyOn(AgentIdentities.prototype, "clear");
    const registerCli = vi.fn();
    registerWakeSealCli({ registerCli }, { nodeUrl: "https://kernel.invalid", agents: {
      main: { did, keypair: { ...ref, id: "KEYPAIR" }, wsNotifications: { hookToken: ref } },
    } });
    const program: any = { command: () => program, description: () => program, option: () => program, action: vi.fn() };
    registerCli.mock.calls[0][0]({ program, config: { hooks: { token: template } } });
    await expect(program.action.mock.calls[0][0]({ agent: "main" })).rejects.toThrow(stageFailure("identity-prepare"));
    expect(request).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledOnce();
  });

  it("registers the documented command without reading a key or starting services", () => {
    const registerCli = vi.fn();
    registerWakeSealCli({ registerCli }, {});
    expect(registerCli).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ commands: ["imajin"] }));
    expect(mocks.resolve).not.toHaveBeenCalled();
    const program: any = { command: vi.fn(() => program), description: vi.fn(() => program),
      option: vi.fn(() => program), action: vi.fn() };
    registerCli.mock.calls[0][0]({ program, config: {} });
    expect(program.command.mock.calls).toEqual([["imajin"], ["seal-wake"]]);
    expect(program.option).toHaveBeenCalledWith("--agent <id>", expect.any(String), "main");
  });
  it("rejects an unknown agent with a value-free error before authentication", async () => {
    const registerCli = vi.fn();
    registerWakeSealCli({ registerCli }, { nodeUrl: "https://kernel.invalid", agents: {} });
    const program: any = { command: () => program, description: () => program, option: () => program, action: vi.fn() };
    registerCli.mock.calls[0][0]({ program, config: { hooks: { token: template } } });
    await expect(program.action.mock.calls[0][0]({ agent: "unknown" })).rejects.toThrow(stageFailure("config-shape"));
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
});
