/** Public remote-MCP contract; custody never enters this module. */
export interface RemoteMcpCall {
  ownerDid: string;
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
}

export interface RemoteMcpConnection {
  id: string;
  url: string;
  agentDid: string;
  phase: string;
  scopes: string[];
  readScope: string;
  tools: Array<{ name: string; readOnlyHint: boolean }>;
}

export class RemoteMcpRequestError extends Error {
  constructor(public readonly status: number, public readonly body: unknown, public readonly text: string) {
    super("Remote MCP request refused");
  }
}

export function remoteMcpId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[a-f0-9]{48}$/.test(value)) throw new Error("Invalid remote MCP connection id");
}

export function validateRemoteMcpCall(input: RemoteMcpCall): void {
  if (typeof input.ownerDid !== "string" || !/^did:imajin:[A-Za-z0-9:_-]+$/.test(input.ownerDid)) {
    throw new Error("Invalid remote MCP owner DID");
  }
  remoteMcpId(input.id);
  if (typeof input.name !== "string" || input.name.length < 1 || input.name.length > 128) {
    throw new Error("Invalid remote MCP tool name");
  }
  if (input.arguments !== undefined) object(input.arguments);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid remote MCP object");
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid remote MCP text");
  return value;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid remote MCP array");
  return value;
}

function serverUrl(value: unknown): string {
  const url = new URL(text(value));
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid remote MCP server");
  }
  return url.href;
}

function tool(value: unknown) {
  const entry = object(value);
  if (typeof entry.readOnlyHint !== "boolean") throw new Error("Invalid remote MCP read-only hint");
  return { name: text(entry.name), readOnlyHint: entry.readOnlyHint };
}

function connection(entry: Record<string, unknown>, agentDid: string): RemoteMcpConnection {
  remoteMcpId(entry.id);
  const approved = new Set(array(entry.approvedTools).map(text));
  return {
    id: entry.id, agentDid, url: serverUrl(entry.url), phase: text(entry.phase),
    scopes: array(entry.scopes).map(text), readScope: text(entry.readScope),
    tools: array(entry.tools).map(tool).filter(item => approved.has(item.name)),
  };
}

/** Project only documented public fields, scoped to this exact calling agent. */
export function remoteMcpConnections(value: unknown, agentDid: string): RemoteMcpConnection[] {
  return array(object(value).connections).map(object)
    .filter(entry => entry.agentDid === agentDid).map(entry => connection(entry, agentDid));
}
