import { afterEach, describe, expect, it, vi } from "vitest";
import { healthyVerifyFixture } from "./test-fixtures/verify-healthy.js";
import { runVerify } from "./verify.js";
import { addVerifyCommand } from "./verify-cli.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); process.exitCode = 0; });
describe("healthy box fixture through real verification boundaries", () => {
  it.each(["did:imajin:owner", "did:imajin:org"])("passes ten checks as %s", async (actAs) => {
    const fixture = await healthyVerifyFixture(actAs);
    vi.stubGlobal("fetch", fixture.fetcher);
    const report = await runVerify({ agent: "main", expect: "1.2.3", service: "openclaw-gateway.service" }, fixture.deps);
    expect(report.ok).toBe(true);
    expect(report.checks).toHaveLength(10);
    expect(report.checks[3].evidence?.principal).toBe(actAs);
    expect(JSON.stringify(report)).not.toContain("fixture-not-a-credential");
  });
  it.each([true, false])("runs the registered CLI action and exit contract, healthy=%s", async (healthy) => {
    const fixture = await healthyVerifyFixture();
    vi.stubGlobal("fetch", fixture.fetcher);
    if (!healthy) fixture.identity.config.autoAcceptOwnerConnections = false;
    let action: (options: any) => Promise<void> = async () => { throw new Error("Command not registered"); };
    const command: any = { command: () => command, description: () => command, option: () => command,
      action: (handler: typeof action) => { action = handler; } };
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    addVerifyCommand(command, () => fixture.deps);
    await action({ json: true, agent: "main", expect: "1.2.3", service: "openclaw-gateway.service" });
    expect(JSON.parse(stdout.mock.calls[0][0] as string).ok).toBe(healthy);
    expect(process.exitCode).toBe(healthy ? 0 : 1);
  });
});
