import { join } from "node:path";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import type { SecretRef } from "openclaw/plugin-sdk/secret-input-runtime";
import { ImajinClient, validateDid, type ImajinSigner } from "./client.js";
import type { WsNotificationsConfig } from "./notification-injector.js";
import type { WarpToolConfig } from "./tools.js";
import { buildStatusIdentity } from "./status-identity.js";
import type { WsServiceStatus } from "./ws-service.js";
import { validConnectionRequestLimits, type ConnectionRequestLimits } from "./connection-send.js";

export const AGENT_TOOL_NAMES = [
  "imajin_status", "imajin_identity", "imajin_identity_card", "imajin_attest", "imajin_transact",
  "imajin_fair", "imajin_discover", "imajin_media", "imajin_warp",
  "imajin_infer", "imajin_usage", "imajin_vault", "imajin_cloudflare",
  "imajin_chat", "imajin_wake_report", "imajin_whoami", "imajin_corpus", "imajin_remote_mcp",
] as const;

export interface AgentIdentityConfig {
  did: string;
  keypair: SecretRef;
  actAs?: string;
  /** Default on; only live kernel controllers' incoming requests qualify. */
  autoAcceptOwnerConnections?: boolean;
  connectionRequests?: ConnectionRequestLimits;
  /** Omitted permits all primitive tools; [] permits none. */
  tools?: string[];
  warp?: WarpToolConfig;
  wsNotifications?: WsNotificationsConfig;
}

async function resolveWithDeadline(resolve: () => Promise<ImajinSigner>): Promise<ImajinSigner> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      resolve(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Identity resolution timed out")), 20_000);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface AgentIdentity {
  config: AgentIdentityConfig;
  client: ImajinClient;
  signer: ImajinSigner;
}

const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Kernel key-backed DIDs are did:imajin:base58(publicKey), not config labels. */
export function publicKeyDid(publicKey: string): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let number = BigInt(`0x${publicKey}`);
  let encoded = "";
  while (number > 0n) {
    encoded = alphabet[Number(number % 58n)] + encoded;
    number /= 58n;
  }
  const leadingZeros = /^(?:00)*/.exec(publicKey)?.[0].length ?? 0;
  return `did:imajin:${"1".repeat(leadingZeros / 2)}${encoded}`;
}

/** Only sealed store / vault-backed exec providers, never inline/env/file keys. */
export function isSealedKeyRef(value: unknown): value is SecretRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return Object.keys(ref).every((key) => ["source", "provider", "id"].includes(key))
    && (ref.source === "store" || ref.source === "exec")
    && typeof ref.provider === "string" && ref.provider.trim().length > 0
    && typeof ref.id === "string" && ref.id.trim().length > 0;
}

