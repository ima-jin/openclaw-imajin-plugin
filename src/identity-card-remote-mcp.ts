import type { RemoteMcpConnection } from "./remote-mcp.js";
import { row, type ConnectorRow } from "./identity-card-facts.js";

const grants = () => ({ "remote-mcp:read": "unavailable", "remote-mcp:write": "unavailable" });

export function remoteMcpRows(connections: RemoteMcpConnection[] | null): ConnectorRow[] {
  if (connections === null) return [row("remote MCP", {
    reason: "Remote MCP discovery unavailable; current kernel listing requires a direct human session",
    details: { kind: "remote-mcp", status: "unavailable", grantStatus: "unavailable", grants: grants() },
  })];
  if (!connections.length) return [row("remote MCP", {
    configured: false, grade: "Observed live", reason: "No remote MCP connections listed for this agent",
    details: { kind: "remote-mcp", status: "none", grantStatus: "unavailable", grants: grants() },
  })];
  return connections.map(connection => row("remote MCP", {
    configured: connection.phase === "approved", grade: "Observed live",
    reason: "Kernel connection metadata only; owner and live grant status unavailable in the current contract; no tool call observed",
    details: { kind: "remote-mcp", status: connection.phase, id: connection.id,
      server: connection.url, scopes: connection.scopes, readScope: connection.readScope,
      approvedToolCount: connection.tools.length, grantStatus: "unavailable", grants: grants() },
  }));
}
