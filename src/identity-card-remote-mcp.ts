import type { RemoteMcpConnection } from "./remote-mcp.js";
import type { liveGrants } from "./whoami-tool.js";
import { row, type ConnectorRow } from "./identity-card-facts.js";

export interface RemoteMcpSnapshot {
  connections: RemoteMcpConnection[] | null;
  grants: Awaited<ReturnType<typeof liveGrants>> | null;
}

/** Observation only: without a connection owner, no grant can be called sufficient. */
function grantFacts(snapshot: RemoteMcpSnapshot) {
  if (!snapshot.grants) return { grantStatus: "unavailable", grants: null };
  const grants = snapshot.grants.grants.filter(grant =>
    grant.capabilities.some(capability => capability.startsWith("remote-mcp:"))).map(grant => ({
    grantId: grant.grantId, delegatorDid: grant.delegatorDid, onBehalfOf: grant.onBehalfOf,
    capabilities: grant.capabilities.filter(capability => capability.startsWith("remote-mcp:")),
    audience: grant.audience, status: grant.status, expiresAt: grant.expiresAt, revokedAt: grant.revokedAt,
  }));
  return { grantStatus: "observed", grants };
}

export function remoteMcpRows(snapshot: RemoteMcpSnapshot): ConnectorRow[] {
  const { connections } = snapshot;
  const facts = grantFacts(snapshot);
  if (connections === null) return [row("remote MCP", {
    reason: "Remote MCP discovery unavailable; current kernel listing requires a direct human session",
    details: { kind: "remote-mcp", status: "unavailable", ...facts },
  })];
  if (!connections.length) return [row("remote MCP", {
    configured: false, grade: "Observed live", reason: "No remote MCP connections listed for this agent",
    details: { kind: "remote-mcp", status: "none", ...facts },
  })];
  return connections.map(connection => row("remote MCP", {
    configured: connection.phase === "approved", grade: "Observed live",
    reason: "Kernel metadata only; observed grants are not proof of authorization for this connection; no tool call observed",
    details: { kind: "remote-mcp", status: connection.phase, id: connection.id,
      server: connection.url, scopes: connection.scopes, readScope: connection.readScope,
      approvedToolCount: connection.tools.length, ...facts },
  }));
}
