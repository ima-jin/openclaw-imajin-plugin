import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";

export const VERIFY_NAMES = [
  "gateway", "plugin", "channel", "config", "tools", "model",
  "default-admission", "wake", "journal", "owner-telegram",
] as const;
export type VerifyName = typeof VERIFY_NAMES[number];
export interface CheckResult {
  id: number;
  name: VerifyName;
  status: "PASS" | "FAIL";
  reason: string;
  evidence?: Record<string, unknown>;
}
export interface VerifyReport {
  schemaVersion: 1;
  ok: boolean;
  checks: CheckResult[];
}
export interface VerifyOptions { agent: string; expect?: string; service: string }
export interface VerifyDeps {
  cli(args: string[]): Promise<any>;
  journal(service: string): Promise<{ restart: string; entries: Array<{ PRIORITY?: string; MESSAGE?: string }> }>;
}
export function pass(reason: string, evidence?: Record<string, unknown>) {
  return { status: "PASS" as const, reason, ...(evidence ? { evidence } : {}) };
}
export function fail(reason: string, evidence?: Record<string, unknown>) {
  return { status: "FAIL" as const, reason, ...(evidence ? { evidence } : {}) };
}
export type Verdict = ReturnType<typeof pass> | ReturnType<typeof fail>;

/** Never return raw subprocess, credential, journal, model or transport text. */
export async function runVerify(options: VerifyOptions, deps: VerifyDeps): Promise<VerifyReport> {
  const checks: CheckResult[] = [];
  const rpc = (method: string, params: object, final = false) => deps.cli([
    "gateway", "call", method, "--params", JSON.stringify(params),
    "--json", "--timeout", "90000", ...(final ? ["--expect-final"] : []),
  ]);
  const probe = (check: VerifyName | "limits", extra = {}) =>
    rpc("imajin.verify", { check, agentId: options.agent, ...extra });
  const record = async (name: VerifyName, fn: () => Promise<Verdict>) => {
    let verdict: Verdict;
    try { verdict = await fn(); }
    catch { verdict = fail("not automatable: required host probe unavailable, refused, timed out or malformed"); }
    // An unknown response shape is not a successful probe.
    if (!verdict || !["PASS", "FAIL"].includes(verdict.status) || typeof verdict.reason !== "string") {
      verdict = fail("not automatable: malformed verification response");
    }
    checks.push({ id: VERIFY_NAMES.indexOf(name) + 1, name, ...verdict });
  };
  await record("gateway", async () => {
    const status = await deps.cli(["gateway", "status", "--json"]);
    const health = await rpc("health", {});
    return status?.service?.runtime?.status === "running" && status?.rpc?.ok === true && health?.ok === true
      ? pass("Gateway service running and health RPC healthy")
      : fail("Gateway service not running or health probe unhealthy");
  });
  await record("plugin", async () => {
    const inspected = await deps.cli(["plugins", "inspect", "imajin", "--json"]);
    return probe("plugin", { expect: options.expect, install: inspected?.install });
  });
  await record("channel", () => probe("channel"));
  await record("config", () => probe("config"));
  await record("tools", async () => {
    const expected = await probe("tools");
    if (expected.status !== "PASS") return expected;
    const catalog = await rpc("tools.catalog", { agentId: options.agent, includePlugins: true });
    const registered = new Set(catalog.groups.flatMap((group: any) => group.tools.map((tool: any) => tool.id)));
    const missing = expected.evidence.names.filter((name: string) => !registered.has(name));
    return missing.length ? fail("Plugin tools absent from live host catalog", { missing })
      : pass("Plugin tools registered in live host catalog", { names: expected.evidence.names });
  });
  await record("model", async () => {
    const sessionKey = `agent:${options.agent}:imajin-verify:${randomUUID()}`;
    const turn = await rpc("agent", {
      agentId: options.agent, sessionKey, createSessionIfMissing: true,
      message: "Post-deploy verification. Reply with OK only. Do not use tools.",
      deliver: false, idempotencyKey: randomUUID(),
    }, true);
    const meta = turn?.result?.meta?.agentMeta;
    const payloads = turn?.result?.payloads;
    if (turn?.status !== "ok" || !Array.isArray(payloads)
      || payloads.some((item: any) => item.isError)
      || !payloads.some((item: any) => !item.isReasoning && typeof item.text === "string" && item.text.trim())
      || meta?.provider !== "imajin" || typeof meta.model !== "string") {
      return fail("Test turn did not produce an Imajin model response");
    }
    const limits = await probe("limits", { model: meta.model });
    if (limits.status !== "PASS") return limits;
    const inventory = Number.isSafeInteger(meta.contextTokens) ? undefined
      : await rpc("sessions.list", { agentId: options.agent, search: sessionKey });
    const session = inventory?.sessions?.find((entry: any) => entry.key === sessionKey);
    const contextTokens = meta.contextTokens ?? session?.contextTokens;
    if (!Number.isSafeInteger(contextTokens) || contextTokens !== limits.evidence.contextWindow) {
      return fail("not automatable: turn context limit missing or differs from live kernel catalog");
    }
    return pass("Model responded with context limit matching live kernel metadata", {
      provider: meta.provider, model: meta.model, contextTokens,
      maxOutputTokens: limits.evidence.maxOutputTokens,
    });
  });
  await record("default-admission", () => probe("default-admission"));
  await record("wake", async () => {
    const admitted = await probe("wake");
    if (admitted.status !== "PASS") return admitted;
    const { runId, sessionKey } = admitted.evidence;
    if (typeof runId !== "string" || typeof sessionKey !== "string"
      || !sessionKey.startsWith(`agent:${options.agent}:warp-events:`)) {
      return fail("Wake probe did not identify an admitted derived warp-events session");
    }
    const completed = await rpc("agent.wait", { runId, timeoutMs: 60_000 });
    if (completed?.status !== "ok") return fail("Derived wake did not complete successfully");
    const sessions = await rpc("sessions.list", { agentId: options.agent, search: sessionKey });
    return sessions?.sessions?.some((session: any) => session.key === sessionKey)
      ? pass("Test wake completed in derived warp-events session", { runId, sessionKey })
      : fail("not automatable: completed wake session absent from live session inventory");
  });
  await record("journal", async () => {
    const journal = await deps.journal(options.service);
    const errors = journal.entries.filter((entry) =>
      (entry.PRIORITY !== undefined && Number(entry.PRIORITY) <= 3) || /\bERROR\b/.test(entry.MESSAGE ?? ""));
    return errors.length ? fail("Gateway journal has new errors since service restart", { errorCount: errors.length, restart: journal.restart })
      : pass("No gateway journal errors since service restart", { restart: journal.restart });
  });
  await record("owner-telegram", () => probe("owner-telegram"));
  return { schemaVersion: 1, ok: checks.every((check) => check.status === "PASS"), checks };
}

