import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

function bundle(prefix: string, marker: string): string {
  const dist = process.env.OPENCLAW_PINNED_DIST!;
  const file = readdirSync(dist).find((name) => name.startsWith(prefix) && name.endsWith(".mjs")
    && readFileSync(join(dist, name), "utf8").includes(marker));
  if (!file) throw new Error(`Pinned verification host contract missing: ${prefix}`);
  return readFileSync(join(dist, file), "utf8");
}

describe.skipIf(!process.env.OPENCLAW_PINNED_DIST)("OpenClaw 2026.12.1 verification contracts", () => {
  it("the supported local agent CLI requests admin while generic agent RPC requests write", () => {
    const source = bundle("agent-via-gateway-", "function resolveAgentGatewayIdentity(");
    const start = source.indexOf("function resolveAgentGatewayIdentity(");
    const end = source.indexOf("\n//!", start);
    const resolve = runInNewContext(`${source.slice(start, end)};resolveAgentGatewayIdentity`, {
      GATEWAY_CLIENT_NAMES: { CLI: "cli", GATEWAY_CLIENT: "gateway-client" },
      GATEWAY_CLIENT_MODES: { CLI: "cli", BACKEND: "backend" }, ADMIN_SCOPE: "operator.admin",
    });
    expect(resolve(false, false)).toMatchObject({ scopes: ["operator.admin"] });
    const scopes = bundle("method-scopes-", "function resolveDynamicLeastPrivilegeOperatorScopesForMethod(");
    const fnStart = scopes.indexOf("function resolveDynamicLeastPrivilegeOperatorScopesForMethod(");
    const fnEnd = scopes.indexOf("function findMissingOperatorScope(", fnStart);
    const generic = runInNewContext(`${scopes.slice(fnStart, fnEnd)};resolveDynamicLeastPrivilegeOperatorScopesForMethod`, {
      asOptionalRecord: (value: unknown) => value, isAgentSessionResetCommand: () => false, WRITE_SCOPE: "operator.write",
    });
    expect(generic("agent", { message: "probe" })).toEqual(["operator.write"]);
    expect(source).toContain("expectFinal:true");
  });
  it("a healthy host can report a queued wake as pending before the provider starts", () => {
    const source = bundle("agent-wait-", "function prepareAgentWaitForTurn(");
    expect(source).toContain("status:`pending`,timeoutPhase:`queue`,providerStarted:false");
    expect(source).toContain("result:{runId:r,status:`timeout`}");
  });
  it("Telegram merges account admission over the root and preserves concrete root admission against wildcard widening", () => {
    const source = bundle("channel-account-config-", "function mergeAccountConfig(");
    const start = source.indexOf("function mergeAccountConfig(");
    const end = source.indexOf("function resolveMergedAccountConfig(", start);
    const merge = runInNewContext(`${source.slice(start, end)};mergeAccountConfig`, {});
    const root = { dmPolicy: "allowlist", allowFrom: ["12345"] };
    expect(merge({ channelConfig: root, accountConfig: { allowFrom: [] }, preserveRootAllowFrom: true }).allowFrom).toEqual([]);
    expect(merge({ channelConfig: root, accountConfig: { allowFrom: ["*"] }, preserveRootAllowFrom: true }).allowFrom).toEqual(["12345"]);
    expect(merge({ channelConfig: root, accountConfig: { dmPolicy: "open" } }).dmPolicy).toBe("open");
  });
});
