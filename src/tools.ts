/**
 * Imajin tools for OpenClaw agents.
 *
 * Five tools mapping to Imajin's five primitives:
 * 1. imajin_identity  — look up DIDs, check trust graph, resolve handles
 * 2. imajin_attest    — create and verify attestations
 * 3. imajin_transact  — check balances, view transactions, initiate payments
 * 4. imajin_fair      — inspect .fair attribution manifests
 * 5. imajin_discover  — search non-soft identities by handle or name
 */

import { readFile } from "node:fs/promises";
import type { ImajinChat } from "./chat.js";
import { ConnectionSendError, directConnectionInput, validateDid } from "./client.js";
import type { DirectConnectionInput, ImajinClient, WarpAgentRun } from "./client.js";
import {
  buildImajinStatusSnapshot,
  fetchImajinProxyHealthz,
  resolveImajinHealthzUrl,
  type ImajinCatalogCache,
} from "./imajin-provider.js";
import { buildMcpStatusBlock, probeKernelMcp, type McpProbeResult } from "./kernel-mcp.js";
import { buildImajinAllowListStatus } from "./sources/imajin-catalog.js";
import type { ImajinDefaultRoutingStatus } from "./imajin-default-routing.js";
import { buildUsageReport, formatDay, parseDay, resolveUsageRange } from "./usage.js";
import { ackGrant, fetchGrantValue, listGrantsMine, VaultError } from "./vault/kernel-contract.js";
import { containsLiveSecret, createSecretHandle } from "./vault/secret-handle-store.js";
import type { StatusIdentity } from "./status-identity.js";
import { SelfAuthorizeError } from "./self-authorize.js";
import { pluginVersion } from "./version.js";

export { createCloudflareTool } from "./cloudflare-tool.js";
export { createRemoteMcpTool } from "./remote-mcp-tool.js";
export { createIdentityCardTool } from "./identity-card.js";
export { createWhoamiTool } from "./whoami-tool.js";
export { createCorpusTool } from "./corpus-tool.js";

type ToolContent = { type: "text"; text: string };
type ToolResult = {
  content: ToolContent[];
  /**
   * Structured result. OpenClaw code mode (2026.10.5+) hands `details` to the
   * calling program and drops `content`, so every result must carry it.
   */
  details?: unknown;
};

function textResult(text: string, details?: unknown): ToolResult {
  return { content: [{ type: "text" as const, text }], details: details ?? { text } };
}

function errorResult(msg: string): ToolResult {
  return textResult(`Error: ${msg}`, { error: true, message: msg });
}

function jsonResult(data: unknown): ToolResult {
  return textResult(JSON.stringify(data, null, 2), data ?? null);
}

/**
 * Compact view of a Warp run (#72): drops `statusMessage` (~3KB/run) and each
 * artifact's `data` blob, keeping `artifactType`/`createdAt`. Applied plugin-side
 * to the page the kernel returns — the kernel call is unchanged.
 */
export function compactWarpRun(run: WarpAgentRun): WarpAgentRun {
  const compact: WarpAgentRun = { ...run };
  delete compact.statusMessage;
  if (Array.isArray(run.artifacts)) {
    compact.artifacts = run.artifacts.map(({ artifactType, createdAt }) => ({
      artifactType,
      createdAt,
      data: null,
    }));
  }
  return compact;
}

const KERNEL_MAX_RUNS_PAGE = 500;

export interface WarpToolConfig {
  usdPerCredit?: number;
}

const DEFAULT_WARP_USD_PER_CREDIT = 0.0154;

/** Add explicit units without mutating the kernel response or its raw fields. */
function withWarpUsage(run: WarpAgentRun, usdPerCredit: number) {
  const usage = run.requestUsage;
  const credits = (usage?.inferenceCost ?? 0) +
    (usage?.computeCost ?? 0) + (usage?.platformCost ?? 0);
  return {
    ...run,
    requestUsage: {
      ...usage,
      credits,
      usdEst: Number((credits * usdPerCredit).toFixed(2)),
      unit: "warp_credits" as const,
    },
  };
}

function truncateResults(data: unknown[], max = 20): unknown[] {
  if (data.length <= max) return data;
  return [...data.slice(0, max), { _truncated: true, total: data.length, showing: max }];
}

// --- Tool definitions ---

async function identitySelfAuthorize(
  authorize: ((agentId?: string) => Promise<unknown>) | undefined,
  params: { agentId?: string; onBehalfOf?: string },
): Promise<ToolResult> {
  if (params.onBehalfOf !== undefined) return errorResult("self_authorize does not accept onBehalfOf; consent is always as the target agent");
  if (!authorize) return errorResult("self_authorize requires a configured per-agent sealed signing identity");
  try {
    return jsonResult(await authorize(params.agentId));
  } catch (error) {
    return errorResult(error instanceof SelfAuthorizeError ? error.message : "Agent self-authorization unavailable");
  }
}

async function identityLookup(client: ImajinClient, query?: string): Promise<ToolResult> {
  if (!query) return errorResult("lookup requires 'query'");
  const identity = await client.lookupIdentity(query);
  return identity ? jsonResult(identity) : textResult(`No identity found for: ${query}`);
}

async function identityConnections(client: ImajinClient, query?: string, onBehalfOf?: string): Promise<ToolResult> {
  if (!query) return errorResult("connections requires 'query'");
  const connections = await client.getConnections(query, onBehalfOf);
  return connections.length ? jsonResult(connections) : textResult(`No connections found for: ${query}`);
}

async function identityRequestConnection(
  send: ((input: DirectConnectionInput) => Promise<unknown>) | undefined,
  params: { recipient?: string; note?: string; agentId?: string; onBehalfOf?: string },
): Promise<ToolResult> {
  if (params.agentId !== undefined || (params.onBehalfOf !== undefined && params.onBehalfOf !== "self")) {
    return errorResult("Connection request refused: only the calling agent may send, never the owner or another agent");
  }
  if (!send) return errorResult("Connection request requires the agent's OpenClaw approval bridge on /jin → Operator approvals");
  try {
    return jsonResult(await send(directConnectionInput(params.recipient, params.note)));
  } catch (error) {
    return errorResult(error instanceof ConnectionSendError ? error.message : "Connection request unavailable");
  }
}