const execute = promisify(execFile);
type VerifyCommand = (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
const executeVerifyCommand: VerifyCommand = async (file, args) => {
  const { stdout, stderr } = await execute(file, args, {
    timeout: 100_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
  });
  return { stdout, stderr };
};
export function createVerifyDeps(command: VerifyCommand = executeVerifyCommand): VerifyDeps {
  return {
    cli: async (args) => {
      const entry = process.argv[1];
      if (!entry || !isAbsolute(entry)) throw new Error("Host CLI entry unavailable");
      return JSON.parse((await command(process.execPath, [entry, ...args])).stdout);
    },
    journal: async (service) => {
      if (!/^[a-zA-Z0-9@_.-]+\.service$/.test(service) || service.startsWith("-")) {
        throw new Error("Invalid systemd unit");
      }
      const show = await command("/usr/bin/systemctl", ["--user", "show", service,
        "--property=ActiveEnterTimestamp", "--property=InvocationID"]);
      const values = Object.fromEntries(show.stdout.trim().split("\n").map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }));
      if (!values.ActiveEnterTimestamp || !/^[a-f0-9]{32}$/.test(values.InvocationID)) {
        throw new Error("Service restart boundary unavailable");
      }
      const journal = await command("/usr/bin/journalctl", ["--user", "--unit", service,
        "--since", values.ActiveEnterTimestamp, `_SYSTEMD_INVOCATION_ID=${values.InvocationID}`,
        "--output=json", "--no-pager"]);
      // Access errors can otherwise look exactly like an empty, healthy journal.
      if (journal.stderr.trim()) throw new Error("Journal completeness unavailable");
      const after = await command("/usr/bin/systemctl", ["--user", "show", service, "--property=InvocationID", "--value"]);
      if (after.stdout.trim() !== values.InvocationID) throw new Error("Gateway restarted during journal read");
      return { restart: values.ActiveEnterTimestamp,
        entries: journal.stdout.trim() ? journal.stdout.trim().split("\n").map((line) => JSON.parse(line)) : [] };
    },
  };
}
