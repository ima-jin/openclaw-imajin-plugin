import type { AgentIdentity } from "./agent-identities.js";
import { signMessage } from "./approval-bridge.js";
import { InferenceAuthError } from "./inference-auth.js";
import { delegatedSection } from "./identity-card-delegated.js";
import { remoteMcpRows, type RemoteMcpSnapshot } from "./identity-card-remote-mcp.js";
import type { RemoteMcpConnection } from "./remote-mcp.js";
import {
  channelRows, githubRow, inferenceRow, mcpRow, publicText, record, row,
  type CardContext, type ConnectorRow, type ConfigScope,
} from "./identity-card-facts.js";

// Live observations (including delegated discovery) must not keep an identity-card turn pending indefinitely.
interface CardOptions {
  context: CardContext;
  getIdentity: () => AgentIdentity | undefined;
  discoverSelf: (agentId: string) => Promise<unknown>;
  getConfig: () => unknown;
  proxyBaseUrl: string;
  githubStatus?: (agentId: string) => Promise<unknown>;
  remoteMcp?: () => Promise<{ connections: RemoteMcpConnection[] }>;
  remoteMcpGrants?: () => Promise<NonNullable<RemoteMcpSnapshot["grants"]>>;
  assertCurrent?: () => void;
}

class CardTimeout extends Error {
  constructor(probe: string, timeoutMs: number) {
    super(`${probe} timed out after ${timeoutMs}ms`);
  }
}

async function bounded<T>(probe: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CardTimeout(probe, timeoutMs)), timeoutMs);
      }),
      Promise.resolve().then(run),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function configuredScope(authority: unknown): ConfigScope | null {
  if (authority === "org-held" || authority === "member-grant") return "org";
  if (authority === "own-key") return "agent";
  if (authority === "delegated") return "user";
  return null;
}

function connectorRows(connectors: unknown[], mapping: ConnectorRow): ConnectorRow[] {
  return connectors.map((raw) => {
    const connector = record(raw);
    const provider = publicText(connector.provider) ?? "unknown connector";
    const scope = configuredScope(connector.authority);
    return row(provider, {
      configured: typeof connector.configured === "boolean" ? connector.configured : null,
      configScope: scope ?? "agent", selectedScope: scope ?? "agent",
      owner: publicText(record(connector.billedPrincipal).did ?? connector.ownerDid),
      provider: connector.family === "anthropic" || connector.family === "openai-compatible" ? mapping.provider : null,
      route: connector.family === "anthropic" || connector.family === "openai-compatible" ? mapping.route : null,
      effective: scope ?? "agent",
      reason: "Kernel discovery observed configuration/authority, not outbound service identity or a successful service call",
      details: {
        authority: publicText(connector.authority), family: publicText(connector.family),
        grantStatus: publicText(connector.grantStatus), usable: typeof connector.usable === "boolean" ? connector.usable : null,
        selectedModels: Array.isArray(connector.selectedModels) ? connector.selectedModels.map(publicText).filter(Boolean) : [],
        usableModels: Array.isArray(connector.usableModels) ? connector.usableModels.map(publicText).filter(Boolean) : [],
        reasonCode: publicText(record(connector.reason).code),
        evidence: { kernel: "Observed live", route: mapping.route ? "From config" : "Unverified", outboundIdentity: "Unverified" },
      },
    });
  });
}

async function kernelSnapshot(options: CardOptions, identity: AgentIdentity) {
  try {
    // Covers the entire discovery path, including app-token mint and signing.
    const body = record(await bounded("Kernel self-discovery", 20_000,
      () => options.discoverSelf(options.context.agentId!)));
    const principal = record(body.identity);
    if (principal.did !== identity.config.did || (principal.actAs ?? null) !== (identity.config.actAs ?? null)
      || !Array.isArray(body.connectors) || !Array.isArray(body.usableModels)) {
      return { reason: "Kernel self-discovery identity/context mismatch or malformed response", status: null, body: null };
    }
    return { reason: "Calling-agent app-token self-discovery", status: 200, body };
  } catch (error) {
    const status = error instanceof InferenceAuthError ? error.status ?? null : null;
    if (error instanceof CardTimeout) return { reason: error.message, status, body: null };
    return { reason: status ? `Kernel self-discovery unavailable (HTTP ${status})` : "Kernel self-discovery unavailable",
      status, body: null };
  }
}

type KernelSnapshot = Awaited<ReturnType<typeof kernelSnapshot>>;

function mergeKernelRows(rows: ConnectorRow[], snapshot: KernelSnapshot, mapping: ConnectorRow): void {
  const gatewayRows = new Map(rows.map((entry) => [entry.connector.toLowerCase(), entry]));
  for (const connector of connectorRows(snapshot.body?.connectors ?? [], mapping)) {
    const gatewayRow = gatewayRows.get(connector.connector.toLowerCase());
    if (gatewayRow) {
      gatewayRow.details = { ...gatewayRow.details, kernel: {
        configured: connector.configured, owner: connector.owner, ...connector.details,
      } };
    } else {
      rows.push(connector);
    }
  }
  for (const name of ["Warp", "Anthropic"]) {
    if (!rows.some((entry) => entry.connector.toLowerCase() === name.toLowerCase())) {
      rows.push(row(name, { reason: snapshot.body ? "Not advertised by kernel self-discovery" : snapshot.reason,
        details: { status: snapshot.status } }));
    }
  }
}

