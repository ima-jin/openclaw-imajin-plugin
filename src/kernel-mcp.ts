/**
 * Kernel MCP tools through the local passthrough `/mcp` (#50, proxy half
 * `ima-jin/imajin-ai#2368`).
 *
 * Architecture (do not bend):
 *  - The kernel never calls into the gateway. OpenClaw's own MCP client talks
 *    to the loopback passthrough (`http://127.0.0.1:8787/mcp` by default);
 *    the caller supplies its own agent app token in agent mode and the
 *    passthrough forwards it unchanged to the kernel's `/mcp`.
 *  - Agent-mode probes require a caller-bound authenticated transport.
 *    Credentials are never read from config, persisted there or logged.
 *    Its MCP footprint is (a) a read-only probe for `imajin_status`
 *    (`initialize` + `tools/list`), and (b) inspecting — never writing — the
 *    operator's `mcp.servers` entry so status can flag a misregistration.
 *  - Registering the server is an operator step (`mcp.servers.imajin`,
 *    OpenClaw's own MCP registry). The plugin does not write Gateway config
 *    (same posture as the model allow-list, see README).
 */

import { McpAuthError, MCP_CALLER_BLOCKER } from "./mcp-auth.js";

export const IMAJIN_MCP_PATH = "/mcp";
/** Suggested `mcp.servers.<name>` key. Status matches by URL, not by name. */
export const IMAJIN_MCP_SERVER_NAME = "imajin";
export const DEFAULT_MCP_PROBE_TIMEOUT_MS = 5_000;
const MAX_TOOL_PAGES = 20;
const MCP_PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "openclaw-imajin-plugin", version: "0.1.0" };

// --- URL resolution ---

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 47 /* "/" */) end -= 1;
  return value.slice(0, end);
}

const OPENAI_V1_SUFFIX = "/openai/v1";

/** Proxy root + `/mcp`, or an explicit `mcpUrl` override (trailing slash trimmed). */
export function resolveImajinMcpUrl(
  config: { mcpUrl?: string } | undefined,
  proxyBaseUrl: string,
): string {
  const override = config?.mcpUrl?.trim();
  if (override) return trimTrailingSlashes(override);
  let root = trimTrailingSlashes(proxyBaseUrl);
  if (root.endsWith(OPENAI_V1_SUFFIX)) root = root.slice(0, -OPENAI_V1_SUFFIX.length);
  return `${trimTrailingSlashes(root)}${IMAJIN_MCP_PATH}`;
}

// --- Tool classification (allowlist guidance) ---

export type McpToolAccess = "read" | "gated";

const READ_VERBS = new Set(["get", "list", "search", "read", "find", "query", "free"]);
// Anything that sends, mutates, shares, or arms a side effect (e.g. gmail
// `watch` registers a push subscription although its scope is `read`).
const WRITE_VERBS = new Set([
  "send",
  "create",
  "update",
  "delete",
  "trash",
  "untrash",
  "modify",
  "move",
  "copy",
  "share",
  "insert",
  "patch",
  "draft",
  "reply",
  "forward",
  "archive",
  "label",
  "upload",
  "import",
  "append",
  "set",
  "add",
  "remove",
  "cancel",
  "accept",
  "decline",
  "watch",
  "stop",
  "write",
]);

/**
 * Registration-time default-deny for send/write tools: `*`-globs derived from
 * `WRITE_VERBS`, for `openclaw mcp add --exclude` (the plugin never writes
 * config). Enabling a gated tool means removing its glob or name from
 * `exclude`. Globs cannot deny unrecognised verbs — `suggestedToolFilter`
 * (exact-name include list) is the stricter follow-up.
 */
export const GATED_TOOL_EXCLUDE_GLOBS: readonly string[] = [...WRITE_VERBS].map(
  (verb) => `google_*_${verb}*`,
);