export function validAgentConfig(agentId: string, value: unknown): value is AgentIdentityConfig {
  if (!AGENT_ID.test(agentId) || !value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return Object.keys(entry).every((key) => ["did", "keypair", "actAs", "tools", "warp", "wsNotifications", "autoAcceptOwnerConnections", "connectionRequests"].includes(key))
    && typeof entry.did === "string" && validateDid(entry.did)
    && isSealedKeyRef(entry.keypair)
    && (entry.actAs === undefined || (typeof entry.actAs === "string" && validateDid(entry.actAs)))
    && (entry.autoAcceptOwnerConnections === undefined || typeof entry.autoAcceptOwnerConnections === "boolean")
    && (entry.connectionRequests === undefined || validConnectionRequestLimits(entry.connectionRequests))
    && (entry.tools === undefined || (Array.isArray(entry.tools)
      && entry.tools.every((name) => AGENT_TOOL_NAMES.includes(name))
      && new Set(entry.tools).size === entry.tools.length));
}

/** Resolve a fresh provider value; catch at the caller without logging SDK errors/values. */
export async function resolveAgentSigner(
  config: unknown, ref: SecretRef, did: string,
): Promise<ImajinSigner> {
  if (!isSealedKeyRef(ref)) throw new Error("Sealed identity reference required");
  const { resolveSecretRefValues } = await import("openclaw/plugin-sdk/secret-ref-runtime");
  const resolved = await resolveSecretRefValues([ref], { config, env: process.env });
  if (resolved.size !== 1) throw new Error("Identity reference unavailable");
  const raw = resolved.values().next().value;
  return signerFromValue(raw, did);
}

/** Validate private material without allowing parser/provider diagnostics to escape. */
export async function signerFromValue(raw: unknown, did: string): Promise<ImajinSigner> {
  try {
    return await parseSigner(raw, did);
  } catch {
    throw new Error("Identity keypair unavailable");
  }
}

async function parseSigner(raw: unknown, did: string): Promise<ImajinSigner> {
  const key = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (key?.did !== did || !/^[a-f0-9]{64}$/i.test(key.privateKey)
    || !/^[a-f0-9]{64}$/i.test(key.publicKey)) {
    throw new Error("Identity reference does not match configured DID/keypair");
  }
  if (publicKeyDid(key.publicKey) !== did) throw new Error("Identity public key does not match DID");
  const ed = await import("@noble/ed25519");
  const privateBytes = Buffer.from(key.privateKey, "hex");
  const publicBytes = await ed.getPublicKeyAsync(privateBytes);
  if (Buffer.from(publicBytes).toString("hex") !== key.publicKey.toLowerCase()) {
    privateBytes.fill(0);
    throw new Error("Identity reference public key mismatch");
  }
  return {
    did,
    publicKey: key.publicKey.toLowerCase(),
    signChallenge: async (challenge) =>
      Buffer.from(await ed.signAsync(new TextEncoder().encode(challenge), privateBytes)).toString("hex"),
  };
}

/** Never merges top-level identity, targets, reports, approvals, or state into an agent. */
export function agentNotifications(agentId: string, config: AgentIdentityConfig): WsNotificationsConfig {
  const notifications = config.wsNotifications;
  const scope = (key: string) => `agent:${agentId}:${key.replace(/^agent:[^:]*:/, "")}`;
  const targetSession = scope(notifications?.targetSession?.trim() || `agent:${agentId}:warp-events`);
  const stateRoot = notifications?.stateDir ?? join(homedir(), ".openclaw", "imajin-agents");
  return {
    ...notifications,
    targetSession,
    wakeSessionKey: scope(notifications?.wakeSessionKey?.trim() || targetSession),
    hookAgentId: agentId,
    stateDir: join(stateRoot, agentId),
  };
}

export class AgentIdentities {
  private readonly identities = new Map<string, AgentIdentity>();
  private readonly diagnostics = new Map<string, { config: AgentIdentityConfig; warnings: string[] }>();
  private readonly configurations = new Map<string, { nodeUrl: string; config: AgentIdentityConfig }>();

  async prepare(
    nodeUrl: string,
    agents: Record<string, AgentIdentityConfig>,
    hostConfig: unknown,
    resolveSigner = resolveAgentSigner,
    active = () => true,
    selected?: ReadonlySet<string>,
  ): Promise<void> {
    // Do not let two configured agents share a DID or reference accidentally.
    const didCounts = new Map<string, number>();
    const refCounts = new Map<string, number>();
    const entries = Object.entries(agents).filter(([id, entry]) => validAgentConfig(id, entry));
    if (!selected) {
      const validIds = new Set(entries.map(([id]) => id));
      for (const id of this.diagnostics.keys()) {
        if (!validIds.has(id)) {
          this.identities.delete(id);
          this.diagnostics.delete(id);
          this.configurations.delete(id);
        }
      }
    }
    const refKey = (entry: AgentIdentityConfig) => JSON.stringify([entry.keypair.source, entry.keypair.provider, entry.keypair.id]);
    for (const [, entry] of entries) {
      didCounts.set(entry.did, (didCounts.get(entry.did) ?? 0) + 1);
      refCounts.set(refKey(entry), (refCounts.get(refKey(entry)) ?? 0) + 1);
    }
    const selectedEntries = entries.filter(([id]) => !selected || selected.has(id));
    // Preserve startup's ordered sealed-provider reads during refresh as well.
    await selectedEntries.reduce((pending, [id, entry]) => pending.then(() => {
      if (!active()) return;
      return this.prepareAgent(nodeUrl, id, entry, hostConfig, resolveSigner, active,
        didCounts.get(entry.did) === 1 && refCounts.get(refKey(entry)) === 1);
    }), Promise.resolve());
  }

  private retire(id: string, config: AgentIdentityConfig) {
    this.identities.delete(id);
    this.configurations.delete(id);
    const diagnostic = { config, warnings: [] as string[] };
    this.diagnostics.set(id, diagnostic);
    return diagnostic;
  }

  private async prepareAgent(
    nodeUrl: string, id: string, entry: AgentIdentityConfig, hostConfig: unknown,
    resolveSigner: typeof resolveAgentSigner, active: () => boolean, unique: boolean,
  ): Promise<void> {
    const previous = this.identities.get(id);
    const unchanged = isDeepStrictEqual(this.configurations.get(id), { nodeUrl, config: entry });
    if (!unchanged || !unique) this.retire(id, entry);
    if (!unique) {
      this.diagnostics.get(id)!.warnings.push("Identity DID or key reference is shared; authenticated tools disabled");
      return;
    }
    try {
      const signer = await resolveWithDeadline(() => resolveSigner(hostConfig, entry.keypair, entry.did));
      if (!active()) return;
      // Re-read/validate every time, but a new signer closure for the same
      // verified key is not a new identity generation. Keep its session, bound
      // tools, catalog and socket. Missing public-key proof never permits reuse.
      if (unchanged && previous?.signer.publicKey && signer.did === entry.did
        && signer.publicKey === previous.signer.publicKey) return;
      const client = new ImajinClient({ nodeUrl, did: entry.did, actAs: entry.actAs, actAsHeader: "X-Acting-As", signer });
      this.retire(id, entry);
      this.identities.set(id, { config: entry, signer, client });
      this.configurations.set(id, { nodeUrl, config: structuredClone(entry) });
    } catch {
      // A refused/unavailable re-read retires even a previously healthy identity.
      // Provider errors can contain secret values. Deliberately value-free.
      if (!active()) return;
      this.retire(id, entry).warnings.push("Identity keypair unavailable; authenticated tools disabled");
      console.warn(`[imajin-plugin] agents.${id}: identity keypair unavailable (sealed reference resolution or validation failed); authenticated tools disabled`);
    }
  }

  unresolved(): Set<string> {
    return new Set([...this.diagnostics].filter(([, entry]) =>
      entry.warnings.includes("Identity keypair unavailable; authenticated tools disabled"),
    ).map(([id]) => id));
  }

  get(agentId: string | undefined): AgentIdentity | undefined {
    return agentId ? this.identities.get(agentId) : undefined;
  }

  entries(): IterableIterator<[string, AgentIdentity]> {
    return this.identities.entries();
  }

  diagnostic(agentId: string | undefined) {
    return agentId ? this.diagnostics.get(agentId) : undefined;
  }

  status(agentId: string, isGatewayAgent: boolean, ws?: WsServiceStatus, warnings: string[] = []) {
    const diagnostic = this.diagnostics.get(agentId);
    if (!diagnostic) return undefined;
    const { config } = diagnostic;
    return buildStatusIdentity({
      agentId, mode: "map", did: config.did, actAs: config.actAs, isGatewayAgent,
      keypairSource: `${config.keypair.source}:${config.keypair.id}`,
      client: this.get(agentId)?.client, ws,
      warnings: [...diagnostic.warnings, ...warnings],
    });
  }

  clear(): void {
    this.identities.clear();
    this.diagnostics.clear();
    this.configurations.clear();
  }
}
