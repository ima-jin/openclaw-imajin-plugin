import { open } from "node:fs/promises";
import { AgentIdentities, type AgentIdentityConfig } from "./agent-identities.js";
import { validateDid, type ImajinSigner } from "./client.js";

const PURPOSE = "agent-owner-claim:v1";
const MAX_LIFETIME_MS = 300_000;
const MAX_FILE_BYTES = 4096;
const FAILURE = "Owner claim refused; check the public challenge, selected agent, owner DID and sealed identity";
const FIELDS = ["purpose", "agentDid", "ownerDid", "nonce", "issuedAt", "expiresAt"] as const;

export interface OwnerClaimChallenge {
  purpose: typeof PURPOSE;
  agentDid: string;
  ownerDid: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
}

function publicDid(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && validateDid(value);
}

function canonicalTime(value: unknown): number {
  if (typeof value !== "string") throw new Error(FAILURE);
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) throw new Error(FAILURE);
  return time;
}

/** Exact public shape only: no arbitrary message signing or credential passthrough. */
export function ownerClaimChallenge(value: unknown, agentDid: string, ownerDid: string, now: number): OwnerClaimChallenge {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(FAILURE);
  const challenge = value as Record<string, unknown>;
  if (Object.keys(challenge).length !== FIELDS.length
    || !FIELDS.every((field) => Object.hasOwn(challenge, field))
    || challenge.purpose !== PURPOSE
    || !publicDid(challenge.agentDid) || challenge.agentDid !== agentDid
    || !publicDid(challenge.ownerDid) || challenge.ownerDid !== ownerDid
    || challenge.agentDid === challenge.ownerDid
    || typeof challenge.nonce !== "string" || !/^[a-f0-9]{64}$/.test(challenge.nonce)) {
    throw new Error(FAILURE);
  }
  const issued = canonicalTime(challenge.issuedAt);
  const expires = canonicalTime(challenge.expiresAt);
  if (!Number.isFinite(now) || issued > now || expires <= now
    || expires <= issued || expires - issued > MAX_LIFETIME_MS) throw new Error(FAILURE);
  return {
    purpose: PURPOSE, agentDid: challenge.agentDid, ownerDid: challenge.ownerDid,
    nonce: challenge.nonce, issuedAt: challenge.issuedAt as string, expiresAt: challenge.expiresAt as string,
  };
}

export function ownerClaimMessage(challenge: OwnerClaimChallenge): string {
  return JSON.stringify(FIELDS.map((field) => challenge[field]));
}

/** The capability is the agent's own signer, never an actAs signer or app JWT. */
export async function signOwnerClaim(
  input: unknown, signer: ImajinSigner, ownerDid: string, now = Date.now,
): Promise<OwnerClaimChallenge & { signature: string }> {
  try {
    const challenge = ownerClaimChallenge(input, signer.did, ownerDid, now());
    const signature = await signer.signChallenge(ownerClaimMessage(challenge));
    if (!/^[a-f0-9]{128}$/.test(signature)) throw new Error(FAILURE);
    // Secret providers may be slow; do not return an already expired proof.
    ownerClaimChallenge(challenge, signer.did, ownerDid, now());
    return { ...challenge, signature };
  } catch {
    // Provider, parser and signer errors may contain credentials. Never retain causes.
    throw new Error(FAILURE);
  }
}

async function readChallenge(path: string): Promise<unknown> {
  const file = await open(path, "r");
  try {
    if (!(await file.stat()).isFile()) throw new Error(FAILURE);
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_FILE_BYTES) throw new Error(FAILURE);
    return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
  } finally {
    await file.close();
  }
}

/** Registered under the existing operator CLI, not as a model-facing tool. */
export function addOwnerClaimCommand(
  imajin: any, config: { nodeUrl?: string; agents?: Record<string, AgentIdentityConfig> }, hostConfig: unknown,
): void {
  imajin.command("sign-owner-claim")
    .description("Countersign a public kernel owner-claim challenge with the selected agent key")
    .option("--agent <id>", "Exact local agent map entry", "main")
    .option("--challenge <path>", "Public kernel challenge JSON file")
    .option("--owner <did>", "Expected acting claimant DID (personal or organization)")
    .action(async (options: { agent: string; challenge?: string; owner?: string }) => {
      const identities = new AgentIdentities();
      try {
        if (!options.challenge || !publicDid(options.owner)
          || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(options.agent)
          || !Object.hasOwn(config.agents ?? {}, options.agent) || !config.nodeUrl) throw new Error(FAILURE);
        const entry = config.agents![options.agent];
        // Reject malformed/unrelated challenges before opening the sealed store.
        const challenge = ownerClaimChallenge(await readChallenge(options.challenge), entry.did, options.owner, Date.now());
        await identities.prepare(config.nodeUrl, config.agents!, hostConfig, undefined, undefined, new Set([options.agent]));
        const identity = identities.get(options.agent);
        if (!identity || identity.signer.did !== entry.did) throw new Error(FAILURE);
        const result = await signOwnerClaim(challenge, identity.signer, options.owner);
        process.stdout.write(JSON.stringify(result) + "\n");
      } catch {
        throw new Error(FAILURE);
      } finally {
        identities.clear();
      }
    });
}