/** The documented registration one-liner, gated at registration time. */
export function buildMcpAddCommand(mcpUrl: string): string {
  const globs = GATED_TOOL_EXCLUDE_GLOBS.join(",");
  return (
    `openclaw mcp add ${IMAJIN_MCP_SERVER_NAME} --url ${mcpUrl} ` +
    `--transport streamable-http --exclude '${globs}'`
  );
}

/**
 * `google_*` tools only. Default-deny: a write verb anywhere in the name, or a
 * name with no recognised read verb, is `gated` (needs explicit operator
 * enable). Returns `undefined` for non-google tools — they are not covered by
 * the #50 guidance and are never classified or gated by this plugin.
 */
export function classifyGoogleMcpTool(name: string): McpToolAccess | undefined {
  if (!name.startsWith("google_")) return undefined;
  const [, , ...verbTokens] = name.split("_"); // google, <service>, verb...
  if (verbTokens.some((token) => WRITE_VERBS.has(token))) return "gated";
  return verbTokens.length > 0 && READ_VERBS.has(verbTokens[0]) ? "read" : "gated";
}

/** `*`-glob match, the same simple form OpenClaw's `toolFilter` uses (no regex). */
function globMatches(pattern: string, name: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === name;
  const first = parts[0];
  const last = parts.at(-1) ?? "";
  if (!name.startsWith(first)) return false;
  let pos = first.length;
  for (const part of parts.slice(1, -1)) {
    const at = name.indexOf(part, pos);
    if (at < 0) return false;
    pos = at + part.length;
  }
  return name.length - last.length >= pos && name.endsWith(last);
}

export interface McpToolFilter {
  include?: string[];
  exclude?: string[];
}

export function toolPassesFilter(name: string, filter: McpToolFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.include && !filter.include.some((p) => globMatches(p, name))) return false;
  if (filter.exclude?.some((p) => globMatches(p, name))) return false;
  return true;
}

export interface McpAllowlistGuidance {
  /** google_* tools that are safe to leave on (read verbs only). */
  googleReadTools: string[];
  /** google_* tools needing explicit operator enable (send/write/side-effect/unrecognised). */
  gatedTools: string[];
  /** Default-deny `toolFilter`: everything except the gated tools, by exact name. */
  suggestedToolFilter: { include: string[] };
}

export function buildMcpAllowlistGuidance(toolNames: readonly string[]): McpAllowlistGuidance {
  const googleReadTools: string[] = [];
  const gatedTools: string[] = [];
  const include: string[] = [];
  for (const name of toolNames) {
    const access = classifyGoogleMcpTool(name);
    if (access === "gated") {
      gatedTools.push(name);
      continue;
    }
    if (access === "read") googleReadTools.push(name);
    include.push(name);
  }
  return { googleReadTools, gatedTools, suggestedToolFilter: { include } };
}

// --- Registration inspection (read-only) ---

export interface McpRegistrationReport {
  registered: boolean;
  /** `mcp.servers` key of the matching entry. */
  name?: string;
  enabled?: boolean;
  transport?: string;
  /**
   * True when the entry carries `headers`: the proxy owns identity, so this is
   * a misconfiguration (a credential would live in openclaw.json). Header
   * VALUES are never read into the report.
   */
  hasHeaders?: boolean;
  warnings: string[];
  /** The entry's `toolFilter`, when present (tool-name patterns only, no secrets). */
  toolFilter?: McpToolFilter;
}

function normalizeUrl(url: string): string {
  return trimTrailingSlashes(url.trim()).toLowerCase();
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined;
}

function readToolFilter(raw: unknown): McpToolFilter | undefined {
  const filter = raw as { include?: unknown; exclude?: unknown } | undefined;
  const include = stringArray(filter?.include);
  const exclude = stringArray(filter?.exclude);
  if (!include && !exclude) return undefined;
  return { ...(include ? { include } : {}), ...(exclude ? { exclude } : {}) };
}

