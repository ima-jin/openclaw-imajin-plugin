import { randomUUID } from "node:crypto";
import { agentNotifications, AGENT_TOOL_NAMES, type AgentIdentity } from "./agent-identities.js";
import { validateDid } from "./client.js";
import { deriveWakeSessionKey } from "./wake-supervisor.js";
import { postWakeHook, resolveHookToken } from "./notification-injector.js";
import type { createImajinDefaultRouter } from "./imajin-default-routing.js";
import type { SpeakerResolution } from "./channel-speaker.js";
import type { WsServiceStatus } from "./ws-service.js";
import { fail, pass, unavailableReason, type Verdict } from "./verify.js";
import { verifyArtifact, type LoadedArtifact } from "./verify-artifact.js";
import { PluginServiceRuntime } from "./plugin-service-runtime.js";

export interface VerifyRuntimeDeps {
  api: any;
  configWarnings?: string[];
  artifact?: LoadedArtifact | Promise<LoadedArtifact | undefined>;
  getConfig(): any;
  getIdentity(id: string): AgentIdentity | undefined;
  socket(id: string): WsServiceStatus | undefined;
  tools(id: string): any;
  router: ReturnType<typeof createImajinDefaultRouter>;
  catalog(id: string): Promise<unknown>;
  resolveSpeaker(id: string, account: { channel: string; channelUid: string }): Promise<SpeakerResolution>;
}
function ownerFacts(host: any, identity: AgentIdentity) {
  const ownerDid = host?.plugins?.entries?.imajin?.config?.approvals?.operatorDid;
  const direct = identity.config.wsNotifications?.directSend;
  const target = direct?.target;
  return { ownerDid, channelUid: typeof target === "string" ? target.replace(/^telegram:/, "") : undefined,
    channel: direct?.channel ?? "telegram" };
}
/** Match host account overrides; never borrow another bot's allowlist. */
function telegramAdmission(host: any, agentId: string): any {
  const root = host?.channels?.telegram;
  const accounts = root?.accounts ?? {};
  const bound = [...new Set<string>((host?.bindings ?? [])
    .filter((binding: any) => binding.agentId === agentId && binding.match?.channel === "telegram")
    .map((binding: any) => binding.match.accountId)
    .filter((id: unknown): id is string => typeof id === "string" && id !== "*" && id.length > 0))];
  if (bound.length > 1) return undefined;
  const ids = Object.keys(accounts);
  const singleAccount = ids.length === 1 ? ids[0] : undefined;
  const fallback = Object.hasOwn(accounts, "default") ? "default" : singleAccount;
  const accountId = bound[0] ?? root?.defaultAccount ?? fallback;
  if (ids.length && (!accountId || !Object.hasOwn(accounts, accountId))) return undefined;
  const account = accountId ? accounts[accountId] : undefined;
  const merged = { ...root, ...account, enabled: root?.enabled !== false && account?.enabled !== false };
  // Host mergeAccountConfig preserves concrete root admission when the account
  // supplies only "*"; a concrete account list still overrides the root.
  if (Array.isArray(root?.allowFrom) && Array.isArray(account?.allowFrom)
    && root.allowFrom.some((id: unknown) => String(id).trim() && String(id).trim() !== "*")
    && account.allowFrom.some((id: unknown) => String(id).trim() === "*")) {
    const concrete = account.allowFrom.filter((id: unknown) => String(id).trim() !== "*");
    merged.allowFrom = concrete.length ? concrete : root.allowFrom;
  }
  return merged;
}
export function verifyConfiguration(host: any, identity: AgentIdentity, agentId: string): Verdict {
  const { ownerDid, channelUid, channel } = ownerFacts(host, identity);
  const principal = identity.config.actAs ?? identity.config.did;
  if (!validateDid(principal) || typeof ownerDid !== "string" || !validateDid(ownerDid)) {
    return fail("Configured owner DID or acting principal missing/invalid");
  }
  // The implementation's default is true; false and non-booleans must not pass.
  if (identity.config.autoAcceptOwnerConnections !== undefined && identity.config.autoAcceptOwnerConnections !== true) {
    return fail("autoAcceptOwnerConnections must be true (explicitly or by supported default)");
  }
  if (channel !== "telegram" || !channelUid || !/^\d+$/.test(channelUid)) {
    return fail("Telegram owner channelUid must be an explicit numeric directSend target");
  }
  const telegram = telegramAdmission(host, agentId);
  if (!telegram) return fail("not automatable: Telegram account ambiguous or missing; configure the selected agent's Telegram account binding/defaultAccount");
  if (telegram.enabled === false || telegram.dmPolicy !== "allowlist"
    || !Array.isArray(telegram.allowFrom) || !telegram.allowFrom
      .map((id: unknown) => String(id).trim().replace(/^(telegram|tg):/i, "").trim()).includes(channelUid)) {
    return fail("Telegram owner missing from explicit allowlist admission settings");
  }
  const derived = deriveWakeSessionKey(`agent:${agentId}:warp-events`, "verify", []);
  if (host?.hooks?.enabled !== true || host?.hooks?.allowRequestSessionKey !== true
    || !Array.isArray(host?.hooks?.allowedSessionKeyPrefixes)
    || !host.hooks.allowedSessionKeyPrefixes.some((prefix: unknown) =>
      typeof prefix === "string" && prefix.length > 0 && derived.startsWith(prefix))) {
    return fail("Hook admission does not allow a derived warp-events session");
  }
  return pass("Owner, Telegram allowlist, auto-accept and derived wake admission configured", { principal, ownerDid });
}

