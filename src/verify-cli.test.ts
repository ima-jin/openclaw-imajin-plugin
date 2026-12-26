import { afterEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ run: vi.fn(), deps: {} }));
vi.mock("./verify.js", () => ({ runVerify: mocks.run, createVerifyDeps: () => mocks.deps }));
import { addVerifyCommand } from "./verify-cli.js";
import { identityConfigWarnings } from "./identity-config-warnings.js";
afterEach(() => { vi.restoreAllMocks(); process.exitCode = 0; });
describe("verify CLI", () => {
  it.each([true, false])("prints the same advisory warning in json=%s without changing exit status", async (json) => {
    const command: any = { command: () => command, description: () => command,
      option: () => command, action: vi.fn() };
    const log = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const warnings = identityConfigWarnings({ agents: {}, did: "unused", keypairPath: "/unused", actAs: "unused" });
    const check = { id: 4, name: "config", status: "PASS", reason: "configured", warnings };
    mocks.run.mockResolvedValue({ schemaVersion: 1, ok: true, checks: [check] });
    addVerifyCommand(command);
    await command.action.mock.calls[0][0]({ agent: "main", json });
    const output = log.mock.calls[0][0] as string;
    if (json) expect(JSON.parse(output).checks[0]).toEqual(check);
    else expect(output).toBe(`PASS 4. config: configured\nWARN ${warnings[0]}\n`);
    expect(process.exitCode).toBe(0);
  });
  it.each([true, false])("prints machine JSON and sets exit code for ok=%s", async (ok) => {
    const command: any = { command: vi.fn(() => command), description: () => command,
      option: vi.fn(() => command), action: vi.fn() };
    const log = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const report = { schemaVersion: 1, ok, checks: [{ id: 1, name: "gateway", status: ok ? "PASS" : "FAIL", reason: "reason" }] };
    mocks.run.mockResolvedValue(report);
    addVerifyCommand(command);
    expect(command.command).toHaveBeenCalledWith("verify");
    const options = { json: true, agent: "main", expect: "abcdef1", service: "openclaw-gateway.service" };
    await command.action.mock.calls[0][0](options);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toEqual(report);
    expect(mocks.run).toHaveBeenCalledWith(options, mocks.deps);
    expect(process.exitCode).toBe(ok ? 0 : 1);
  });
  it("renders per-check text without JSON mode", async () => {
    const command: any = { command: () => command, description: () => command,
      option: () => command, action: vi.fn() };
    const log = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    mocks.run.mockResolvedValue({ ok: false, checks: [{ id: 10, name: "owner-telegram", status: "FAIL", reason: "not admitted" }] });
    addVerifyCommand(command);
    await command.action.mock.calls[0][0]({ agent: "main" });
    expect(log).toHaveBeenCalledWith("FAIL 10. owner-telegram: not admitted\n");
  });
  it("passes --expect vX.Y.Z through and prints the loaded plugin version and SHA", async () => {
    const command: any = { command: () => command, description: () => command,
      option: () => command, action: vi.fn() };
    const log = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    mocks.run.mockResolvedValue({ ok: true, checks: [{
      id: 2, name: "plugin", status: "PASS", reason: "matched",
      evidence: { loadedVersion: "0.2.0", loadedCommit: "abcdef1234567890" },
    }] });
    addVerifyCommand(command);
    const options = { agent: "main", expect: "v0.2.0" };
    await command.action.mock.calls[0][0](options);
    expect(mocks.run).toHaveBeenCalledWith(options, mocks.deps);
    expect(log).toHaveBeenCalledWith("PASS 2. plugin: matched [v0.2.0; abcdef1]\n");
  });
});