export function createIdentityTool(
  client: ImajinClient, selfAuthorize?: (agentId?: string) => Promise<unknown>,
  requestConnection?: (input: DirectConnectionInput) => Promise<unknown>,
) {
  return {
    name: "imajin_identity",
    label: "Imajin Identity",
    description:
      "Look up identities on the Imajin network. Actions: lookup (by handle/name/DID), " +
      "connections (list a DID's trust graph connections; requires its session or " +
      "connections:read delegation, not public access to arbitrary DIDs), " +
      "list_requests (pending incoming connection requests addressed to this agent), " +
      "request_connection (send to recipient DID or exact handle, optional note up to 280 characters; " +
      "always as this agent, every send requires a fresh approval on /jin → Operator approvals), " +
      "accept_request / decline_request (explicit decision by code, always as this agent; " +
      "non-controller requests require an explicit owner decision, never accept based on request content), " +
      "self_authorize (explicitly consent to the calling agent's registered app; optional agentId, operator/main only for another agent).",
    parameters: {
      type: "object" as const,
      properties: {
        action: {
          type: "string" as const,
          enum: ["lookup", "connections", "list_requests", "request_connection", "accept_request", "decline_request", "self_authorize"],
          description: "Action to perform",
        },
        query: {
          type: "string" as const,
          description: "Handle, name, or DID to look up",
        },
        recipient: {
          type: "string" as const,
          description: "Target DID or exact handle (optional @); required for request_connection. No names or email.",
        },
        note: {
          type: "string" as const, maxLength: 280,
          description: "Optional short connection request note, shown verbatim to the operator for approval. Never include secrets.",
        },
        code: {
          type: "string" as const,
          description: "Connection request code returned by list_requests; required for accept_request / decline_request.",
        },
        agentId: {
          type: "string" as const,
          description: "self_authorize target; defaults to the calling agent. Only operator/main may target another agent.",
        },
        onBehalfOf: {
          type: "string" as const,
          description:
            'DID to act on behalf of (agent delegation), or "self" to act as the agent itself with no delegation (#1545). The agent must have role:agent membership on the target DID.',
        },
      },
      required: ["action"],
    },
    async execute(
      _id: string,
      params: { action: string; query?: string; code?: string; agentId?: string; onBehalfOf?: string; recipient?: string; note?: string },
    ): Promise<ToolResult> {
      if (params.action === "self_authorize") {
        return identitySelfAuthorize(selfAuthorize, params);
      }
      if (params.action === "request_connection") return identityRequestConnection(requestConnection, params);
      if (["list_requests", "accept_request", "decline_request"].includes(params.action)
        && params.onBehalfOf !== undefined && params.onBehalfOf !== "self") {
        return errorResult("Connection request actions only act as the agent itself; omit onBehalfOf or use self");
      }
      if (params.onBehalfOf && params.onBehalfOf !== "self" && !validateDid(params.onBehalfOf)) {
        return errorResult(`Invalid DID format for onBehalfOf: ${params.onBehalfOf}`);
      }
      try {
        switch (params.action) {
          case "lookup": {
            return await identityLookup(client, params.query);
          }
          case "connections": {
            return await identityConnections(client, params.query, params.onBehalfOf);
          }
          case "list_requests":
            return jsonResult(await client.listIncomingConnectionRequests());
          case "accept_request":
          case "decline_request":
            if (!params.code) return errorResult("Connection request action requires 'code'");
            return jsonResult(await client.respondToConnectionRequest(
              params.code, params.action === "accept_request" ? "accept" : "decline",
            ));
          default:
            return errorResult(`Unknown action: ${params.action}`);
        }
      } catch (err: unknown) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

// --- Vault tool (#40, kernel half ima-jin/imajin-ai#2231) ---

function vaultErrorResult(err: unknown): ToolResult {
  if (err instanceof VaultError) return errorResult(`${err.code}: ${err.message}`);
  return errorResult(err instanceof Error ? err.message : String(err));
}

export function createVaultTool(client: ImajinClient) {
  return {
    name: "imajin_vault",
    label: "Imajin Vault",
    description:
      "Fetch owner-granted secrets from the Imajin vault (v2 delegation grants, #40, kernel " +
      "half ima-jin/imajin-ai#2231) — the honest channel for a remote owner to hand the agent " +
      "a short-lived credential (e.g. a runner registration token) when chat transcripts are " +
      "forbidden for secrets. The grant IS the record of the handoff. " +
      "SECRET VALUES NEVER ENTER MODEL CONTEXT, CHAT, OR TOOL-CALL LOGS THROUGH THIS TOOL. " +
      "Actions: " +
      "list_grants (metadata ONLY for grants issued to this agent's DID — grantId, subject, " +
      "field, purpose, oneTime, status, expiresAt, consumedAt, createdAt; optional purpose " +
      "filter; NEVER returns a value), " +
      "fetch (given a grantId, resolves the sealed value into a PROTECTED HANDLE — NOT the " +
      "value itself. The value is placed in an in-process, single-use, short-lived secret store " +
      "(TTL = min(grant expiresAt, 15 min); the value is deleted the first time anything reads " +
      "the handle). Returns ONLY { handle, name, expiresAt, oneTime } — redeem the handle via a " +
      "follow-up exec bridge, never by asking this tool to print the value. A one-time grant is " +
      "consumed ATOMICALLY by the kernel as part of this fetch — there is no separate consume " +
      "step; a repeat fetch of an already-consumed one-time grant fails with grant_already_consumed), " +
      "ack (after you have used — or failed to use, or discarded — a fetched grant, SIGN what you " +
      "did: { grantId, outcome: 'used'|'failed'|'discarded', evidence?: { kind, ref }, note? }. " +
      "This records YOUR honest action against the grant (e.g. evidence { kind: 'gha-runner', ref: " +
      "'imajin-gx10' }, note 'runner registered' / 'exec failed, value discarded') — it is the agent " +
      "signing what it did, NEVER the value: never put a secret, token, or any part of one in note " +
      "or evidence (note ≤280 chars, evidence.kind ≤100, evidence.ref ≤120). Requires the grant to " +
      "have been fetched by this agent first; repeating the same outcome is idempotent, a different " +
      "outcome fails with ack_conflict). Returns only { grantId, outcome, ackedAt }.",
    parameters: {
      type: "object" as const,
      properties: {
        action: {
          type: "string" as const,
          enum: ["list_grants", "fetch", "ack"],
          description: "Action to perform",
        },
        purpose: {
          type: "string" as const,
          description: "Filter grants by purpose string, e.g. 'gha-runner-registration' (for list_grants)",
        },
        grantId: {
          type: "string" as const,
          description: "Grant id, as returned by list_grants (for fetch and ack)",
        },
        outcome: {
          type: "string" as const,
          enum: ["used", "failed", "discarded"],
          description: "What you did with the fetched value (for ack). Required.",
        },
        evidence: {
          type: "object" as const,
          properties: {
            kind: { type: "string" as const, description: "Evidence label, e.g. 'gha-runner' (≤100 chars)" },
            ref: { type: "string" as const, description: "Evidence reference, e.g. 'imajin-gx10' (≤120 chars). Never a secret." },
          },
          required: ["kind", "ref"],
          description: "Optional pointer to what the value was used for (for ack). Never the value.",
        },
        note: {
          type: "string" as const,
          description: "Optional free-text, ≤280 chars, e.g. 'runner registered' (for ack). Never the value.",
        },
        as: {
          type: "string" as const,
          enum: ["env"],
          description:
            "How the fetched value will be exposed when the handle is later redeemed. Only " +
            "'env' is supported; defaults to 'env' (for fetch).",
        },
        name: {
          type: "string" as const,
          description:
            "Env var name the fetched value will be exposed as when the handle is redeemed " +
            "(for fetch). Required — this name is echoed back in the fetch result, the value is not.",
        },
        onBehalfOf: {
          type: "string" as const,
          description:
            'DID to act on behalf of (agent delegation), or "self" to act as the agent itself with no delegation (#1545). ' +
            "Grants are resolved against this principal (actingFor the owner DID recorded on the grant).",
        },
      },
      required: ["action"],
    },
    async execute(
      _id: string,
      params: {
        action: string;
        purpose?: string;
        grantId?: string;
        as?: string;
        name?: string;
        outcome?: string;
        evidence?: { kind: string; ref: string };
        note?: string;
        onBehalfOf?: string;
      },
    ): Promise<ToolResult> {
      if (params.onBehalfOf && params.onBehalfOf !== "self" && !validateDid(params.onBehalfOf)) {
        return errorResult(`Invalid DID format for onBehalfOf: ${params.onBehalfOf}`);
      }
      try {
        switch (params.action) {
          case "list_grants": {
            let grants;
            try {
              grants = await listGrantsMine(client, {
                purpose: params.purpose,
                onBehalfOf: params.onBehalfOf,
              });
            } catch (err) {
              return vaultErrorResult(err);
            }
            if (!grants.length) {
              return textResult(
                params.purpose ? `No grants found for purpose: ${params.purpose}` : "No grants found",
              );
            }
            return jsonResult({ grants });
          }
          case "fetch": {
            if (!params.grantId) return errorResult("fetch requires 'grantId'");
            if (!params.name) return errorResult("fetch requires 'name'");
            if (params.as && params.as !== "env") {
              return errorResult("fetch only supports as: 'env'");
            }
            let grantValue;
            try {
              grantValue = await fetchGrantValue(client, params.grantId, {
                onBehalfOf: params.onBehalfOf,
              });
            } catch (err) {
              return vaultErrorResult(err);
            }
            const { handle, expiresAt } = createSecretHandle({
              name: params.name,
              value: grantValue.value,
              grantExpiresAt: grantValue.expiresAt,
              grantId: params.grantId,
            });
            // Only the handle + metadata are ever returned — never grantValue.value.
            return jsonResult({ handle, name: params.name, expiresAt, oneTime: grantValue.oneTime });
          }
          case "ack": {
            if (!params.grantId) return errorResult("ack requires 'grantId'");
            if (!params.outcome) return errorResult("ack requires 'outcome'");
            // Refuse (value-free message) anything that would write a still-live handle's
            // secret into the signed record. The ack payload is built from outcome/note/
            // evidence only — there is no code path that reads a handle's value.
            const free = [params.note, params.evidence?.kind, params.evidence?.ref];
            if (free.some((t) => typeof t === "string" && containsLiveSecret(t))) {
              return errorResult("ack refused: note/evidence must describe what you did, never contain a secret value.");
            }
            try {
              const receipt = await ackGrant(
                client,
                params.grantId,
                { outcome: params.outcome, note: params.note, evidence: params.evidence },
                { onBehalfOf: params.onBehalfOf },
              );
              return jsonResult(receipt);
            } catch (err) {
              return vaultErrorResult(err);
            }
          }
          default:
            return errorResult(`Unknown action: ${params.action}`);
        }
      } catch (err: unknown) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

export function createAttestTool(client: ImajinClient) {
  return {
    name: "imajin_attest",
    label: "Imajin Attestation",
    description:
      "Create or verify attestations on the Imajin network. Actions: list (get attestations for a DID), " +
      "create (create a new attestation — requires agent keypair).",
    parameters: {
      type: "object" as const,
      properties: {
        action: {
          type: "string" as const,
          enum: ["list", "create"],
          description: "Action to perform",
        },
        did: {
          type: "string" as const,
          description: "DID to list attestations for, or subject DID for creation",
        },
        type: {
          type: "string" as const,
          description: "Attestation type (for create)",
        },
        claim: {
          type: "object" as const,
          description: "Claim data (for create)",
        },
        onBehalfOf: {
          type: "string" as const,
          description:
            'DID to act on behalf of (agent delegation), or "self" to act as the agent itself with no delegation (#1545). The agent must have role:agent membership on the target DID.',
        },
      },
      required: ["action", "did"],
    },
    async execute(
      _id: string,
      params: {
        action: string;
        did: string;
        type?: string;
        claim?: Record<string, unknown>;
        onBehalfOf?: string;
      },
    ): Promise<ToolResult> {
      if (params.onBehalfOf && params.onBehalfOf !== "self" && !validateDid(params.onBehalfOf)) {
        return errorResult(`Invalid DID format for onBehalfOf: ${params.onBehalfOf}`);
      }
      try {
        switch (params.action) {
          case "list": {
            const attestations = await client.getAttestations(params.did);
            if (!attestations.length) return textResult(`No attestations found for: ${params.did}`);
            return jsonResult(attestations);
          }
          case "create": {
            if (!params.type || !params.claim) {
              return errorResult("create requires 'type' and 'claim' parameters");
            }
            const attestation = await client.createAttestation(
              {
                type: params.type,
                issuer: "", // will be set by the node from agent DID
                subject: params.did,
                claim: params.claim,
              },
              params.onBehalfOf,
            );
            return jsonResult(attestation);
          }
          default:
            return errorResult(`Unknown action: ${params.action}`);
        }
      } catch (err: unknown) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

export function createTransactTool(client: ImajinClient) {
  return {
    name: "imajin_transact",
    label: "Imajin Settlement",
    description:
      "Check MJNx/MJN balances and view transaction history on the Imajin network. " +
      "Actions: balance (check balance for a DID), transactions (list recent transactions).",
    parameters: {
      type: "object" as const,
      properties: {
        action: {
          type: "string" as const,
          enum: ["balance", "transactions"],
          description: "Action to perform",
        },
        did: {
          type: "string" as const,
          description: "DID to check (defaults to agent's own DID if omitted)",
        },
        limit: {
          type: "number" as const,
          description: "Number of transactions to return (default 20)",
        },
        onBehalfOf: {
          type: "string" as const,
          description:
            'DID to act on behalf of (agent delegation), or "self" to act as the agent itself with no delegation (#1545). The agent must have role:agent membership on the target DID.',
        },
      },
      required: ["action"],
    },
    async execute(
      _id: string,
      params: { action: string; did?: string; limit?: number; onBehalfOf?: string },
    ): Promise<ToolResult> {
      if (params.onBehalfOf && params.onBehalfOf !== "self" && !validateDid(params.onBehalfOf)) {
        return errorResult(`Invalid DID format for onBehalfOf: ${params.onBehalfOf}`);
      }
      try {
        switch (params.action) {
          case "balance": {
            const balance = await client.getBalance(params.did);
            return jsonResult(balance);
          }
          case "transactions": {
            const txns = await client.getTransactions(params.did, params.limit);
            if (!txns.length) return textResult("No transactions found");
            return jsonResult(txns);
          }
          default:
            return errorResult(`Unknown action: ${params.action}`);
        }
      } catch (err: unknown) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

export function createFairTool(client: ImajinClient) {
  return {
    name: "imajin_fair",
    label: "Imajin .fair Attribution",
    description:
      "Inspect .fair attribution manifests — who made what and who gets paid. " +
      "Shows the complete breakdown of shares and fees for any transaction.",
    parameters: {
      type: "object" as const,
      properties: {
        transactionId: {
          type: "string" as const,
          description: "Transaction ID to inspect the .fair manifest for",
        },
      },
      required: ["transactionId"],
    },
    async execute(_id: string, params: { transactionId: string }): Promise<ToolResult> {
      try {
        const manifest = await client.getFairManifest(params.transactionId);
        if (!manifest)
          return textResult(`No .fair manifest found for transaction: ${params.transactionId}`);
        return jsonResult(manifest);
      } catch (err: unknown) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

export function createDiscoverTool(client: ImajinClient) {
  return {
    name: "imajin_discover",
    label: "Imajin Discovery",
    description:
      "Search non-soft Imajin identities by handle, name, or DID fragment (minimum two characters). " +
      "Returns up to 20 matches. Does not search events, market items, or soft/stub identities. " +
      "Optional type filters the returned page locally by exact identity scope or subtype.",
    parameters: {
      type: "object" as const,
      properties: {
        query: {
          type: "string" as const,
          description: "Search query",
        },
        type: {
          type: "string" as const,
          description: "Exact identity scope or subtype, e.g. business, actor, or human (optional; local page filter)",
        },
      },
      required: ["query"],
    },
    async execute(_id: string, params: { query: string; type?: string }): Promise<ToolResult> {
      try {
        const results = await client.search(params.query, params.type);
        if (!results.length) return textResult(`No results found for: ${params.query}`);
        return jsonResult(truncateResults(results));
      } catch (err: unknown) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

export function createWarpTool(client: ImajinClient, config: WarpToolConfig = {}) {
  const usdPerCredit = config.usdPerCredit ?? DEFAULT_WARP_USD_PER_CREDIT;
  if (!Number.isFinite(usdPerCredit) || usdPerCredit < 0) {
    throw new Error("warp.usdPerCredit must be a finite, non-negative number");
  }
  return {
    name: "imajin_warp",
    label: "Imajin Warp",
    description:
      "Dispatch and control Warp cloud agents through the Imajin kernel (#1428, #1639). " +
      "Attribution follows the acting principal's sealed Warp key (run stamped {username}-jin), " +
      "never the human. Actions: " +
      "dispatch (fire a cloud agent with a prompt; optional host selects an exact self-hosted worker " +
      "with no default or hosted fallback; optional skillSpec 'owner/repo:skill' and " +
      "mcpServers map to compose skills + scoped MCP servers; optional conversationId to continue " +
      "an existing conversation and parentRunId for an orchestration hierarchy (#1939)), " +
      "get_run (read a run's lifecycle state + session link by runId; optional compact), " +
      "cancel_run (kill a queued or in-progress run by runId — the revocation half of dispatch; " +
      "the kernel's 400/409/422 refusals for an already-terminal, still-PENDING, or " +
      "non-cancellable run surface as errors), " +
      "send_followup (deliver a mid-run message to a run by runId + message, optional mode " +
      "'normal'|'plan'|'orchestrate'; acceptance is not application — check get_run for the effect. " +
      "A terminal run is refused with 409 unless resume: true is also given (#1939), which " +
      "continues it via Warp's cloud-to-cloud handoff), " +
      "list_runs (list the principal's own runs, newest-updated first, with optional name/states/ " +
      "environmentId/createdAfter/limit/cursor/ancestorRunId filters — ancestorRunId lists every " +
      "run spawned, directly or transitively, from that run's parentRunId lineage (#1939); " +
      "compact: true drops statusMessage + artifact data per run for wide pulls (#72)), " +
      "get_run/list_runs requestUsage inferenceCost/computeCost/platformCost are Warp credits, " +
      "NOT dollars: credits is their null-safe sum, unit is 'warp_credits', and usdEst is the " +
      "2-decimal USD estimate at configured warp.usdPerCredit (default 0.0154). " +
      "list_runs totals { credits, usdEst } cover the fetched page before display truncation, " +
      "not other pages; total usdEst is rounded after summing credits. " +
      "get_transcript (read a run's raw transcript by runId — the self-diagnosis path for a failed run; " +
      "optional maxChars caps the returned text), " +
      "list_environments (read every environment visible to the acting principal's sealed key: " +
      "id, name, image, repos and setupCommands), " +
      "get_environment (read the full environment config by id; secret values are removed kernel-side; " +
      "unsupported Warp API errors surface without an empty-list or list-lookup fallback), " +
      "seal_key (seal a Warp Agent API key for the principal as a delegation-grant vault field — " +
      "owner-authored; the key is never logged or echoed). " +
      "Authority is enforced kernel-side: a missing warp:dispatch grant fails 403, an unsealed key fails 409. " +
      "Run actions reach only runs the acting principal's own sealed key created — there is no " +
      "cross-DID surface to grant separately.",
    parameters: {
      type: "object" as const,
      properties: {
        action: {
          type: "string" as const,
          enum: [
            "dispatch",
            "get_run",
            "cancel_run",
            "send_followup",
            "list_runs",
            "get_transcript",
            "list_environments",
            "get_environment",
            "seal_key",
          ],
          description: "Action to perform",
        },
        prompt: {
          type: "string" as const,
          description: "The task for the cloud agent to carry out (for dispatch)",
        },
        title: {
          type: "string" as const,
          description: "Optional human-readable run title (for dispatch)",
        },
        name: {
          type: "string" as const,
          description: "Optional override for the {username}-jin run tag (for dispatch)",
        },
        modelId: {
          type: "string" as const,
          description: "Optional model override, defaults to the team default (for dispatch)",
        },
        basePrompt: {
          type: "string" as const,
          description: "Optional base prompt shaping agent behaviour (for dispatch)",
        },
        environmentId: {
          type: "string" as const,
          description: "Optional Warp cloud environment UID to run in (for dispatch)",
        },
        host: {
          type: "string" as const,
          description:
            "Optional exact self-hosted worker ID (for dispatch), forwarded unchanged. " +
            "The kernel refuses unknown/foreign workers with 403; no retry or hosted fallback.",
        },
        conversationId: {
          type: "string" as const,
          description:
            "Optional conversation id to continue (#1939) — Warp resumes from where a prior run " +
            "under this conversation left off (for dispatch)",
        },
        parentRunId: {
          type: "string" as const,
          description:
            "Optional parent run id for an orchestration hierarchy (#1939). The parent run must " +
            "exist and be visible to the acting principal's own sealed key (for dispatch)",
        },
        skillSpec: {
          type: "string" as const,
          description: "Optional versioned SKILL.md as payload, 'owner/repo:skill' (for dispatch)",
        },
        mcpServers: {
          type: "object" as const,
          description:
            "Optional map of MCP servers keyed by name, each { url, headers? } (for dispatch)",
        },
        attachImajinMcp: {
          type: "boolean" as const,
          description: "Attach the OAuth-protected mcp.imajin.ai server, defaults off (for dispatch)",
        },
        computerUseEnabled: {
          type: "boolean" as const,
          description: "Enable computer-use for the agent (for dispatch)",
        },
        runId: {
          type: "string" as const,
          description:
            "The run id returned by dispatch (for get_run, cancel_run, send_followup, get_transcript)",
        },
        id: {
          type: "string" as const,
          description: "Environment ID (required for get_environment; not the default-env preference)",
        },
        message: {
          type: "string" as const,
          description: "The follow-up message to deliver to the run (for send_followup)",
        },
        mode: {
          type: "string" as const,
          enum: ["normal", "plan", "orchestrate"],
          description: "Optional follow-up routing mode, defaults to 'normal' (for send_followup)",
        },
        resume: {
          type: "boolean" as const,
          description:
            "Continue a run that has already ended, via cloud-to-cloud handoff (#1939). Defaults " +
            "to false — a terminal run is refused unless this is explicitly true (for send_followup)",
        },
        states: {
          type: "array" as const,
          items: { type: "string" as const },
          description:
            "Filter by run state(s), e.g. QUEUED, INPROGRESS, SUCCEEDED, FAILED, CANCELLED (for list_runs)",
        },
        createdAfter: {
          type: "string" as const,
          description: "RFC-3339 lower bound on created_at (for list_runs)",
        },
        limit: {
          type: "number" as const,
          description: "Max runs to return, 1-500, clamped kernel-side (for list_runs)",
        },
        cursor: {
          type: "string" as const,
          description: "Pagination cursor from a previous list_runs page's nextCursor (for list_runs)",
        },
        ancestorRunId: {
          type: "string" as const,
          description:
            "Optional run id (#1939) — lists every run spawned, directly or transitively, from " +
            "this ancestor's parentRunId lineage (for list_runs)",
        },
        compact: {
          type: "boolean" as const,
          description:
            "Drop each run's statusMessage and each artifact's data (keeps artifactType/createdAt, " +
            "requestUsage and the rest) — ~3KB less per run; applied plugin-side, the kernel call is " +
            "unchanged. Use for wide spend/volume pulls (for get_run/list_runs)",
        },
        maxChars: {
          type: "number" as const,
          description: "Optional cap on transcript characters returned (for get_transcript)",
        },
        agentKey: {
          type: "string" as const,
          description:
            "Warp Agent API key to seal (for seal_key). Secret — sealed as a delegation-grant " +
            "vault field; never logged or echoed back.",
        },
        onBehalfOf: {
          type: "string" as const,
          description:
            'DID to act on behalf of (agent delegation), or "self" to act as the agent itself with no delegation (#1545). ' +
            "The grant + sealed key are resolved against this principal. Defaults to the client's configured actAs.",
        },
      },
      required: ["action"],
    },
    async execute(
      _id: string,
      params: {
        action: string;
        prompt?: string;
        title?: string;
        name?: string;
        modelId?: string;
        basePrompt?: string;
        environmentId?: string;
        host?: string;
        conversationId?: string;
        parentRunId?: string;
        skillSpec?: string;
        mcpServers?: Record<string, { url: string; headers?: Record<string, string> }>;
        attachImajinMcp?: boolean;
        computerUseEnabled?: boolean;
        runId?: string;
        id?: string;
        message?: string;
        mode?: string;
        resume?: boolean;
        states?: string[];
        createdAfter?: string;
        limit?: number;
        cursor?: string;
        ancestorRunId?: string;
        compact?: boolean;
        maxChars?: number;
        agentKey?: string;
        onBehalfOf?: string;
      },
    ): Promise<ToolResult> {
      try {
        switch (params.action) {
          case "dispatch": {
            if (!params.prompt) return errorResult("dispatch requires 'prompt'");
            const run = await client.dispatchWarp(
              {
                prompt: params.prompt,
                ...(params.title === undefined ? {} : { title: params.title }),
                ...(params.name === undefined ? {} : { name: params.name }),
                ...(params.modelId === undefined ? {} : { modelId: params.modelId }),
                ...(params.basePrompt === undefined ? {} : { basePrompt: params.basePrompt }),
                ...(params.environmentId === undefined
                  ? {}
                  : { environmentId: params.environmentId }),
                ...(params.host === undefined ? {} : { host: params.host }),
                ...(params.conversationId === undefined
                  ? {}
                  : { conversationId: params.conversationId }),
                ...(params.parentRunId === undefined ? {} : { parentRunId: params.parentRunId }),
                ...(params.skillSpec === undefined ? {} : { skillSpec: params.skillSpec }),
                ...(params.mcpServers === undefined ? {} : { mcpServers: params.mcpServers }),
                ...(params.attachImajinMcp === undefined
                  ? {}
                  : { attachImajinMcp: params.attachImajinMcp }),
                ...(params.computerUseEnabled === undefined
                  ? {}
                  : { computerUseEnabled: params.computerUseEnabled }),
              },
              params.onBehalfOf,
            );
            return jsonResult(run);
          }
          case "get_run": {
            if (!params.runId) return errorResult("get_run requires 'runId'");
            const run = await client.getWarpRun(params.runId, params.onBehalfOf);
            return jsonResult(withWarpUsage(params.compact ? compactWarpRun(run) : run, usdPerCredit));
          }
          case "cancel_run": {
            if (!params.runId) return errorResult("cancel_run requires 'runId'");
            const result = await client.cancelWarpRun(params.runId, params.onBehalfOf);
            return jsonResult(result);
          }
          case "send_followup": {
            if (!params.runId) return errorResult("send_followup requires 'runId'");
            if (!params.message) return errorResult("send_followup requires 'message'");
            const result = await client.sendWarpFollowup(
              params.runId,
              {
                message: params.message,
                ...(params.mode === undefined
                  ? {}
                  : { mode: params.mode as "normal" | "plan" | "orchestrate" }),
                ...(params.resume === undefined ? {} : { resume: params.resume }),
              },
              params.onBehalfOf,
            );
            return jsonResult(result);
          }
          case "list_runs": {
            const page = await client.listWarpRuns(
              {
                ...(params.name === undefined ? {} : { name: params.name }),
                ...(params.states === undefined ? {} : { states: params.states }),
                ...(params.environmentId === undefined
                  ? {}
                  : { environmentId: params.environmentId }),
                ...(params.createdAfter === undefined ? {} : { createdAfter: params.createdAfter }),
                ...(params.limit === undefined ? {} : { limit: params.limit }),
                ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
                ...(params.ancestorRunId === undefined
                  ? {}
                  : { ancestorRunId: params.ancestorRunId }),
              },
              params.onBehalfOf,
            );
            // Compact runs are small, so the display cap rises to the kernel's own
            // 500-run page ceiling — that is what lets one call cover a wide spend pull.
            const runs = page.runs.map((run) =>
              withWarpUsage(params.compact ? compactWarpRun(run) : run, usdPerCredit),
            );
            const credits = runs.reduce((sum, run) => sum + run.requestUsage.credits, 0);
            return jsonResult({
              ...page,
              runs: truncateResults(runs, params.compact ? KERNEL_MAX_RUNS_PAGE : undefined),
              totals: { credits, usdEst: Number((credits * usdPerCredit).toFixed(2)) },
            });
          }
          case "get_transcript": {
            if (!params.runId) return errorResult("get_transcript requires 'runId'");
            const transcript = await client.getWarpRunTranscript(
              params.runId,
              params.maxChars === undefined ? {} : { maxChars: params.maxChars },
              params.onBehalfOf,
            );
            return jsonResult(transcript);
          }
          case "list_environments":
            return jsonResult(await client.listWarpEnvironments(params.onBehalfOf));
          case "get_environment":
            return jsonResult(await client.getWarpEnvironment(params.id ?? "", params.onBehalfOf));
          case "seal_key": {
            if (!params.agentKey) return errorResult("seal_key requires 'agentKey'");
            await client.sealWarpKey(params.agentKey, params.onBehalfOf);
            // Never echo the key or any response field that might carry it.
            return textResult("Warp Agent key sealed for the acting principal.");
          }
          default:
            return errorResult(`Unknown action: ${params.action}`);
        }
      } catch (err: unknown) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

// --- Usage tool (#72, read-only) ---

function usageErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/\b(401|403)\b/.test(message)) {
    return (
      `${message} — the usage service only serves the principal's own usage to the principal or ` +
      "a registered agent delegated to it (actingFor); check onBehalfOf / actAs."
    );
  }
  return message;
}

export function createUsageTool(client: ImajinClient) {
  return {
    name: "imajin_usage",
    label: "Imajin Usage",
    description:
      "Read-only spend/usage from the Imajin kernel usage service (#72). Answers 'what did we " +
      "spend on Anthropic and Warp this week'. Actions: " +
      "summary (totals for a UTC date range plus, by default, one entry per day with usage: " +
      "INCURRED = our own meter per provider, BILLED = the counterparty's statement per vendor and " +
      "source (api/manual/document), and drift between them — incurred and billed are kept separate " +
      "and labeled, never summed together; amounts are USD. Range = month (YYYY-MM) or from[/to] " +
      "(YYYY-MM-DD, inclusive); default is the current UTC month. The daily breakdown costs one " +
      "kernel call per day and is capped at 31 days — pass daily: false for totals only), " +
      "rollup (the newest public signed usage.rollup attestation for a DID, or a specific day's " +
      "via day). The acting principal is onBehalfOf (default the configured actAs); the kernel only " +
      "serves a principal's usage to that principal or an agent delegated to it, and its 401/403 " +
      "refusals surface as errors.",
    parameters: {
      type: "object" as const,
      properties: {
        action: {
          type: "string" as const,
          enum: ["summary", "rollup"],
          description: "Action to perform",
        },
        month: {
          type: "string" as const,
          description: "Calendar month, YYYY-MM (UTC). Mutually exclusive with from/to (for summary)",
        },
        from: {
          type: "string" as const,
          description: "First day, YYYY-MM-DD (UTC, inclusive) (for summary)",
        },
        to: {
          type: "string" as const,
          description: "Last day, YYYY-MM-DD (UTC, inclusive); defaults to today. Requires from (for summary)",
        },
        daily: {
          type: "boolean" as const,
          description:
            "Include the per-day breakdown (default true; max 31 days, one kernel call per day). " +
            "false returns range totals only (for summary)",
        },
        did: {
          type: "string" as const,
          description:
            "Principal DID whose rollup to read; defaults to the acting principal (for rollup)",
        },
        day: {
          type: "string" as const,
          description: "YYYY-MM-DD (UTC) — that day's rollup instead of the newest (for rollup)",
        },
        onBehalfOf: {
          type: "string" as const,
          description:
            'DID to act on behalf of (agent delegation), or "self" to act as the agent itself with no delegation (#1545). ' +
            "Usage is read for this principal. Defaults to the client's configured actAs.",
        },
      },
      required: ["action"],
    },
    async execute(
      _id: string,
      params: {
        action: string;
        month?: string;
        from?: string;
        to?: string;
        daily?: boolean;
        did?: string;
        day?: string;
        onBehalfOf?: string;
      },
    ): Promise<ToolResult> {
      if (params.onBehalfOf && params.onBehalfOf !== "self" && !validateDid(params.onBehalfOf)) {
        return errorResult(`Invalid DID format for onBehalfOf: ${params.onBehalfOf}`);
      }
      try {
        switch (params.action) {
          case "summary":
            return await usageSummary(client, params);
          case "rollup":
            return await usageRollup(client, params);
          default:
            return errorResult(`Unknown action: ${params.action}`);
        }
      } catch (err: unknown) {
        return errorResult(usageErrorMessage(err));
      }
    },
  };
}

async function usageSummary(
  client: ImajinClient,
  params: { month?: string; from?: string; to?: string; daily?: boolean; onBehalfOf?: string },
): Promise<ToolResult> {
  const now = new Date();
  const range = resolveUsageRange(params, now);
  if ("error" in range) return errorResult(range.error);
  const report = await buildUsageReport(
    (window) => client.getUsageSummary(window, params.onBehalfOf),
    range,
    { daily: params.daily !== false, today: formatDay(now.getTime()) },
  );
  return jsonResult(report);
}

async function usageRollup(
  client: ImajinClient,
  params: { did?: string; day?: string; onBehalfOf?: string },
): Promise<ToolResult> {
  if (params.did !== undefined && !validateDid(params.did)) {
    return errorResult(`Invalid DID format for did: ${params.did}`);
  }
  if (params.day !== undefined && parseDay(params.day) === null) {
    return errorResult(`Invalid day '${params.day}' — expected YYYY-MM-DD`);
  }
  const did = params.did ?? (await client.resolveActingDid(params.onBehalfOf));
  if (!did) return errorResult("rollup requires 'did' (no acting DID is configured)");
  const rollup = await client.getUsageRollup(did, params.day, params.onBehalfOf);
  return jsonResult(rollup);
}

export function createInferTool(client: ImajinClient) {
  return {
    name: "imajin_infer",
    label: "Imajin Infer",
    description:
      "Drive the Imajin kernel's intention-inference engine on behalf of a principal (#1620). " +
      "This is the app-as-intention-inference-engine primitive: a gesture (audio/photo/file) is " +
      "captured and run through capture -> context(transcribe/telemetry) -> infer(LLM) -> consent gate, " +
      "where inference resolves the principal's own sealed model credential (e.g. the gemini:infer " +
      "connector key) instead of a global env var. Actions: " +
      "capture (POST a gesture file; runs the pipeline; returns { sessionId, assetId, status, candidateIntents }; " +
      "status 'resolved' = silent intent done, 'pending_confirm' = deliberate intent awaiting the human tap), " +
      "confirm (the human deliberate-consent tap for a pending_confirm session -> advances to resolved, " +
      "returns the attestation; NOTHING is sent/spent/disclosed without it), " +
      "sessions (list the principal's recent inference sessions). " +
      "Authority is enforced kernel-side via the acting DID. DO NOT auto-confirm a deliberate intent " +
      "without an explicit human confirmation — that tap IS the consent event.",
    parameters: {
      type: "object" as const,
      properties: {
        action: {
          type: "string" as const,
          enum: ["capture", "confirm", "sessions"],
          description: "Action to perform",
        },
        path: {
          type: "string" as const,
          description: "Local file path to the gesture (audio/photo/file) to capture (for capture)",
        },
        vocabulary: {
          type: "string" as const,
          description: "Vocabulary name for the intent inference, default 'imajin' (for capture)",
        },
        filename: {
          type: "string" as const,
          description: "Override filename (defaults to basename of path) (for capture)",
        },
        mimeType: {
          type: "string" as const,
          description: "MIME type (auto-detected from extension if omitted) (for capture)",
        },
        sessionId: {
          type: "string" as const,
          description: "Inference session id returned by capture (for confirm)",
        },
        onBehalfOf: {
          type: "string" as const,
          description:
            'DID to act on behalf of (agent delegation), or "self" to act as the agent itself with no delegation (#1545). ' +
            "Inference credentials + grants are resolved against this principal. Defaults to the client's configured actAs.",
        },
      },
      required: ["action"],
    },
    async execute(
      _id: string,
      params: {
        action: string;
        path?: string;
        vocabulary?: string;
        filename?: string;
        mimeType?: string;
        sessionId?: string;
        onBehalfOf?: string;
      },
    ): Promise<ToolResult> {
      try {
        switch (params.action) {
          case "capture": {
            if (!params.path) return errorResult("capture requires 'path' (a gesture file)");
            const buffer = Buffer.from(await readFile(params.path));
            const basename = params.path.split("/").pop() || "capture";
            const filename = params.filename || basename;
            const mime = params.mimeType || guessMime(filename);
            const result = await client.captureInference(
              buffer,
              filename,
              mime,
              params.vocabulary || "imajin",
              params.onBehalfOf,
            );
            return jsonResult(result);
          }
          case "confirm": {
            if (!params.sessionId) return errorResult("confirm requires 'sessionId'");
            const result = await client.confirmInference(params.sessionId, params.onBehalfOf);
            return jsonResult(result);
          }
          case "sessions": {
            const result = await client.listInferenceSessions(params.onBehalfOf);
            return jsonResult(result);
          }
          default:
            return errorResult(`Unknown action: ${params.action}`);
        }
      } catch (err: unknown) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

export function createMediaTool(client: ImajinClient) {
  return {
    name: "imajin_media",
    label: "Imajin Media",
    description:
      "Upload, list, retrieve, and manage media assets on the Imajin network. " +
      "Actions: upload (create a NEW asset from a local file path), " +
      "update (overwrite the text content of an EXISTING asset in place — same asset id, " +
      "new version/CID/.fair; use this to version a doc instead of re-uploading and minting orphans), " +
      "list (list assets with optional filters), " +
      "get (get a single asset by ID), content (read the raw text body of a text/article asset), " +
      "transcribe (audio/video → Whisper transcript, pinned to the asset), " +
      "move-to-folder (move asset to a folder), " +
      "set-access (change access level: public/private/conversation), " +
      "grant-access (allow a specific DID), publish-as-article (publish asset as an article).",
    parameters: {
      type: "object" as const,
      properties: {
        action: {
          type: "string" as const,
          enum: [
            "upload",
            "update",
            "list",
            "get",
            "content",
            "transcribe",
            "move-to-folder",
            "set-access",
            "grant-access",
            "publish-as-article",
          ],
          description: "Action to perform",
        },
        path: {
          type: "string" as const,
          description:
            "Local file path to upload (for upload). For update, either pass 'path' " +
            "(reads the file's text) or pass 'content' directly.",
        },
        content: {
          type: "string" as const,
          description:
            "New text content for the asset (for update). If omitted, 'path' is read instead.",
        },
        filename: {
          type: "string" as const,
          description: "Filename for the upload (defaults to basename of path)",
        },
        mimeType: {
          type: "string" as const,
          description: "MIME type (for upload, auto-detected from extension if omitted)",
        },
        context: {
          type: "string" as const,
          enum: [
            "profile",
            "chat",
            "events",
            "market",
            "bugs",
            "voice",
            "document",
            "outreach",
            "article",
            "essay",
          ],
          description: "Upload context — determines access level and folder (for upload)",
        },
        assetId: {
          type: "string" as const,
          description:
            "Asset ID (for update, get, move-to-folder, set-access, grant-access, publish-as-article)",
        },
        folderId: {
          type: "string" as const,
          description: "Folder ID to move asset into (for move-to-folder)",
        },
        access: {
          type: "string" as const,
          enum: ["public", "private", "conversation"],
          description: "Access level to set (for set-access)",
        },
        did: {
          type: "string" as const,
          description: "DID to grant access to (for grant-access)",
        },
        slug: {
          type: "string" as const,
          description: "URL slug for the article (for publish-as-article)",
        },
        title: {
          type: "string" as const,
          description: "Article title (for publish-as-article)",
        },
        subtitle: {
          type: "string" as const,
          description: "Article subtitle (optional, for publish-as-article)",
        },
        description: {
          type: "string" as const,
          description: "Article description (optional, for publish-as-article)",
        },
        status: {
          type: "string" as const,
          enum: ["POSTED", "REVIEW", "DRAFT"],
          description: "Article status (optional, defaults to POSTED, for publish-as-article)",
        },
        search: {
          type: "string" as const,
          description: "Search term for filtering assets (for list action)",
        },
        type: {
          type: "string" as const,
          enum: ["image", "audio", "video", "text"],
          description: "Filter by media type (for list action)",
        },
        limit: {
          type: "number" as const,
          description: "Max results to return (for list, default 20)",
        },
        onBehalfOf: {
          type: "string" as const,
          description:
            'DID to act on behalf of (agent delegation), or "self" to act as the agent itself with no delegation (#1545). The agent must have role:agent membership on the target DID.',
        },
      },
      required: ["action"],
    },
    async execute(
      _id: string,
      params: {
        action: string;
        path?: string;
        content?: string;
        filename?: string;
        mimeType?: string;
        context?: string;
        assetId?: string;
        folderId?: string;
        access?: string;
        did?: string;
        slug?: string;
        title?: string;
        subtitle?: string;
        description?: string;
        status?: string;
        search?: string;
        type?: string;
        limit?: number;
        onBehalfOf?: string;
      },
    ): Promise<ToolResult> {
      if (params.onBehalfOf && params.onBehalfOf !== "self" && !validateDid(params.onBehalfOf)) {
        return errorResult(`Invalid DID format for onBehalfOf: ${params.onBehalfOf}`);
      }
      try {
        switch (params.action) {
          case "upload": {
            if (!params.path) return errorResult("'path' is required for upload");
            const buffer = Buffer.from(await readFile(params.path));
            const basename = params.path.split("/").pop() || "upload";
            const filename = params.filename || basename;
            const mime = params.mimeType || guessMime(filename);
            const ctx = params.context ? { app: params.context } : undefined;
            const asset = await client.uploadMedia(buffer, filename, mime, ctx, params.onBehalfOf);
            return jsonResult(asset);
          }
          case "update": {
            if (!params.assetId) return errorResult("'assetId' is required for update");
            let content = params.content;
            if (content === undefined) {
              if (!params.path) {
                return errorResult("update requires either 'content' or 'path'");
              }
              content = new TextDecoder().decode(await readFile(params.path));
            }
            const result = await client.updateMediaContent(
              params.assetId,
              content,
              params.onBehalfOf,
            );
            return jsonResult(result);
          }
          case "list": {
            const result = await client.listMedia({
              search: params.search,
              type: params.type,
              limit: params.limit || 20,
              onBehalfOf: params.onBehalfOf,
            });
            if (!result.assets.length) return textResult("No media assets found");
            return jsonResult({ count: result.count, assets: truncateResults(result.assets) });
          }
          case "get": {
            if (!params.assetId) return errorResult("'assetId' is required for get");
            // getMedia now throws on real auth/permission/transport failures (no more
            // silent null masquerading as "not found"); null means a genuine 404.
            const asset = await client.getMedia(params.assetId, params.onBehalfOf);
            if (!asset) return textResult(`Asset not found (404): ${params.assetId}`);
            return jsonResult(asset);
          }
          case "content": {
            if (!params.assetId) return errorResult("'assetId' is required for content");
            const result = await client.getMediaContent(params.assetId, params.onBehalfOf);
            return jsonResult(result);
          }
          case "transcribe": {
            if (!params.assetId) return errorResult("'assetId' is required for transcribe");
            const result = await client.transcribeMedia(params.assetId, params.onBehalfOf);
            return jsonResult(result);
          }
          case "move-to-folder": {
            if (!params.assetId) return errorResult("'assetId' is required for move-to-folder");
            if (!params.folderId) return errorResult("'folderId' is required for move-to-folder");
            const result = await client.moveMediaToFolder(
              params.assetId,
              params.folderId,
              params.onBehalfOf,
            );
            return jsonResult(result);
          }
          case "set-access": {
            if (!params.assetId) return errorResult("'assetId' is required for set-access");
            if (!params.access) return errorResult("'access' is required for set-access");
            const asset = await client.setMediaAccess(
              params.assetId,
              params.access as "public" | "private" | "conversation",
              params.onBehalfOf,
            );
            return jsonResult(asset);
          }
          case "grant-access": {
            if (!params.assetId) return errorResult("'assetId' is required for grant-access");
            if (!params.did) return errorResult("'did' is required for grant-access");
            const asset = await client.grantMediaAccess(
              params.assetId,
              params.did,
              params.onBehalfOf,
            );
            return jsonResult(asset);
          }
          case "publish-as-article": {
            if (!params.assetId) return errorResult("'assetId' is required for publish-as-article");
            if (!params.slug) return errorResult("'slug' is required for publish-as-article");
            if (!params.title) return errorResult("'title' is required for publish-as-article");
            const asset = await client.publishMediaAsArticle(
              params.assetId,
              {
                slug: params.slug,
                title: params.title,
                subtitle: params.subtitle,
                description: params.description,
                status: (params.status as "POSTED" | "REVIEW" | "DRAFT") || "POSTED",
              },
              params.onBehalfOf,
            );
            return jsonResult(asset);
          }
          default:
            return errorResult(`Unknown action: ${params.action}`);
        }
      } catch (err: unknown) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

// --- MIME type inference from file extension ---

const EXT_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".webm": "audio/webm",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".csv": "text/csv",
};

function guessMime(filename: string): string {
  const ext = filename.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
  return EXT_MIME[ext] || "application/octet-stream";
}

// --- Chat tool ---

export function createChatTool(chat: ImajinChat) {
  return {
    name: "imajin_chat",
    label: "Imajin Chat",
    description:
      "Send and receive messages on the Imajin network. " +
      "Actions: send_dm (send a direct message to a DID or handle), " +
      "get_dms (get recent DMs with a specific person), " +
      "list_conversations (list all conversations), " +
      "send (send to any conversation DID), " +
      "get_messages (get messages from any conversation).",
    parameters: {
      type: "object" as const,
      properties: {
        action: {
          type: "string" as const,
          enum: ["send_dm", "get_dms", "list_conversations", "send", "get_messages"],
          description: "Action to perform",
        },
        to: {
          type: "string" as const,
          description: "Recipient DID for send_dm, or conversation DID for send/get_messages",
        },
        text: {
          type: "string" as const,
          description: "Message text to send",
        },
        replyTo: {
          type: "string" as const,
          description: "Message ID to reply to (optional)",
        },
        limit: {
          type: "number" as const,
          description: "Number of messages to fetch (default 20)",
        },
        onBehalfOf: {
          type: "string" as const,
          description:
            'DID to act on behalf of (agent delegation), or "self" to act as the agent itself with no delegation (#1545). The agent must have role:agent membership on the target DID.',
        },
      },
      required: ["action"],
    },
    async execute(
      _id: string,
      params: {
        action: string;
        to?: string;
        text?: string;
        replyTo?: string;
        limit?: number;
        onBehalfOf?: string;
      },
    ): Promise<ToolResult> {
      if (params.onBehalfOf && params.onBehalfOf !== "self" && !validateDid(params.onBehalfOf)) {
        return errorResult(`Invalid DID format for onBehalfOf: ${params.onBehalfOf}`);
      }
      try {
        switch (params.action) {
          case "send_dm": {
            if (!params.to) return errorResult("'to' (recipient DID) is required");
            if (!params.text) return errorResult("'text' is required");
            const msg = await chat.sendDM(
              params.to,
              params.text,
              params.replyTo,
              params.onBehalfOf,
            );
            return jsonResult(msg);
          }
          case "get_dms": {
            if (!params.to) return errorResult("'to' (recipient DID) is required");
            const result = await chat.getDMs(params.to, { limit: params.limit || 20 });
            if (!result.messages.length) return textResult("No DMs found");
            return jsonResult({
              messages: truncateResults(result.messages),
              hasMore: result.hasMore,
            });
          }
          case "list_conversations": {
            const convs = await chat.listConversations();
            if (!convs.length) return textResult("No conversations found");
            return jsonResult(truncateResults(convs));
          }
          case "send": {
            if (!params.to) return errorResult("'to' (conversation DID) is required");
            if (!params.text) return errorResult("'text' is required");
            const msg = await chat.sendMessage(params.to, params.text, {
              replyToMessageId: params.replyTo,
              onBehalfOf: params.onBehalfOf,
            });
            return jsonResult(msg);
          }
          case "get_messages": {
            if (!params.to) return errorResult("'to' (conversation DID) is required");
            const result = await chat.getMessages(params.to, { limit: params.limit || 20 });
            if (!result.messages.length) return textResult("No messages found");
            return jsonResult({
              messages: truncateResults(result.messages),
              hasMore: result.hasMore,
            });
          }
          default:
            return errorResult(`Unknown action: ${params.action}`);
        }
      } catch (err: unknown) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

// --- Status/doctor tool (#36 item 4) ---

/**
 * Extends the plugin's status/doctor-style output with the imajin model
 * provider's current catalog, last discovery result/time, and the proxy's
 * live `GET /healthz` body (#36 item 4). Framed as a tool (this plugin has
 * no other native doctor/status hook to extend) so it fits the existing
 * `imajin_*` tool surface and can be called on demand by the agent or an
 * operator without waiting for the 60s discovery cache to turn over —
 * `healthz` is always fetched fresh; the catalog/discovery fields reflect
 * the cache's last resolved state (`cache.peek()`). Only when discovery has
 * not yet attempted at all (`peek()` is null) does the tool run one attempt
 * itself (#55) so the report can never be a bare "never"; `refresh()` never
 * rejects, so this cannot fail the tool. Reports the catalog as `imajin/<id>`
 * refs plus `lastDiscovery` {fetchedAt, outcome, modelCount, error?} where a
 * failed attempt distinguishes `unreachable` from `route-error`.
 */
export function createImajinStatusTool(deps: {
  baseUrl: string;
  cache: ImajinCatalogCache;
  discovery?: { modelsUrl: string; refreshIntervalMs: number };
  /**
   * Local passthrough `/mcp` URL (#50). When set, status adds an `mcp` block:
   * reachability, tool count, registration check, send/write allowlist
   * guidance. Omitted = no `mcp` block (behaviour unchanged).
   */
  mcpUrl?: string;
  /** Live config reader for model allow-list coverage and MCP registration. */
  getConfig?: () => unknown;
  getDefaultRouting?: () => ImajinDefaultRoutingStatus | undefined;
  getIdentity?: () => StatusIdentity | undefined;
  nodeUrl?: string;
  /** Probe override (tests). */
  probeMcp?: (url: string) => Promise<McpProbeResult>;
  /** Ephemeral transport bound to the trusted host tool context's agentId. */
  mcpFetch?: typeof fetch;
}) {
  return {
    name: "imajin_status",
    label: "Imajin Provider Status",
    description:
      "Report the imajin OpenClaw model provider's current status (#36): the discovered " +
      "imajin/* catalog, allow-listed vs discovered-but-not-allowed refs, the last discovery result and timestamp (outcome ok | empty | unreachable | " +
      "route-error | auth-error | malformed | unconfigured), a fresh probe of the " +
      "kernel inference proxy's GET /healthz, and (#50) the kernel MCP passthrough: " +
      "reachability, tool count, whether the `imajin` MCP server is registered, and which " +
      "google_* send/write tools need an explicit operator enable. Includes the calling " +
      "agent's identity, last authentication and socket state, and a sources summary.",
    parameters: {
      type: "object" as const,
      properties: {},
    },
    async execute(): Promise<ToolResult> {
      if (deps.cache.peek() === null) {
        await deps.cache.refresh();
      }
      const healthz = await fetchImajinProxyHealthz(deps.baseUrl);
      const snapshot = buildImajinStatusSnapshot({
        baseUrl: deps.baseUrl,
        cacheState: deps.cache.peek(),
        healthz,
        discovery: deps.discovery,
      });
      let config: unknown;
      try {
        config = deps.getConfig?.();
      } catch {
        config = undefined;
      }
      const status = {
        plugin: pluginVersion,
        ...snapshot,
        ...(deps.getDefaultRouting ? { defaultRouting: deps.getDefaultRouting() } : {}),
        allowList: buildImajinAllowListStatus(deps.cache.peek()?.models ?? [], config),
        ...(deps.getIdentity ? { identity: deps.getIdentity() } : {}),
      };
      const sources = {
        passthrough: { url: resolveImajinHealthzUrl(deps.baseUrl), reachable: healthz.ok },
        discovery: {
          url: deps.discovery?.modelsUrl ?? null,
          outcome: deps.cache.peek()?.outcome ?? "never",
        },
        kernelNode: { url: deps.nodeUrl ?? null },
      };
      if (!deps.mcpUrl) return jsonResult({
        ...status, sources: { ...sources, kernelMcp: { reachable: null, outcome: "unconfigured" } },
      });
      const probe = deps.probeMcp
        ? await deps.probeMcp(deps.mcpUrl)
        : await probeKernelMcp(deps.mcpUrl, { fetchImpl: deps.mcpFetch });
      return jsonResult({
        ...status,
        mcp: buildMcpStatusBlock({ mcpUrl: deps.mcpUrl, probe, config }),
        sources: {
          ...sources,
          kernelMcp: {
            url: deps.mcpUrl, reachable: probe.ok, outcome: probe.outcome,
            ...(probe.httpStatus === undefined ? {} : { httpStatus: probe.httpStatus }),
            ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
          },
        },
      });
    },
  };
}
