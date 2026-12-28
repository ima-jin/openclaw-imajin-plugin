import { ImajinChat } from "./chat.js";
import { createChatWakeHandler } from "./chat-wake.js";
import { createChatDeliveryFailureReporter } from "./chat-delivery-failure.js";
import { createControllerStatusLookup } from "./agent-controllers.js";
import { createConnectionRequestService } from "./connection-requests.js";
import { AgentIdentities, AGENT_TOOL_NAMES, agentNotifications, resolveAgentSigner, type AgentIdentityConfig, type AgentIdentity } from "./agent-identities.js";
import { registerGatewayFeatures, type ApprovalBridgeSettings, type SessionCommandsSettings } from "./gateway-features.js";
import type { ApprovalsBridgePluginConfig } from "./gateway-approvals-bridge.js";
import { ImajinWsService, isNotificationFrame } from "./ws-service.js";
import { createNotificationInjector, WAKE_RUNTIME_HOOKS } from "./notification-injector.js";
import { createReachEventHandler, isReachFrame } from "./reach-events.js";
import { PluginServiceRuntime } from "./plugin-service-runtime.js";
import {
  registerImajinProvider, isImajinCatalogInvalidationScope, type ImajinModelDiscoveryConfig,
} from "./imajin-provider.js";
import { createImajinDefaultRouter } from "./imajin-default-routing.js";
import { resolveImajinMcpUrl } from "./kernel-mcp.js";
import { createWakeReportTool, type WakeDisclosureSender } from "./wake-report-tool.js";
import { registerGatewayPublishing } from "./gateway-publishing.js";
import { LOOP_LIFECYCLE_HOOKS, type LoopsConfig } from "./loop-hooks.js";
import type { HorizonConfig } from "./horizon/sync.js";
import type { TurnUsageAttestationConfig } from "./turn-usage-attestation.js";
import {
  createIdentityTool, createAttestTool, createTransactTool, createFairTool,
  createDiscoverTool, createMediaTool, createWarpTool, createInferTool,
  createUsageTool, createVaultTool, createCloudflareTool, createChatTool, createImajinStatusTool,
  createIdentityCardTool, createWhoamiTool, createCorpusTool, createRemoteMcpTool,
} from "./tools.js";
import type { CardContext } from "./identity-card-facts.js";
import { createSelfAuthorizer } from "./self-authorize.js";
import { AgentMcpAuth, registerMcpCallerGuard } from "./mcp-auth.js";
import { createChannelAdmissionHandler, createChannelIngressHandler } from "./channel-speaker.js";
import { IdentityRefresh } from "./identity-refresh.js";
import { RegistrationLifecycle } from "./registration-lifecycle.js";
import { createGatewayOperatorReader } from "./webchat-operator.js";
import { registerImajinMemory, type MemoryEmbeddingChoice } from "./memory-embeddings.js";
import { registerWakeSealCli } from "./wake-seal.js";
import { AgentGithubAuth } from "./github-auth.js";
import { createGithubChannel, type GithubLocalChannelConfig } from "./github-channel.js";
import { createPeerSenderLookup } from "./peer-sender.js";
import { CHANNEL_LINK_FAILURE, registerChannelLinkCommand } from "./channel-link.js";
import { addVerifyCommand } from "./verify-cli.js";
import { addOwnerClaimCommand } from "./owner-claim.js";
import { createVerifyRuntime, registerVerifyGateway } from "./verify-runtime.js";
import type { LoadedArtifact } from "./verify-artifact.js";
import { createConnectionSendApprovals } from "./connection-send.js";
import { pluginStartupLine } from "./version.js";
import { liveGrants } from "./whoami-tool.js";
import type { ApprovalLoopTracker } from "./approval-loop-blocker.js";
import { identityConfigWarnings } from "./identity-config-warnings.js";

interface AgentToolContext extends CardContext {
  runId?: string;
  getRuntimeConfig?: () => unknown;
  runtimeConfig?: unknown;
  config?: unknown;
  assertInvocationCurrent?: () => void;
}