function buildCard(options: CardOptions, identity: AgentIdentity, config: unknown, snapshot: KernelSnapshot, github: unknown, githubReason: string | undefined, remote: RemoteMcpSnapshot) {
  const inference = inferenceRow(config, options.context, options.proxyBaseUrl);
  // Registered kernel connectors map through imajin, not an unrelated direct provider.
  const mapping = inferenceRow(config, {
    agentId: options.context.agentId, activeModel: { provider: "imajin" },
  }, options.proxyBaseUrl);
  const picked = snapshot.body?.usableModels.find((model: unknown) => record(model).picked === true);
  inference.details = { ...inference.details, kernelPick: picked ? {
    model: publicText(record(picked).id), connector: publicText(record(picked).connector),
    owner: publicText(record(picked).credentialDid),
    evidence: "Kernel catalog pick, not observed provider egress",
  } : null };
  const rows = [
    row("Imajin kernel", {
      configured: true, configScope: "agent", selectedScope: "agent",
      owner: snapshot.body ? identity.config.actAs ?? identity.config.did : null,
      outboundIdentity: snapshot.body ? identity.config.did : null,
      effective: snapshot.body ? "agent" : null,
      grade: snapshot.body ? "Observed live" : "Unverified",
      reason: snapshot.reason, details: { status: snapshot.status },
    }),
    inference, mcpRow(config), githubRow(config, options.context, github),
    ...channelRows(config, options.context),
  ];
  if (githubReason) rows[3].reason += `; ${githubReason}`;
  mergeKernelRows(rows, snapshot, mapping);
  rows.push(...remoteMcpRows(remote));
  const delegated = delegatedSection(snapshot.body);
  rows.push(...delegated.rows);
  const principal = record(snapshot.body?.identity);
  return {
    kind: "imajin.identity-card",
    agentId: options.context.agentId,
    ...(delegated.status ? { delegatedConnectorsStatus: delegated.status } : {}),
    identity: {
      did: publicText(principal.did), handle: publicText(principal.handle), kind: publicText(principal.kind),
      tier: publicText(principal.tier), actAs: publicText(principal.actAs),
      grade: snapshot.body ? "Observed live" : "Unverified", reason: snapshot.reason,
    },
    rows: rows.map((entry) => ({
      ...entry,
      flagged: entry.flagged || (entry.outboundIdentity !== null && entry.outboundIdentity !== identity.config.did)
        || (entry.selectedScope !== null && entry.effective !== null && entry.selectedScope !== entry.effective),
    })),
  };
}
/** Data only: no chat card, receipts, credential reads, config writes or shell. */
export function createIdentityCardTool(options: CardOptions) {
  return {
    name: "imajin_identity_card",
    label: "Imajin Identity Card",
    description: "One calling-agent signed identity card: kernel self-discovery, connector authority, gateway provider/route, channel bindings and GitHub selected versus effective identity. GitHub API evidence is graded Verified when access was granted, not verified in this call. Grades never imply unobserved egress.",
    parameters: { type: "object" as const, properties: {}, additionalProperties: false },
    async execute(_id?: string, params: unknown = {}) {
      try {
        return await bounded("Identity card", 30_000, async () => {
          if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length) {
            return result({ error: "This tool accepts no arguments" });
          }
          options.assertCurrent?.();
          const identity = options.getIdentity();
          const { agentId, sessionKey } = options.context;
          if (!agentId || !identity || identity.signer.did !== identity.config.did
            || (sessionKey !== undefined && !sessionKey.startsWith(`agent:${agentId}:`))) {
            return result({ error: "Calling-agent signing identity unavailable" });
          }
          const config = options.getConfig();
          // Parallel and independently bounded: never delay discovery/GitHub/signing.
          const remote = bounded("Remote MCP discovery", 5_000, async () =>
            options.remoteMcp ? (await options.remoteMcp()).connections : null).catch(() => null);
          const grants = bounded("Remote MCP grants", 5_000, async () =>
            options.remoteMcpGrants ? await options.remoteMcpGrants() : null).catch(() => null);
          const snapshot = await kernelSnapshot(options, identity);
          let github: unknown;
          let githubReason: string | undefined;
          try {
            github = await bounded("GitHub status", 5_000, async () => options.githubStatus?.(agentId));
          } catch (error) {
            // Never return raw RPC exception details.
            githubReason = error instanceof CardTimeout ? error.message : "GitHub status probe unavailable";
          }
          const payload = buildCard(options, identity, config, snapshot, github, githubReason,
            { connections: await remote, grants: await grants });
          options.assertCurrent?.();
          if (options.getIdentity() !== identity) return result({ error: "Calling-agent signing identity changed" });
          const signed = await bounded("Identity card signing", 5_000,
            () => signMessage(payload, { did: identity.config.did, type: "agent", signer: identity.signer }));
          options.assertCurrent?.();
          if (options.getIdentity() !== identity) return result({ error: "Calling-agent signing identity changed" });
          return result(signed);
        });
      } catch {
        return result({ error: "Identity card unavailable" });
      }
    },
  };
}

function result(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], details: data };
}
