import { afterEach, describe, expect, it, vi } from "vitest";
import { createVerifyDeps } from "./verify.js";
const invocation = "a".repeat(32);
const restart = "Sun 2026-12-20 04:00:00 UTC";
function fixture() {
  const command = vi.fn(async (file: string, args: string[]) => {
    if (file === process.execPath) return { stdout: '{"ok":true}', stderr: "" };
    if (file === "/usr/bin/journalctl") return { stdout: '{"PRIORITY":"6","MESSAGE":"started"}\n', stderr: "" };
    if (args.includes("--value")) return { stdout: invocation + "\n", stderr: "" };
    return { stdout: `InvocationID=${invocation}\nActiveEnterTimestamp=${restart}\n`, stderr: "" };
  });
  return { command, deps: createVerifyDeps(command) };
}
afterEach(() => vi.restoreAllMocks());
describe("real host subprocess contracts", () => {
  it("reuses the exact host CLI entry, no shell or secret-bearing arguments", async () => {
    const f = fixture();
    expect(await f.deps.cli(["gateway", "status", "--json"])).toEqual({ ok: true });
    expect(f.command).toHaveBeenCalledWith(process.execPath, [process.argv[1], "gateway", "status", "--json"]);
  });
  it("requires parseable machine output rather than treating text as healthy", async () => {
    const f = fixture();
    f.command.mockResolvedValue({ stdout: "not json", stderr: "" });
    await expect(f.deps.cli(["gateway", "status", "--json"])).rejects.toThrow();
  });
  it("scopes the journal to the actual service invocation and restart, using fixed executables", async () => {
    const f = fixture();
    expect(await f.deps.journal("openclaw-gateway.service")).toEqual({
      restart, entries: [{ PRIORITY: "6", MESSAGE: "started" }],
    });
    expect(f.command).toHaveBeenCalledWith("/usr/bin/journalctl", [
      "--user", "--unit", "openclaw-gateway.service", "--since", restart,
      `_SYSTEMD_INVOCATION_ID=${invocation}`, "--output=json", "--no-pager",
    ]);
  });
  it.each(["--other.service", "x;id.service", "../x.service", "x", "x\n.service"])(
    "rejects an invalid service unit before subprocess use: %s", async (service) => {
      const f = fixture();
      await expect(f.deps.journal(service)).rejects.toThrow("Invalid systemd unit");
      expect(f.command).not.toHaveBeenCalled();
    });
  it("does not turn journal access warnings into an empty healthy log", async () => {
    const f = fixture();
    const original = f.command.getMockImplementation()!;
    f.command.mockImplementation((file, args) => file === "/usr/bin/journalctl"
      ? Promise.resolve({ stdout: "", stderr: "access denied" }) : original(file, args));
    await expect(f.deps.journal("openclaw-gateway.service")).rejects.toThrow("Journal completeness unavailable");
  });
  it("rejects missing restart/invocation evidence", async () => {
    const f = fixture();
    f.command.mockResolvedValue({ stdout: "", stderr: "" });
    await expect(f.deps.journal("openclaw-gateway.service")).rejects.toThrow("restart boundary unavailable");
  });
  it("rejects a service that restarts during the journal read", async () => {
    const f = fixture();
    const original = f.command.getMockImplementation()!;
    f.command.mockImplementation((file, args) => args.includes("--value")
      ? Promise.resolve({ stdout: "b".repeat(32), stderr: "" }) : original(file, args));
    await expect(f.deps.journal("openclaw-gateway.service")).rejects.toThrow("Gateway restarted during journal read");
  });
});
