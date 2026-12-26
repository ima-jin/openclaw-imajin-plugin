import { describe, expect, it, vi } from "vitest";
import { fail, pass, runVerify, VERIFY_NAMES, type VerifyDeps } from "./verify.js";

function fixture() {
  let sessionKey = "";
  const probe = vi.fn(async (params: any): Promise<any> => {
    if (params.check === "tools") return pass("tools", { names: ["imajin_warp", "imajin_identity"] });
    if (params.check === "limits") return pass("limits", { contextWindow: 200_000, maxOutputTokens: 8192 });
    if (params.check === "wake") {
      sessionKey = "agent:main:warp-events:abc123";
      return pass("admitted", { runId: "wake-run", sessionKey });
    }
    return pass("live probe succeeded");
  });
  const cli = vi.fn(async (args: string[]): Promise<any> => {
    if (args[1] === "status") return { service: { runtime: { status: "running" } }, rpc: { ok: true } };
    if (args[0] === "plugins") return { install: { source: "path", installPath: "/plugin" } };
    if (args[0] === "agent") return { status: "ok", result: { payloads: [{ text: "OK" }],
      meta: { agentMeta: { provider: "imajin", model: "picked", contextTokens: 200_000 } } } };
    const params = JSON.parse(args[args.indexOf("--params") + 1]);
    switch (args[2]) {
      case "health": return { ok: true };
      case "imajin.verify": return probe(params);
      case "tools.catalog": return { groups: [{ tools: [{ id: "imajin_warp" }, { id: "imajin_identity" }] }] };
      case "agent.wait": return { status: "ok", runId: "wake-run" };
      case "sessions.list": return { sessions: [{ key: sessionKey }] };
      default: throw new Error("Unexpected command");
    }
  });
  const journal = vi.fn(async () => ({ restart: "2026-12-20T00:00:00Z", entries: [] as any[] }));
  return { cli, probe, journal };
}
const options = { agent: "main", expect: "abcdef123", service: "openclaw-gateway.service" };

