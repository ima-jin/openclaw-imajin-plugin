import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { PeerToolGate } from "./peer-boundaries.js";

function bundle(prefix: string, marker?: string): string {
  const dist = process.env.OPENCLAW_PINNED_DIST!;
  const file = readdirSync(dist).find((name) => name.startsWith(prefix) && name.endsWith(".mjs")
    && (!marker || readFileSync(join(dist, name), "utf8").includes(marker)));
  if (!file) throw new Error(`Pinned host contract missing: ${prefix}`);
  return readFileSync(join(dist, file), "utf8");
}

/** CI already extracts this exact host package for other contract tests. */
describe.skipIf(!process.env.OPENCLAW_PINNED_DIST)("published OpenClaw 2026.12.13 peer boundaries", () => {
  it.each(["allow-once", "deny", "timeout", "cancelled", "allow-always"])(
    "the actual native approval decider enforces %s before execution", async (decision) => {
      const source = bundle("agent-tools.before-tool-call.policy-", "async function requestPluginToolApprovalDecision(");
      const prelude = source.slice(source.indexOf("function pluginApprovalFailure("),
        source.indexOf("async function buildPluginApprovalFailureReason("));
      const decider = source.slice(source.indexOf("async function requestPluginToolApprovalDecision("),
        source.indexOf("async function requestDeferredPluginToolApproval("));
      expect(prelude).toContain("function notifyPluginApprovalResolution(");
      expect(decider).toContain("await o.request(");
      const notify = vi.fn().mockResolvedValue(undefined);
      const gate = new PeerToolGate("main", notify);
      const key = gate.bind("did:imajin:dm:example", "did:imajin:peer", "msg_peer");
      const policy = gate.beforeToolCall({ toolName: "exec", params: { command: "mutation" } }, { sessionKey: key })!;
      const request = vi.fn().mockResolvedValue({ id: "plugin:fixture", decision });
      // Execute the real published decider, not a copied approval implementation.
      // Only the broker transport and unrelated host context are unit-test seams.
      const decide = runInNewContext(`${prelude}\n${decider}\nrequestPluginToolApprovalDecision`, {
        PluginApprovalResolutions: { ALLOW_ONCE: "allow-once", ALLOW_ALWAYS: "allow-always",
          DENY: "deny", TIMEOUT: "timeout", CANCELLED: "cancelled" },
        DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS: 120_000, MAX_PLUGIN_APPROVAL_TIMEOUT_MS: 600_000,
        monotonicNow: Date.now, addTimerTimeoutGraceMs: (n: number, grace: number) => n + grace,
        resolveCanonicalPluginApprovalRequestAllowedDecisions: (approval: any) => approval.allowedDecisions,
        isEmbeddedMode: () => true, getEmbeddedPluginApprovalBroker: () => ({ request }),
        getGatewayToolCallerIdentity: () => undefined,
        isPlainObject: (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value),
        log: { warn: vi.fn() },
      });
      const result = await decide({ approval: policy.requireApproval, toolName: "exec", baseParams: { command: "mutation" } },
        () => {});
      const execute = vi.fn();
      if (!result.blocked) execute();
      expect(execute).toHaveBeenCalledTimes(decision === "allow-once" ? 1 : 0);
      expect(request.mock.calls[0][0]).toMatchObject({
        timeoutMs: 120_000, request: { allowedDecisions: ["allow-once", "deny"] },
      });
      await Promise.resolve();
      expect(notify).toHaveBeenCalledTimes(decision === "allow-once" ? 0 : 1);
    },
  );

  it("the actual native freshness evaluator expires peer history but not main", () => {
    const source = bundle("reset-", "const DEFAULT_RESET_MODE=");
    const start = source.indexOf("const DEFAULT_RESET_MODE=");
    const end = source.lastIndexOf("export{");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    // The policy/evaluator are the published implementation. Imported coercion
    // and channel normalization helpers receive already-normalized fixture data.
    const native = runInNewContext(`${source.slice(start, end)};({
      resolveSessionResetPolicy, evaluateSessionFreshness, resolveChannelResetConfig
    })`, {
      normalizeMessageChannel: (channel: string) => channel,
      asFiniteNumber: (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined,
      asFiniteNumberInRange: (value: number) => value,
    });
    const main = { reset: { mode: "none" }, resetByChannel: { telegram: { mode: "none" } } };
    const peer = { ...main, resetByChannel: { ...main.resetByChannel, imajin: { mode: "idle", idleMinutes: 15 } } };
    const policy = (sessionCfg: unknown) => native.resolveSessionResetPolicy({
      sessionCfg, resetType: "direct", resetOverride: native.resolveChannelResetConfig({ sessionCfg, channel: "imajin" }),
    });
    const state = { sessionStartedAt: 1_000, lastInteractionAt: 1_000, updatedAt: 999_000, now: 901_001 };
    expect(native.evaluateSessionFreshness({ ...state, policy: policy(peer) })).toMatchObject({
      fresh: false, staleReason: "idle",
    });
    expect(native.evaluateSessionFreshness({ ...state, now: 900_999, policy: policy(peer) }).fresh).toBe(true);
    expect(native.evaluateSessionFreshness({ ...state, policy: policy(main) }).fresh).toBe(true);
    expect(main).not.toHaveProperty("resetByChannel.imajin");
  });
});
