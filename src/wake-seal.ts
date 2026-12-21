import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { SecretRef } from "openclaw/plugin-sdk/secret-input-runtime";
import { AgentIdentities, type AgentIdentityConfig } from "./agent-identities.js";
import type { ImajinClient } from "./client.js";

const FAILURE = "Wake hook sealing failed; inspect the purpose-bound grant and sealed store without printing credentials";
const TIMEOUT_MS = 30_000;

type SealStage = "config-shape" | "identity-prepare" | "grant-lookup" | "fetch" | "store-write" | "ack";

class WakeSealError extends Error {
  constructor(readonly stage: SealStage) {
    super(`${FAILURE}; [imajin-wake] failed at: ${stage}`);
  }
}

/** Only the default store is writable by `openclaw secrets store set`. */
function wakeStoreRef(value: unknown): value is SecretRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return ref.source === "store" && ref.provider === "default"
    && typeof ref.id === "string" && /^[A-Z][A-Z0-9_]*$/.test(ref.id)
    && ref.id.trim() === ref.id
    && Object.keys(ref).every((key) => ["source", "provider", "id"].includes(key));
}

/** Core accepts the renderer's exact env template, not a plugin SecretRef. */
function matchingWakeTokens(hookToken: unknown, hooksToken: unknown): hookToken is SecretRef {
  return wakeStoreRef(hookToken) && hooksToken === "${" + hookToken.id + "}";
}

function usableGrant(grant: any, purpose: string, did: string): boolean {
  // The current kernel summary omits granteeDid; the self-session list and
  // fetch enforce it server-side. Refuse contradictory future metadata.
  return grant?.purpose === purpose && grant.status === "active"
    && (grant.granteeDid === undefined || grant.granteeDid === did)
    && !grant.consumedAt
    && (grant.expiresAt === null || grant.expiresAt === undefined
      || (typeof grant.expiresAt === "string" && Date.parse(grant.expiresAt) > Date.now()));
}

function validDelivery(delivery: any, purpose: string): boolean {
  return delivery?.ok === true && delivery.purpose === purpose
    && typeof delivery.value === "string" && !!delivery.value.trim();
}

function requireHttps(nodeUrl: string): void {
  const url = new URL(nodeUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(FAILURE);
  }
}

/** No shell, response output, or secret-bearing argv/environment. */
export async function writeWakeStore(id: string, value: string): Promise<void> {
  try {
    const cli = process.argv[1];
    if (!cli || !isAbsolute(cli)) throw new Error(FAILURE);
    await new Promise<void>((resolve, reject) => {
      const env = { ...process.env };
      delete env.IMAJIN_AGENT_TOKEN;
      delete env.IMAJIN_WAKE_HOOK_TOKEN;
      // seal-wake runs inside the OpenClaw CLI: use that exact entry/runtime,
      // never search a possibly writable PATH for a different executable.
      const child = spawn(process.execPath, [cli, "secrets", "store", "set", id], {
        stdio: ["pipe", "ignore", "ignore"], env, timeout: TIMEOUT_MS,
      });
      child.on("error", () => reject(new Error(FAILURE)));
      child.stdin.on("error", () => {
        child.kill();
        reject(new Error(FAILURE));
      });
      child.on("close", (code) => code === 0 ? resolve() : reject(new Error(FAILURE)));
      child.stdin.end(value);
    });
  } catch {
    throw new Error(FAILURE);
  }
}

/** Same agent session as tools/WS; self suppresses both personal and org actAs. */
export async function sealWakeHook(input: {
  nodeUrl: string;
  agentDid: string;
  hookToken: unknown;
  hooksToken: unknown;
  client: Pick<ImajinClient, "requestRaw">;
}, writeStore = writeWakeStore): Promise<void> {
  let stage: SealStage = "config-shape";
  try {
    requireHttps(input.nodeUrl);
    if (!matchingWakeTokens(input.hookToken, input.hooksToken)) throw new Error(FAILURE);
    const purpose = `openclaw-wake:${input.agentDid}`;
    const request = async (path: string, method: "GET" | "POST" = "GET", body?: unknown) => {
      const response = await input.client.requestRaw(path, {
        method, body, onBehalfOf: "self", redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status < 200 || response.status >= 300) throw new Error(FAILURE);
      return JSON.parse(response.text);
    };
    stage = "grant-lookup";
    const result = await request(`/api/vault/delegation/grants?purpose=${encodeURIComponent(purpose)}`);
    if (!Array.isArray(result?.grants)) throw new Error(FAILURE);
    const matches = result.grants.filter((grant: any) => usableGrant(grant, purpose, input.agentDid));
    if (matches.length !== 1 || typeof matches[0].grantId !== "string" || !matches[0].grantId) {
      throw new Error(FAILURE);
    }
    const path = `/api/vault/delegation/grants/${encodeURIComponent(matches[0].grantId)}`;
    stage = "fetch";
    const delivery = await request(`${path}/fetch`, "POST");
    if (!validDelivery(delivery, purpose)) throw new Error(FAILURE);
    stage = "store-write";
    try {
      await writeStore(input.hookToken.id, delivery.value);
    } finally {
      delivery.value = undefined;
    }
    stage = "ack";
    await request(`${path}/ack`, "POST", { outcome: "used" });
  } catch {
    // Never expose HTTP, SDK, parser, or subprocess errors (including causes).
    throw new WakeSealError(stage);
  }
}

interface CliCommand {
  command: (name: string) => CliCommand;
  description: (description: string) => CliCommand;
  option: (flags: string, description: string, defaultValue: string) => CliCommand;
  action: (handler: (options: { agent: string }) => Promise<void>) => unknown;
}

export function registerWakeSealCli(api: {
  registerCli?: (registrar: (ctx: { program: CliCommand; config: any }) => void,
    options: { commands: string[]; descriptors: object[] }) => void;
}, config: { nodeUrl?: string; agents?: Record<string, AgentIdentityConfig> },
registerAdditional?: (imajin: any, hostConfig: unknown) => void): void {
  api.registerCli?.(({ program, config: hostConfig }) => {
    const imajin = program.command("imajin").description("Imajin agent administration");
    registerAdditional?.(imajin, hostConfig);
    imajin.command("seal-wake").description("Seal this agent's purpose-bound wake hook grant")
      .option("--agent <id>", "Local agent map entry", "main")
      .action(async ({ agent }) => {
        const identities = new AgentIdentities();
        let stage: SealStage = "config-shape";
        try {
          requireHttps(config.nodeUrl ?? "");
          const entry = Object.hasOwn(config.agents ?? {}, agent) ? config.agents![agent] : undefined;
          if (!entry || !matchingWakeTokens(entry.wsNotifications?.hookToken, hostConfig?.hooks?.token)) {
            throw new Error(FAILURE);
          }
          stage = "identity-prepare";
          await identities.prepare(config.nodeUrl!, config.agents!, hostConfig, undefined,
            undefined, new Set([agent]));
          const identity = identities.get(agent);
          if (!identity) throw new Error(FAILURE);
          await sealWakeHook({
            nodeUrl: config.nodeUrl!, agentDid: identity.config.did,
            hookToken: entry.wsNotifications.hookToken, hooksToken: hostConfig.hooks.token,
            client: identity.client,
          });
          console.log("[imajin-wake] wake hook sealed and grant acknowledged; restart the gateway");
        } catch (error) {
          throw new WakeSealError(error instanceof WakeSealError ? error.stage : stage);
        } finally {
          identities.clear();
        }
      });
  }, {
    commands: ["imajin"],
    descriptors: [{ name: "imajin", description: "Imajin agent administration", hasSubcommands: true }],
  });
}