function describeServerEntry(name: string, server: Record<string, unknown>): McpRegistrationReport {
  const warnings: string[] = [];
  const headers = server.headers;
  const hasHeaders =
    typeof headers === "object" && headers !== null && Object.keys(headers).length > 0;
  if (hasHeaders) {
    warnings.push(
      "mcp.servers entry sets headers — remove them: each caller must mint its own app token, " +
        "no credential belongs in openclaw.json",
    );
  }
  const transport = typeof server.transport === "string" ? server.transport : undefined;
  if (transport !== undefined && transport !== "streamable-http") {
    warnings.push(`mcp.servers transport is "${transport}" — use "streamable-http"`);
  }
  const toolFilter = readToolFilter(server.toolFilter);
  return {
    registered: true,
    name,
    enabled: server.enabled !== false,
    ...(transport === undefined ? {} : { transport }),
    hasHeaders,
    warnings,
    ...(toolFilter ? { toolFilter } : {}),
  };
}

/** Finds the `mcp.servers` entry whose `url` is `mcpUrl` in an OpenClaw config object. */
export function inspectMcpRegistration(cfg: unknown, mcpUrl: string): McpRegistrationReport {
  const servers = (cfg as { mcp?: { servers?: unknown } } | undefined)?.mcp?.servers;
  if (typeof servers !== "object" || servers === null) {
    return { registered: false, warnings: [] };
  }
  const target = normalizeUrl(mcpUrl);
  for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
    const server = entry as Record<string, unknown> | null;
    if (typeof server?.url === "string" && normalizeUrl(server.url) === target) {
      return describeServerEntry(name, server);
    }
  }
  return { registered: false, warnings: [] };
}

// --- Probe ---

export type McpProbeOutcome =
  | "ok"
  | "unreachable"
  /** Proxy up but no `mcp` route configured (HTTP 422 `no_route_configured`). */
  | "not-configured"
  /** 401/403: attestation rejected / carries no MCP scope. */
  | "auth-error"
  | "route-error"
  | "malformed";

export interface McpProbeResult {
  url: string;
  outcome: McpProbeOutcome;
  ok: boolean;
  httpStatus?: number;
  /** Proxy error code (`insufficient_scope`, `attestation_rejected`, …) when it sent one. */
  errorCode?: string;
  error?: string;
  toolCount: number;
  tools: string[];
  serverName?: string;
}

class McpProbeError extends Error {
  constructor(
    readonly outcome: Exclude<McpProbeOutcome, "ok">,
    message: string,
    readonly httpStatus?: number,
    readonly errorCode?: string,
  ) {
    super(message);
  }
}

type FetchLike = typeof fetch;

interface RpcReply {
  status: number;
  sessionId?: string;
  message?: { result?: unknown; error?: { code?: number; message?: string } };
}

/** Pulls the JSON-RPC reply for `id` out of a JSON body or an SSE stream. */
function parseRpcBody(text: string, contentType: string, id: number): RpcReply["message"] {
  if (contentType.includes("text/event-stream")) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      try {
        const parsed = JSON.parse(data) as { id?: unknown };
        if (parsed.id === id) return parsed as RpcReply["message"];
      } catch {
        // ignore non-JSON events
      }
    }
    return undefined;
  }
  try {
    return JSON.parse(text) as RpcReply["message"];
  } catch {
    return undefined;
  }
}

function classifyHttpFailure(status: number, text: string): McpProbeError {
  let code: string | undefined;
  try {
    const body = JSON.parse(text) as { error?: unknown };
    if (typeof body.error === "string" && [
      "no_route_configured", "insufficient_scope", "invalid_agent_credential",
      "attestation_rejected", "kernel_unavailable",
    ].includes(body.error)) code = body.error;
  } catch {
    // Upstream bodies may echo credentials; never include them in diagnostics.
  }
  if (status === 422 && code === "no_route_configured") {
    return new McpProbeError("not-configured", "passthrough has no mcp route", status, code);
  }
  if (status === 401 || status === 403) {
    return new McpProbeError("auth-error", `passthrough refused MCP (${status})`, status, code);
  }
  if (status === 502 || status === 503 || status === 504) {
    return new McpProbeError("unreachable", `kernel unavailable via passthrough (${status})`, status, code);
  }
  return new McpProbeError("route-error", `POST /mcp returned ${status}`, status, code);
}