describe("ten independent rollback-gating checks", () => {
  it("preserves config warnings through the full verification report without failing", async () => {
    const deps = fixture();
    const original = deps.probe.getMockImplementation()!;
    const warnings = ["[imajin-plugin] Duplicate top-level identity fields: did; the agents map wins"];
    deps.probe.mockImplementation(async (params) => params.check === "config"
      ? { ...pass("configured"), warnings } : original(params));
    const report = await runVerify(options, deps);
    expect(report.ok).toBe(true);
    expect(report.checks[3]).toMatchObject({ status: "PASS", warnings });
  });
  it("passes only when every real-path adapter passes, in stable order", async () => {
    const deps = fixture();
    const report = await runVerify(options, deps);
    expect(report.ok).toBe(true);
    expect(report.schemaVersion).toBe(1);
    expect(report.checks.map((check) => check.name)).toEqual(VERIFY_NAMES);
    expect(report.checks.map((check) => check.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(deps.probe).toHaveBeenCalledWith(expect.objectContaining({ check: "plugin", expect: options.expect }));
    expect(deps.journal).toHaveBeenCalledWith(options.service);
    const turn = deps.cli.mock.calls.find(([args]) => args[0] === "agent")![0];
    expect(turn).toEqual(["agent", "--agent", "main", "--session-key", expect.stringMatching(/^agent:main:imajin-verify:/),
      "--message", expect.any(String), "--timeout", "120", "--json"]);
    expect(turn).not.toContain("--deliver");
  });
  it.each(VERIFY_NAMES)("a %s failure gates rollback without skipping any later check", async (name) => {
    const deps = fixture();
    const original = deps.cli.getMockImplementation()!;
    deps.cli.mockImplementation(async (args) => {
      if ((name === "gateway" && args[1] === "status") || (name === "model" && args[0] === "agent")
        || (name === "tools" && args[2] === "tools.catalog") || (name === "wake" && args[2] === "agent.wait")) {
        throw new Error("private transport diagnostic");
      }
      if (args[2] === "imajin.verify") {
        const params = JSON.parse(args[args.indexOf("--params") + 1]);
        if (params.check === name) return fail("denied");
      }
      return original(args);
    });
    if (name === "journal") deps.journal.mockRejectedValue(new Error("private journal content"));
    const report = await runVerify(options, deps);
    expect(report.ok).toBe(false);
    expect(report.checks).toHaveLength(10);
    expect(report.checks.find((check) => check.name === name)?.status).toBe("FAIL");
    expect(JSON.stringify(report)).not.toContain("private");
  });
  it.each([undefined, {}, { status: "PASS" }, { status: "UNKNOWN", reason: "bad" }])(
    "rejects malformed check responses %j", async (response) => {
      const deps = fixture();
      deps.probe.mockResolvedValue(response);
      expect((await runVerify(options, deps)).ok).toBe(false);
    });
  it.each(["stopped", "unknown", undefined])("requires a running service, not only HTTP health (%s)", async (status) => {
    const deps = fixture();
    const original = deps.cli.getMockImplementation()!;
    deps.cli.mockImplementation((args) => args[1] === "status"
      ? Promise.resolve({ service: { runtime: { status } }, rpc: { ok: true } }) : original(args));
    expect((await runVerify(options, deps)).checks[0].status).toBe("FAIL");
  });
  it("checks actual host tool inventory, not only plugin factory names", async () => {
    const deps = fixture();
    const original = deps.cli.getMockImplementation()!;
    deps.cli.mockImplementation((args) => args[2] === "tools.catalog"
      ? Promise.resolve({ groups: [{ tools: [] }] }) : original(args));
    expect((await runVerify(options, deps)).checks[4]).toMatchObject({ status: "FAIL", evidence: { missing: ["imajin_warp", "imajin_identity"] } });
  });
  it.each([
    { provider: "direct", model: "picked", contextTokens: 200_000 },
    { provider: "imajin", model: "picked" },
    { provider: "imajin", model: "picked", contextTokens: 16_384 },
  ])("rejects a fallback provider or invented/missing context limit %j", async (agentMeta) => {
    const deps = fixture();
    const original = deps.cli.getMockImplementation()!;
    deps.cli.mockImplementation((args) => args[0] === "agent"
      ? Promise.resolve({ status: "ok", result: { payloads: [{ text: "OK" }], meta: { agentMeta } } }) : original(args));
    expect((await runVerify(options, deps)).checks[5].status).toBe("FAIL");
  });
  it.each([[], [{ text: "" }], [{ text: "failed", isError: true }], [{ text: "thinking", isReasoning: true }]].map((payloads) => ({ payloads })))(
    "requires a non-error, non-reasoning model response %j", async ({ payloads }) => {
      const deps = fixture();
      const original = deps.cli.getMockImplementation()!;
      deps.cli.mockImplementation((args) => args[0] === "agent"
        ? Promise.resolve({ status: "ok", result: { payloads, meta: { agentMeta: { provider: "imajin", model: "picked", contextTokens: 200_000 } } } }) : original(args));
      expect((await runVerify(options, deps)).checks[5].status).toBe("FAIL");
    });
  it.each(["agent:main:warp-events", "agent:other:warp-events:hash", undefined])(
    "refuses a non-derived or foreign wake session %s", async (sessionKey) => {
      const deps = fixture();
      const original = deps.probe.getMockImplementation()!;
      deps.probe.mockImplementation((params) => params.check === "wake"
        ? Promise.resolve(pass("admitted", { runId: "r", sessionKey })) : original(params));
      expect((await runVerify(options, deps)).checks[7].status).toBe("FAIL");
    });
  it("requires wake session arrival, not only hook acceptance/completion", async () => {
    const deps = fixture();
    const original = deps.cli.getMockImplementation()!;
    deps.cli.mockImplementation((args) => args[2] === "sessions.list"
      ? Promise.resolve({ sessions: [] }) : original(args));
    expect((await runVerify(options, deps)).checks[7].status).toBe("FAIL");
  });
  it("follows queued and nonterminal timeout observations through correlated completion", async () => {
    const deps = fixture();
    const original = deps.cli.getMockImplementation()!;
    const states = ["pending", "timeout", "ok"];
    deps.cli.mockImplementation((args) => args[2] === "agent.wait"
      ? Promise.resolve({ status: states.shift(), runId: "wake-run" }) : original(args));
    const pause = vi.fn(async () => {});
    expect((await runVerify(options, { ...deps, pause })).checks[7].status).toBe("PASS");
    expect(pause).toHaveBeenCalledTimes(2);
  });
  it.each([
    { status: "ok", runId: "foreign" },
    { status: "error", runId: "wake-run" },
    { status: "timeout", runId: "wake-run", endedAt: 12 },
    { status: "ok" }, {},
  ])("rejects failed, foreign or malformed wake completion %j", async (response) => {
    const deps = fixture();
    const original = deps.cli.getMockImplementation()!;
    deps.cli.mockImplementation((args) => args[2] === "agent.wait" ? Promise.resolve(response) : original(args));
    expect((await runVerify(options, deps)).checks[7].status).toBe("FAIL");
  });
  it("bounds queued wake polling and names the completion timeout", async () => {
    const deps = fixture();
    const original = deps.cli.getMockImplementation()!;
    deps.cli.mockImplementation((args) => args[2] === "agent.wait"
      ? Promise.resolve({ status: "pending", runId: "wake-run" }) : original(args));
    let time = 0;
    const report = await runVerify(options, { ...deps, now: () => time, pause: async () => { time += 120_000; } });
    expect(report.checks[7]).toMatchObject({ status: "FAIL", reason: expect.stringContaining("timed out after 120 seconds") });
  });
  it.each([{ MESSAGE: "ERROR failed" }, { PRIORITY: "3", MESSAGE: "failed" }, { PRIORITY: "0" }])(
    "detects ERROR lines and journal error priorities without exposing messages %j", async (entry) => {
      const deps = fixture();
      deps.journal.mockResolvedValue({ restart: "restart", entries: [entry] });
      const check = (await runVerify(options, deps)).checks[8];
      expect(check).toMatchObject({ status: "FAIL", evidence: { errorCount: 1 } });
      expect(JSON.stringify(check)).not.toContain("failed");
    });
  it("reports all ten FAILs when no host paths can be exercised", async () => {
    const unavailable = async () => { throw new Error("private"); };
    const report = await runVerify(options, { cli: unavailable, journal: unavailable } satisfies VerifyDeps);
    expect(report.checks.every((check) => check.status === "FAIL" && check.reason.startsWith("not automatable:"))).toBe(true);
  });
});