export interface GatewayAgentIdentity extends AgentIdentity {
  agentId: string;
  ws: ImajinWsService;
}

export interface AgentPluginRegistration {
  /** Active resolved gateway identity only; cleared on stop/replacement. */
  getGatewayIdentity: () => GatewayAgentIdentity | undefined;
}

/** Match trusted host hook context, never a tool argument or kernel payload. */
function ownsHook(agentId: string, event: any, ctx?: AgentToolContext): boolean {
  const sessionKey = ctx?.sessionKey ?? event?.sessionKey;
  if (ctx?.agentId && ctx.agentId !== agentId) return false;
  if (ctx?.agentId && sessionKey === undefined) return true;
  return typeof sessionKey === "string" && sessionKey.startsWith(`agent:${agentId}:`);
}

/** Agent map is an explicit mode switch. No top-level credentials cross this boundary. */
export function registerAgentPlugin(api: any, config: {
  nodeUrl?: string;
  agents?: Record<string, AgentIdentityConfig>;
  gatewayAgent?: string;
  approvals?: ApprovalsBridgePluginConfig;
  approvalBridge?: ApprovalBridgeSettings;
  sessionCommands?: SessionCommandsSettings;
  inferProxyBaseUrl?: string;
  memoryEmbeddings?: Record<string, MemoryEmbeddingChoice>;
  modelDiscovery?: ImajinModelDiscoveryConfig;
  mcpUrl?: string;
  loops?: LoopsConfig;
  horizon?: HorizonConfig;
  attestation?: TurnUsageAttestationConfig;
  githubLocalChannel?: GithubLocalChannelConfig;
}, artifact?: LoadedArtifact | Promise<LoadedArtifact | undefined>): AgentPluginRegistration {
  const configWarnings = identityConfigWarnings(config);
  registerWakeSealCli(api, config, (imajin, hostConfig) => {
    addVerifyCommand(imajin);
    addOwnerClaimCommand(imajin, config, hostConfig);
  });
  registerVerifyGateway(api);
  const identities = new AgentIdentities();
  const connectionSends = createConnectionSendApprovals();
  const mcpAuth = new AgentMcpAuth(config.nodeUrl, (agentId) => identities.get(agentId));
  const githubAuth = new AgentGithubAuth(config.nodeUrl, (agentId) => identities.get(agentId));
  const mcpUrl = resolveImajinMcpUrl(config, config.inferProxyBaseUrl ?? "http://127.0.0.1:8787/openai/v1");
  registerMcpCallerGuard(api, mcpUrl);
  let gatewayIdentity: GatewayAgentIdentity | undefined;
  const getGatewayIdentity = () => gatewayIdentity;
  const senders = new Map<string, WakeDisclosureSender>();
  const sockets = new Map<string, ImajinWsService>();
  const chatHandlers = new Map<string, ReturnType<typeof createChatWakeHandler>>();
  let preparing: Promise<void> | undefined;
  let identityGeneration = 0;
  let retired = false;
  const currentConfig = () => api.runtime?.config?.current?.() ?? api.config;
  const prepareIdentities = () => {
    if (retired) return Promise.reject(new Error("Agent identity runtime is no longer active"));
    if (!config.nodeUrl || !config.agents) return Promise.resolve();
    const generation = identityGeneration;
    preparing ??= identities.prepare(
      config.nodeUrl, config.agents, currentConfig() ?? {},
      resolveAgentSigner, () => generation === identityGeneration,
    );
    return preparing;
  };
  const provider = registerImajinProvider(api, config, {
    nodeUrl: config.nodeUrl,
    getIdentity: (agentId) => identities.get(agentId),
    gatewayAgent: config.gatewayAgent,
    agentIds: Object.keys(config.agents ?? {}),
    prepareIdentities,
    turnHeaders: (agentId, sessionId) => PluginServiceRuntime.owner()?.inferenceTurns.headers(agentId, sessionId) ?? {},
    logger: console,
  });
  const defaultRouter = createImajinDefaultRouter({
    cache: provider.cache, cacheForAgent: provider.cacheForAgent,
    hasIdentity: (agentId) => Object.hasOwn(config.agents ?? {}, agentId),
    gatewayAgent: config.gatewayAgent, baseUrl: provider.baseUrl,
    getConfig: () => api.runtime?.config?.current?.() ?? api.config ?? {},
  });
  const runtime = new PluginServiceRuntime(api.registrationMode, async (lifecycle, on) => {
    console.info(pluginStartupLine());
    for (const warning of configWarnings) console.warn(warning);
    lifecycle.add(() => connectionSends.dispose());
    on("llm_input", (event, ctx) => runtime.inferenceTurns.input(event, ctx),
      { name: "imajin-inference:input" });
    on("agent_end", (event, ctx) => runtime.inferenceTurns.end(event, ctx),
      { name: "imajin-inference:end" });
    lifecycle.add(() => { retired = true; identityGeneration++; provider.clearAuth(); memory.clear(); mcpAuth.clear(); githubAuth.clear(); identities.clear(); preparing = undefined; senders.clear(); sockets.clear(); gatewayIdentity = undefined; });
    on("before_model_resolve", defaultRouter.beforeModelResolve, { name: "imajin-default:model" });
    on("before_agent_run", defaultRouter.beforeAgentRun, { name: "imajin-default:gate" });
    on("agent_end", defaultRouter.onAgentEnd, { name: "imajin-default:end" });
    const startDiscovery = () => {
      const discovery = provider.startDiscovery();
      lifecycle.add(() => discovery.stop());
    };
    const warnGateway = (cause: "missing nodeUrl" | "missing or invalid agents" | "missing or unresolvable gatewayAgent") =>
      console.warn(`[imajin-plugin] ${cause}; approvals and session commands disabled`);
    if (!config.nodeUrl) {
      warnGateway("missing nodeUrl");
      startDiscovery();
      return;
    }
    if (!config.agents || typeof config.agents !== "object" || Array.isArray(config.agents)) {
      warnGateway("missing or invalid agents");
      startDiscovery();
      return;
    }
    await prepareIdentities();
    if (!lifecycle.active) return;
    if (config.githubLocalChannel) {
      const channel = createGithubChannel(config.githubLocalChannel, githubAuth);
      lifecycle.add(channel.stop);
      await channel.start();
      if (!lifecycle.active) return;
    }
    const ingressAbort = new AbortController();
    lifecycle.add(() => ingressAbort.abort());
    const getGatewayOperator = await createGatewayOperatorReader();
    if (!lifecycle.active) return;
    const ingress = createChannelIngressHandler({
      nodeUrl: config.nodeUrl,
      getIdentity: (agentId) => identities.get(agentId),
      resolveSpeaker: provider.resolveSpeaker,
      signal: ingressAbort.signal,
      getGatewayOperator,
    });
    on("before_dispatch", createChannelAdmissionHandler({
      getIdentity: (agentId) => identities.get(agentId),
      requiresAdmission: (agentId) => {
        if (!agentId) return Object.values(config.agents!).some((agent) => agent.actAs && agent.actAs !== agent.did);
        const agent = Object.hasOwn(config.agents!, agentId) ? config.agents![agentId] : undefined;
        return Boolean(agent?.actAs && agent.actAs !== agent.did);
      },
      resolveSpeaker: provider.resolveSpeaker,
      signal: ingressAbort.signal,
      getGatewayOperator,
      recordOperatorTurn: ingress,
      recordSpeakerReceipt: (...args) => runtime.inferenceTurns.receipt(...args),
      admitImajinMessage: (agentId, ctx) => chatHandlers.get(agentId)?.admits(ctx) === true,
    }), { name: "imajin-speaker:admission" });
    on("inbound_claim", ingress, { name: "imajin-speaker:ingress" });
    const selected = typeof config.gatewayAgent === "string" ? identities.get(config.gatewayAgent) : undefined;
    if (!selected) warnGateway("missing or unresolvable gatewayAgent");
    const resources = new Map<string, { identity: AgentIdentity; lifecycle: RegistrationLifecycle }>();
    lifecycle.add(async () => {
      await Promise.all([...resources.values()].map((entry) => entry.lifecycle.dispose()));
      resources.clear();
    });
    const startAgent = async (agentId: string, identity: AgentIdentity) => {
      const agentLifecycle = new RegistrationLifecycle();
      resources.set(agentId, { identity, lifecycle: agentLifecycle });
      const agentOn: typeof on = (hook, handler, options) => on(hook,
        (...args) => agentLifecycle.active ? handler(...args) : undefined, options);
      const notifications = agentNotifications(agentId, identity.config);
      const ws = new ImajinWsService({
        nodeUrl: config.nodeUrl!, did: identity.config.did, actAs: identity.config.actAs,
        authenticate: () => identity.client.authenticatedCookie(),
        invalidateAuthentication: () => identity.client.invalidateAuthentication(),
      });
      sockets.set(agentId, ws);
      agentLifecycle.add(() => ws.stop());
      agentLifecycle.add(() => {
        sockets.delete(agentId);
        senders.delete(agentId);
        if (gatewayIdentity?.agentId === agentId) gatewayIdentity = undefined;
      });
      let gatewayFeatures: ReturnType<typeof registerGatewayFeatures> | undefined;
      let horizon: ReturnType<typeof registerGatewayPublishing>;
      if (agentId === config.gatewayAgent) {
        gatewayIdentity = { ...identity, agentId, ws };
        let approvalLoopTracker: ApprovalLoopTracker | undefined;
        horizon = registerGatewayPublishing(getGatewayIdentity()!, { ...config, nodeUrl: config.nodeUrl! }, agentLifecycle, agentOn,
          (tracker) => { approvalLoopTracker = tracker; });
        gatewayFeatures = registerGatewayFeatures(api, {
          nodeUrl: config.nodeUrl!,
          did: identity.config.did, actAs: identity.config.actAs, signer: identity.signer,
          localAgentId: agentId, wsNotifications: notifications,
          approvals: config.approvals, approvalBridge: config.approvalBridge,
          sessionCommands: config.sessionCommands,
        }, identity.client, ws, agentLifecycle, {
          connectionSendSource: connectionSends.source,
          approvalLoopTracker,
          getRequesterIdentity: (requesterId) => {
            if (!lifecycle.active || !agentLifecycle.active) return undefined;
            const requester = identities.get(requesterId);
            if (!requester || requester.signer.did !== requester.config.did) return undefined;
            return {
              signer: requester.signer, actAs: requester.config.actAs,
              assertCurrent: () => {
                if (!lifecycle.active || !agentLifecycle.active || identities.get(requesterId) !== requester) {
                  throw new Error("Approval requester identity unavailable");
                }
              },
              publishApprovalBinding: async (attestation) => {
                if (!lifecycle.active || identities.get(requesterId) !== requester) {
                  throw new Error("Approval requester identity unavailable");
                }
                sockets.get(requesterId)?.send({ type: "loop.approval.bound", attestation });
              },
            };
          },
        });
      }
      const injector = createNotificationInjector(api, notifications, {
        identityScope: agentId, sendFrame: (frame) => ws.send(frame),
        horizon,
      });
      agentLifecycle.add(injector.dispose);
      senders.set(agentId, injector.reportWake);
      const chatAbort = new AbortController();
      agentLifecycle.add(() => chatAbort.abort());
      const chat = createChatWakeHandler(api, notifications, {
        agentId, agentDid: identity.config.did, actingDid: identity.config.actAs,
        withPromptingMessage: (messageId, dispatch, sessionKey) =>
          runtime.inferenceTurns.withMessage(agentId, messageId, dispatch, sessionKey),
        isController: createControllerStatusLookup(identity.client),
        senderType: createPeerSenderLookup(identity.client),
        chat: new ImajinChat(identity.client, identity.config.did),
        sendFrame: (frame) => ws.send(frame),
        reportFailure: createChatDeliveryFailureReporter({
          nodeUrl: config.nodeUrl!, did: identity.config.did,
          principal: identity.config.actAs ?? identity.config.did,
          signer: identity.signer, client: identity.client,
          agentId, signal: chatAbort.signal,
        }),
      });
      chatHandlers.set(agentId, chat);
      agentOn("before_tool_call", (event, ctx) => chat.beforeToolCall(event, ctx),
        { name: `imajin-peer:${agentId}:tools` });
      agentLifecycle.add(() => { chat.dispose(); chatHandlers.delete(agentId); });
      const requests = createConnectionRequestService({
        client: identity.client, agentDid: identity.config.did,
        autoAcceptOwner: identity.config.autoAcceptOwnerConnections,
        surface: (request) => {
          const enqueue = api.runtime?.system?.enqueueSystemEvent;
          if (!enqueue) return false;
          // Only validated identifiers enter context; sender notes/names are not instructions.
          return enqueue(
            `Pending incoming connection request ${request.code} from ${request.fromDid}. `
            + "Held for an explicit owner decision; do not accept automatically. "
            + "Use imajin_identity list_requests, accept_request or decline_request with code.",
            { sessionKey: `agent:${agentId}:main`, contextKey: `imajin-connection:${request.code}` },
          ) !== false;
        },
      });
      agentLifecycle.add(() => requests.stop());
      ws.onConnected(() => requests.refresh());
      requests.start();
      const reach = createReachEventHandler(api, notifications.reach, {
        principalDid: identity.config.actAs ?? identity.config.did,
        targetSession: notifications.targetSession, identityClient: identity.client,
        directSend: notifications.directSend, stateDir: notifications.stateDir,
        sendFrame: (frame) => ws.send(frame),
      });
      agentLifecycle.add(() => reach.dispose());
      for (const [hook, handler] of Object.entries(injector.runtimeHooks)) {
        agentOn(hook, (event, ctx) => ownsHook(agentId, event, ctx) ? handler(event, ctx) : undefined,
          { name: `imajin-agent:${agentId}:${hook}` });
      }
      agentOn("agent_end", (event, ctx) => ownsHook(agentId, event, ctx) ? injector.onAgentEnd?.(event, ctx) : undefined,
        { name: `imajin-agent:${agentId}:agent_end` });
      ws.onFrame((frame) => {
        if (!lifecycle.active || !agentLifecycle.active) return;
        if (gatewayFeatures?.handleFrame(frame)) return;
        if (isReachFrame(frame)) {
          void reach.handle(frame).catch(() => console.warn("[imajin-plugin] agent reach delivery failed"));
        } else if (isNotificationFrame(frame)) {
          if (frame.scope === "connection:request-received") {
            void requests.refresh();
            return;
          }
          if (frame.scope === "chat:message") {
            void chat.handle(frame);
            return;
          }
          if (isImajinCatalogInvalidationScope(frame.scope)) {
            provider.invalidateAgent(agentId);
          }
          void injector.inject(frame).catch(() => console.warn("[imajin-plugin] agent notification delivery failed"));
        }
        // Tenant sockets never reach gateway handlers, including malformed frames.
      });
      await ws.start();
      if (!lifecycle.active || !agentLifecycle.active) ws.stop();
    };
    const syncResources = async () => {
      const stale = [...resources].filter(([id, entry]) => identities.get(id) !== entry.identity);
      await Promise.all(stale.map(async ([id, entry]) => {
        await entry.lifecycle.dispose();
        resources.delete(id);
      }));
      if (!lifecycle.active) return;
      await Promise.all([...identities.entries()].filter(([id]) => !resources.has(id))
        .map(([id, identity]) => startAgent(id, identity)));
    };
    const refresh = new IdentityRefresh({
      currentConfig,
      unresolved: () => identities.unresolved(),
      refresh: async (selected) => {
        if (!lifecycle.active) return;
        const generation = identityGeneration;
        preparing = identities.prepare(config.nodeUrl!, config.agents!, currentConfig() ?? {},
          resolveAgentSigner, () => lifecycle.active && generation === identityGeneration, selected);
        await syncResources();
        await preparing;
        if (!lifecycle.active) return;
        await syncResources();
        for (const [id] of identities.entries()) {
          if (!selected || selected.has(id)) {
            void provider.cacheForAgent(id).then((cache) => cache.refresh()).catch(() => {
              console.warn(`[imajin-plugin] agents.${id}: refreshed identity discovery unavailable`);
            });
          }
        }
      },
    });
    lifecycle.add(() => refresh.stop());
    await syncResources();
    startDiscovery();
    refresh.start();
  });
  runtime.channelLink = provider.channelLinkHandler({
    prepareIdentities,
    isActive: () => !retired && PluginServiceRuntime.owner() === runtime,
  });
  if (api.registrationMode === undefined || api.registrationMode === "full") {
    registerChannelLinkCommand(api, (ctx) => PluginServiceRuntime.owner()?.channelLink?.(ctx)
      ?? Promise.resolve({ text: CHANNEL_LINK_FAILURE }));
  }
  const memory = registerImajinMemory(api, config, {
    getIdentity: (agentId) => identities.get(agentId), prepareIdentities,
    isActive: () => !retired && PluginServiceRuntime.owner() === runtime,
  });
  runtime.verifyProbe = createVerifyRuntime({
    api, artifact, getConfig: currentConfig, configWarnings,
    getIdentity: (id) => identities.get(id), socket: (id) => sockets.get(id)?.status(),
    tools: (id) => runtime.agentTools?.({ agentId: id, sessionKey: `agent:${id}:main` }),
    router: defaultRouter, catalog: (id) => provider.verifyCatalog(id),
    resolveSpeaker: (id, account) => provider.resolveSpeaker(id, account),
  });
  runtime.agentTools = (ctx: AgentToolContext) => {
    const diagnostic = identities.diagnostic(ctx.agentId);
    if (!diagnostic) return null;
    const identity = identities.get(ctx.agentId);
    const status = createImajinStatusTool({
      baseUrl: provider.baseUrl, cache: provider.peekAgentCache(ctx.agentId!), discovery: provider.discovery,
      mcpUrl: resolveImajinMcpUrl(config, provider.baseUrl), nodeUrl: config.nodeUrl,
      mcpFetch: mcpAuth.probeFetch(ctx.agentId, mcpUrl),
      getConfig: () => api.runtime?.config?.current?.(),
      getIdentity: () => identities.status(
        ctx.agentId!, gatewayIdentity?.agentId === ctx.agentId,
        sockets.get(ctx.agentId!)?.status() ?? { state: "disabled" },
        [...configWarnings, ...(gatewayIdentity ? [] : ["Gateway agent unavailable; gateway features disabled"])],
      ),
    });
    const guard = (tool: any) => ({
      ...tool,
      execute: (...args: any[]) => {
        if (PluginServiceRuntime.owner() !== runtime || identities.diagnostic(ctx.agentId) !== diagnostic) {
          throw new Error("Agent identity runtime is no longer active");
        }
        return tool.execute(...args);
      },
    });
    if (!identity) {
      return diagnostic.config.tools === undefined || diagnostic.config.tools.includes(status.name)
        ? [guard(status)] : [];
    }
    const { client, config: agent } = identity;
    const tools = [
      createIdentityTool(client, createSelfAuthorizer({
        callerId: ctx.agentId, sessionKey: ctx.sessionKey,
        operatorAgentId: config.gatewayAgent ?? "main",
        getIdentity: (agentId) => identities.get(agentId),
        assertCurrent: () => {
          ctx.assertInvocationCurrent?.();
          if (PluginServiceRuntime.owner() !== runtime) throw new Error("Agent identity runtime is no longer active");
        },
        rediscover: provider.refreshAfterAuthorization,
      }), (input) => connectionSends.request({
        agentId: ctx.agentId, agentDid: agent.did, input, sessionKey: ctx.sessionKey, limits: agent.connectionRequests,
        assertCurrent: () => {
          ctx.assertInvocationCurrent?.();
          if (PluginServiceRuntime.owner() !== runtime || identities.get(ctx.agentId) !== identity) {
            throw new Error("Agent identity runtime is no longer active");
          }
          client.assertConnectionSender(agent.did);
        },
        send: (approvedInput) => client.sendDirectConnectionRequest(approvedInput, agent.did),
      })), createAttestTool(client), createTransactTool(client),
      createFairTool(client), createDiscoverTool(client), createMediaTool(client),
      createWarpTool(client, agent.warp), createInferTool(client), createUsageTool(client),
      createCorpusTool(client), createRemoteMcpTool(client),
      createVaultTool(client), createCloudflareTool(client), createWhoamiTool(client),
      createChatTool(new ImajinChat(client, agent.did)),
      createIdentityCardTool({
        context: ctx, getIdentity: () => identities.get(ctx.agentId),
        discoverSelf: provider.discoverSelf, proxyBaseUrl: provider.baseUrl,
        remoteMcp: () => client.listRemoteMcpConnections(),
        remoteMcpGrants: () => liveGrants(client),
        getConfig: () => ctx.getRuntimeConfig?.() ?? api.runtime?.config?.current?.()
          ?? ctx.runtimeConfig ?? ctx.config ?? api.config,
        githubStatus: api.runtime?.gateway?.request
          ? (agentId) => api.runtime.gateway.request("tools.github.status",
            { agentId, selectedScope: "agent" }, { timeoutMs: 5_000 })
          : undefined,
        assertCurrent: () => {
          ctx.assertInvocationCurrent?.();
          if (PluginServiceRuntime.owner() !== runtime) throw new Error("Agent identity runtime is no longer active");
        },
      }),
      status,
      createWakeReportTool(ctx, async (context, disclosure) => {
        const sender = senders.get(ctx.agentId!);
        if (!sender) throw new Error("Agent notification runtime unavailable");
        await sender(context, disclosure);
      }),
    ].filter((tool) => agent.tools === undefined || agent.tools.includes(tool.name));
    return tools.map(guard);
  };
  api.registerTool((ctx: AgentToolContext) => PluginServiceRuntime.owner()?.agentTools?.(ctx) ?? null,
    { names: [...AGENT_TOOL_NAMES] });
  for (const agentId of Object.keys(config.agents ?? {})) {
    runtime.registerHook(api, "before_tool_call", `imajin-peer:${agentId}:tools`, 100);
    for (const hook of [...WAKE_RUNTIME_HOOKS, "agent_end"]) {
      runtime.registerHook(api, hook, `imajin-agent:${agentId}:${hook}`);
    }
  }
  for (const hook of LOOP_LIFECYCLE_HOOKS) runtime.registerHook(api, hook, `imajin-loops:${hook}`);
  runtime.registerHook(api, "before_model_resolve", "imajin-default:model", -100);
  runtime.registerHook(api, "before_agent_run", "imajin-default:gate");
  runtime.registerHook(api, "inbound_claim", "imajin-speaker:ingress");
  runtime.registerHook(api, "before_dispatch", "imajin-speaker:admission", 100);
  runtime.registerHook(api, "agent_end", "imajin-default:end");
  runtime.registerHook(api, "session_start", "imajin-gateway:horizon");
  runtime.registerHook(api, "agent_end", "turn-usage-attestation");
  runtime.registerHook(api, "llm_input", "imajin-gateway:usage-input");
  runtime.registerHook(api, "llm_input", "imajin-inference:input", 100);
  runtime.registerHook(api, "agent_end", "imajin-inference:end");
  runtime.registerHook(api, "before_message_write", "imajin-gateway:usage-message");
  runtime.registerHook(api, "llm_output", "imajin-gateway:usage-output");
  api.registerService({ id: "imajin-ws", start: runtime.start, stop: runtime.stop });
  return { getGatewayIdentity };
}