function toProbeError(err: unknown): McpProbeError {
  if (err instanceof McpProbeError) return err;
  if (err instanceof McpAuthError) return new McpProbeError("auth-error", err.message, err.status);
  return new McpProbeError("unreachable", "MCP transport unavailable");
}

interface RpcContext {
  url: string;
  fetchImpl: FetchLike;
  timeoutMs: number;
  sessionId?: string;
}

/** One JSON-RPC POST through the caller-bound transport. */
async function sendRpc(
  ctx: RpcContext,
  body: Record<string, unknown>,
  expectReply: boolean,
): Promise<RpcReply> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
  };
  if (ctx.sessionId) headers["Mcp-Session-Id"] = ctx.sessionId;
  let res: Response;
  try {
    res = await ctx.fetchImpl(ctx.url, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
  } catch (err) {
    throw toProbeError(err);
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) throw classifyHttpFailure(res.status, text);
  const sessionId = res.headers.get("mcp-session-id") ?? undefined;
  if (!expectReply) return { status: res.status, sessionId };
  const message = parseRpcBody(text, res.headers.get("content-type") ?? "", body.id as number);
  if (!message) throw new McpProbeError("malformed", "POST /mcp returned no JSON-RPC reply", res.status);
  if (message.error) {
    throw new McpProbeError("route-error", "MCP JSON-RPC request refused", res.status);
  }
  return { status: res.status, sessionId, message };
}