export function createVerifyRuntime(deps: VerifyRuntimeDeps) {
  const probes: Record<string, (agentId: string, identity: AgentIdentity, host: any, input: any) => Promise<Verdict> | Verdict> = {
      channel: async (agentId, identity) => {
        identity.client.invalidateAuthentication();
        await identity.client.authenticatedCookie();
        const socket = deps.socket(agentId);
        return socket?.state === "open"
          && (!identity.config.actAs || identity.config.actAs === identity.config.did || socket.actAs?.state === "registered")
          ? pass("Fresh kernel challenge-response succeeded and channel socket connected")
          : fail("Authenticated channel socket or acting registration unavailable");
      },
      config: (agentId, identity, host) => verifyConfiguration(host, identity, agentId),
      tools: (agentId, identity) => {
        const tools = deps.tools(agentId);
        const names = tools?.map((tool: any) => tool.name);
        const expected = AGENT_TOOL_NAMES.filter((name) =>
          identity.config.tools === undefined || identity.config.tools.includes(name));
        return !expected.includes("imajin_warp") || !Array.isArray(names)
          || expected.some((name) => !names.includes(name))
          ? fail("Expected plugin tools (including imajin_warp) unavailable for agent")
          : pass("Started runtime supplies all configured plugin tools", { names: [...expected] });
      },
      limits: async (agentId, _identity, _host, input) => {
        const raw = await deps.catalog(agentId) as any;
        const model = raw?.data?.find((entry: any) => entry.id === input.model);
        const contextWindow = model?.imajin?.contextWindow;
        const maxOutputTokens = model?.imajin?.maxOutputTokens;
        return Number.isSafeInteger(contextWindow) && contextWindow > 0
          && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 && maxOutputTokens <= contextWindow
          ? pass("Live kernel publishes real model limits", { contextWindow, maxOutputTokens })
          : fail("Kernel model limits absent/invalid; conservative fallback is not verification (#208)");
      },
      "default-admission": async (agentId) => {
        const ctx = { agentId, runId: `imajin-verify:${randomUUID()}`,
          modelProviderId: "imajin", modelId: "default" };
        try {
          const resolved = await deps.router.beforeModelResolve({}, ctx);
          const admission = await deps.router.beforeAgentRun({}, ctx);
          return resolved?.providerOverride === "imajin" && !!resolved.modelOverride && !admission
            ? pass("Live follows-default beforeModelResolve and admission accepted", { model: resolved.modelOverride })
            : fail("Kernel default model unavailable or denied by live policy");
        } finally { deps.router.onAgentEnd({}, ctx); }
      },
      wake: async (agentId, identity, host) => {
        const notifications = agentNotifications(agentId, identity.config);
        const base = notifications.wakeSessionKey!;
        if (base !== `agent:${agentId}:warp-events`) {
          return fail("not automatable: configured wake base is not agent:<id>:warp-events");
        }
        const idempotencyKey = `imajin-verify:${randomUUID()}`;
        const sessionKey = deriveWakeSessionKey(base, idempotencyKey, [idempotencyKey]);
        const { token } = await resolveHookToken(deps.api, notifications.hookToken);
        if (!token) return fail("not automatable: gateway wake context requires the selected agent's hookToken or IMAJIN_WAKE_HOOK_TOKEN");
        const result = await postWakeHook({
          gatewayPort: host?.gateway?.port ?? 18789, hooksPath: notifications.hooksPath ?? "/hooks",
          hookToken: token, agentId, sessionKey, idempotencyKey, deliver: false,
          name: "imajin-verify", message: "Post-deploy wake verification. Reply OK only. Do not use tools.",
        });
        return result.ok && result.runId ? pass("Derived wake admitted by real hooks/agent path", { runId: result.runId, sessionKey })
          : fail("Derived wake not admitted with a correlated run ID; check hooks credential, allowedAgentIds, path and gateway port");
      },
      "owner-telegram": async (agentId, identity, host) => {
        const { ownerDid, channelUid, channel } = ownerFacts(host, identity);
        if (!channelUid || channel !== "telegram" || typeof ownerDid !== "string" || !validateDid(ownerDid)) {
          return fail("Configured Telegram owner identity missing");
        }
        const speaker = await deps.resolveSpeaker(agentId, { channel: "telegram", channelUid });
        return speaker.status === "resolved" && speaker.admitted === true && speaker.did === ownerDid
          ? pass("Configured owner's Telegram resolves and is admitted by live channel-speaker path")
          : fail("Owner Telegram not admitted by live channel-speaker path; the configured owner must use /imajin_link in this bot's private Telegram DM and approve the link");
      },
  };
  return async (input: any): Promise<Verdict> => {
    const agentId = input?.agentId;
    if (typeof agentId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agentId)) {
      return fail("Unknown or invalid agent");
    }
    if (input.check === "plugin") {
      const artifact = await deps.artifact;
      return artifact ? verifyArtifact(artifact, input.expect, input.install)
        : fail("not automatable: loaded entry evidence unavailable");
    }
    const identity = deps.getIdentity(agentId);
    let verdict: Verdict;
    if (!identity) {
      verdict = fail("Selected agent identity unresolved; no fallback identity");
    } else if (Object.hasOwn(probes, input.check)) {
      verdict = await probes[input.check](agentId, identity, deps.getConfig(), input);
    } else {
      verdict = fail("Unknown verification check");
    }
    return input.check === "config" && deps.configWarnings?.length
      ? { ...verdict, warnings: [...deps.configWarnings] } : verdict;
  };
}

/** Operator-only: probes may mint auth and perform a bounded test wake. No tool surface. */
export function registerVerifyGateway(api: any): void {
  api.registerGatewayMethod?.("imajin.verify", async ({ params, respond }: any) => {
    try {
      const probe = PluginServiceRuntime.owner()?.verifyProbe;
      respond(true, probe ? await probe(params) : fail("not automatable: plugin service not started"));
    } catch (error) {
      respond(true, fail(unavailableReason(error, "Gateway runtime probe")));
    }
  }, { scope: "operator.admin" });
}
