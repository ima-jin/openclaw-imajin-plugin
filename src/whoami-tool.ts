import { validateDid, type ImajinClient } from "./client.js";

// Kernel PR ima-jin/imajin-ai#3418, auth /spec AgentGrant schema.
const GRANTS_PATH = "/auth/api/agents/me/grants";

interface Grant {
  grantId: string;
  agentDid: string;
  delegatorDid: string;
  onBehalfOf: string[];
  capabilities: string[];
  audience: { type: "all" } | { type: "dids"; values: string[] };
  issuedAt: string;
  expiresAt: string;
  status: "active" | "expired" | "revoked";
  revokedAt: string | null;
  renewable: boolean;
}

class WhoamiError extends Error {
  readonly name = "WhoamiError";
}

function invalidResponse(): never {
  throw new WhoamiError("Whoami kernel response is invalid; grants unavailable.");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalidResponse();
  return value as Record<string, unknown>;
}

function string(value: unknown): string {
  if (typeof value !== "string" || !value) return invalidResponse();
  return value;
}

function did(value: unknown): string {
  const result = string(value);
  if (!validateDid(result)) return invalidResponse();
  return result;
}

function strings(value: unknown, parse = string): string[] {
  if (!Array.isArray(value)) return invalidResponse();
  return value.map(parse);
}

function timestamp(value: unknown): string {
  const result = string(value);
  if (!Number.isFinite(Date.parse(result))) return invalidResponse();
  return result;
}

function audience(value: unknown): Grant["audience"] {
  const data = record(value);
  if (data.type === "all") return { type: "all" };
  if (data.type === "dids") return { type: "dids", values: strings(data.values, did) };
  return invalidResponse();
}

/** Allowlist every level: never forward kernel envelopes, credentials or vault fields. */
function grant(value: unknown, agentDid: string): Grant {
  const data = record(value);
  if (data.agentDid !== agentDid || typeof data.renewable !== "boolean") return invalidResponse();
  const status = data.status;
  if (status !== "active" && status !== "expired" && status !== "revoked") return invalidResponse();
  return {
    grantId: string(data.grantId),
    agentDid,
    delegatorDid: did(data.delegatorDid),
    onBehalfOf: strings(data.onBehalfOf, did),
    capabilities: strings(data.capabilities),
    audience: audience(data.audience),
    issuedAt: timestamp(data.issuedAt),
    expiresAt: timestamp(data.expiresAt),
    status,
    revokedAt: data.revokedAt === null ? null : timestamp(data.revokedAt),
    renewable: data.renewable,
  };
}

export async function liveGrants(client: ImajinClient): Promise<{ agentDid: string; grants: Grant[] }> {
  // Self introspection must not inherit either X-Acting-As or X-Acting-For.
  // All personal/org issuer and target identities come from the kernel, not the session.
  const response = await client.requestRaw(GRANTS_PATH, {
    onBehalfOf: "self", redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (response.status < 200 || response.status >= 300) {
    throw new WhoamiError(`Whoami kernel request failed (HTTP ${response.status}); grants unavailable.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    return invalidResponse();
  }
  const data = record(parsed);
  const agentDid = did(data.agentDid);
  if (agentDid !== await client.resolveActingDid("self") || !Array.isArray(data.grants)) return invalidResponse();
  return { agentDid, grants: data.grants.map((value) => grant(value, agentDid)) };
}

function groupedGrants(grants: Grant[], scope = "") {
  const groups = new Map<string, { delegatorDid: string; onBehalfOf: string[]; grants: Grant[] }>();
  for (const entry of grants) {
    if (entry.status !== "active" || entry.revokedAt !== null || Date.parse(entry.expiresAt) <= Date.now()) continue;
    const capabilities = entry.capabilities.filter((capability) => capability.startsWith(scope));
    if (scope && !capabilities.length) continue;
    const key = JSON.stringify([entry.delegatorDid, entry.onBehalfOf]);
    const group = groups.get(key) ?? { delegatorDid: entry.delegatorDid, onBehalfOf: entry.onBehalfOf, grants: [] };
    group.grants.push({ ...entry, capabilities });
    groups.set(key, group);
  }
  return [...groups.values()];
}

function validParams(value: unknown): value is { scope?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const params = value as Record<string, unknown>;
  return Object.keys(params).every((key) => key === "scope")
    && (params.scope === undefined || typeof params.scope === "string");
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    details: { error: true, message },
  };
}

export function createWhoamiTool(client: ImajinClient) {
  return {
    name: "imajin_whoami",
    label: "Imajin Who Am I",
    description: "Read the calling agent DID and its live grants, grouped by issuer (delegatorDid) and " +
      "onBehalfOf target chain, with capability scopes, audience and expiry. Optional scope prefix " +
      "(e.g. corpus:) returns only matching capabilities. Fresh kernel read on every call; no grant " +
      "issuance, renewal or secrets. Vault secrets stay behind imajin_vault. Cannot select another identity.",
    parameters: {
      type: "object" as const,
      additionalProperties: false,
      properties: {
        scope: { type: "string" as const, description: "Capability prefix, e.g. corpus:; omitted or empty lists all live scopes." },
      },
    },
    async execute(_id: string, params: unknown) {
      if (!validParams(params)) return errorResult("Expected only an optional string scope prefix.");
      try {
        const { agentDid, grants } = await liveGrants(client);
        const details = { agentDid, groups: groupedGrants(grants, params.scope) };
        return { content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }], details };
      } catch (error) {
        return errorResult(error instanceof WhoamiError ? error.message :
          "Whoami kernel request unavailable (authentication or network failure); grants unavailable.");
      }
    },
  };
}