/** Paginated `tools/list`; returns tool names. */
async function listToolNames(ctx: RpcContext, firstId: number): Promise<string[]> {
  const tools: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
    const reply = await sendRpc(
      ctx,
      {
        jsonrpc: "2.0",
        id: firstId + page,
        method: "tools/list",
        ...(cursor ? { params: { cursor } } : {}),
      },
      true,
    );
    const result = reply.message?.result as { tools?: unknown; nextCursor?: unknown } | undefined;
    if (!Array.isArray(result?.tools)) {
      throw new McpProbeError("malformed", "tools/list result has no `tools` array", reply.status);
    }
    for (const tool of result.tools as Array<{ name?: unknown }>) {
      if (typeof tool?.name === "string") tools.push(tool.name);
    }
    if (typeof result.nextCursor !== "string" || !result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return tools;
}

function failedProbe(url: string, failure: McpProbeError): McpProbeResult {
  return {
    url,
    outcome: failure.outcome,
    ok: false,
    ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
    ...(failure.errorCode ? { errorCode: failure.errorCode } : {}),
    error: failure.message,
    toolCount: 0,
    tools: [],
  };
}

/**
 * Read-only reachability probe: `initialize` -> `notifications/initialized` ->
 * `tools/list` (paginated). Requires caller authentication; `Mcp-Session-Id` is
 * echoed back as the transport requires. Never throws — failures are
 * reported in the returned shape.
 */
export async function probeKernelMcp(
  url: string,
  options: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<McpProbeResult> {
  if (!options.fetchImpl) return failedProbe(url, new McpProbeError(
    "auth-error", "MCP calling agent identity required; configure agents.<id> with its own sealed identity",
  ));
  const ctx: RpcContext = {
    url,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? DEFAULT_MCP_PROBE_TIMEOUT_MS,
  };
  try {
    const init = await sendRpc(
      ctx,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      },
      true,
    );
    ctx.sessionId = init.sessionId;
    const serverInfo = (init.message?.result as { serverInfo?: { name?: unknown } } | undefined)
      ?.serverInfo;
    const serverName = typeof serverInfo?.name === "string" ? serverInfo.name : undefined;
    await sendRpc(ctx, { jsonrpc: "2.0", method: "notifications/initialized" }, false);
    const tools = await listToolNames(ctx, 2);
    return {
      url,
      outcome: "ok",
      ok: true,
      toolCount: tools.length,
      tools,
      ...(serverName ? { serverName } : {}),
    };
  } catch (err) {
    return failedProbe(url, toProbeError(err));
  }
}

// --- Status block ---

export interface McpStatusBlock {
  url: string;
  /** Never infer host tool readiness from a successful status probe. */
  agentModeReady: false;
  toolPathBlocker: string;
  reachable: boolean;
  outcome: McpProbeOutcome;
  httpStatus?: number;
  errorCode?: string;
  error?: string;
  toolCount: number;
  googleToolCount: number;
  serverName?: string;
  registration: McpRegistrationReport | { registered: null; note: string };
  allowlist: McpAllowlistGuidance & {
    /** Gated tools the current `mcp.servers` toolFilter would expose (needs explicit enable). */
    gatedToolsExposed: string[];
  };
  /** Operator-facing nudges: not registered, headers present, write tools exposed. */
  warnings: string[];
  identityNote: string;
}

export const MCP_IDENTITY_NOTE =
  "MCP probes require the calling agent's own MCP app token and configured x-acting-as. " +
  "Probe success does not prove host MCP tool readiness: " + MCP_CALLER_BLOCKER;

export function buildMcpStatusBlock(params: {
  mcpUrl: string;
  probe: McpProbeResult;
  /** Live OpenClaw config (`api.runtime.config.current()`), when available. */
  config?: unknown;
}): McpStatusBlock {
  const { probe, mcpUrl } = params;
  const registration =
    params.config === undefined
      ? ({
          registered: null,
          note: "OpenClaw config not readable from the plugin; run `openclaw mcp show` to verify registration",
        } as const)
      : inspectMcpRegistration(params.config, mcpUrl);
  const guidance = buildMcpAllowlistGuidance(probe.tools);
  const filter = "toolFilter" in registration ? registration.toolFilter : undefined;
  const gatedToolsExposed =
    registration.registered === true
      ? guidance.gatedTools.filter((name) => toolPassesFilter(name, filter))
      : [];

  const warnings: string[] = [];
  if (registration.registered === false) {
    warnings.push(
      `no mcp.servers entry points at ${mcpUrl} — register it (send/write tools excluded by default; ` +
        `to enable one, remove its glob or name from --exclude): ${buildMcpAddCommand(mcpUrl)}`,
    );
  }
  if (registration.registered === true) warnings.push(...registration.warnings);
  if (gatedToolsExposed.length > 0) {
    warnings.push(
      `send/write tools are exposed to the agent (${gatedToolsExposed.join(", ")}) — ` +
        "set the mcp.servers toolFilter to allowlist.suggestedToolFilter unless that is intended",
    );
  }
  if (!probe.ok) warnings.push(`MCP probe ${probe.outcome}: ${probe.error ?? "no detail"}`);

  return {
    url: mcpUrl,
    agentModeReady: false,
    toolPathBlocker: MCP_CALLER_BLOCKER,
    reachable: probe.ok,
    outcome: probe.outcome,
    ...(probe.httpStatus === undefined ? {} : { httpStatus: probe.httpStatus }),
    ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
    ...(probe.error ? { error: probe.error } : {}),
    toolCount: probe.toolCount,
    googleToolCount: probe.tools.filter((name) => name.startsWith("google_")).length,
    ...(probe.serverName ? { serverName: probe.serverName } : {}),
    registration,
    allowlist: { ...guidance, gatedToolsExposed },
    warnings,
    identityNote: MCP_IDENTITY_NOTE,
  };
}
