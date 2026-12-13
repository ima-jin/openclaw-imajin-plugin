import { createHash } from "node:crypto";

export const GATEWAY_USAGE_SOURCE = "openclaw-hooks";
type Rate = readonly [input: number, output: number, cacheRead: number, cacheWrite: number];

// USD / million tokens, list-price estimates, not vendor invoices.
// Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
// Moonshot: https://platform.moonshot.ai/docs/pricing/chat
const RATES: Readonly<Record<string, Rate>> = {
  "claude-opus-4": [15, 75, 1.5, 18.75],
  "claude-opus-4-1": [15, 75, 1.5, 18.75],
  "claude-opus-4-5": [5, 25, 0.5, 6.25],
  "claude-opus-4-6": [5, 25, 0.5, 6.25],
  "claude-sonnet-4": [3, 15, 0.3, 3.75],
  "claude-sonnet-4-5": [3, 15, 0.3, 3.75],
  "claude-sonnet-4-6": [3, 15, 0.3, 3.75],
  "claude-haiku-4-5": [1, 5, 0.1, 1.25],
  "claude-3-5-haiku": [0.8, 4, 0.08, 1],
  "kimi-k2": [0.6, 2.5, 0.15, 0.6],
  "kimi-k2-0711-preview": [0.6, 2.5, 0.15, 0.6],
  "kimi-k2-0905-preview": [0.6, 2.5, 0.15, 0.6],
  "kimi-k2-thinking": [0.6, 2.5, 0.15, 0.6],
  "kimi-k2.5": [0.6, 3, 0.1, 0.6],
};

export interface GatewayUsageRow {
  source: typeof GATEWAY_USAGE_SOURCE;
  resource: string;
  provider: string;
  model: string;
  tokens_in?: number;
  tokens_out?: number;
  tokens_cache_read?: number;
  tokens_cache_write?: number;
  quantity?: number;
  unit: "tokens";
  cost_usd?: number;
  session_id: string;
  external_id: string;
  ts: string;
  acting_for?: string;
}

export function usageRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : undefined;
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value);
}

export function gatewayCost(provider: string, model: string, counts: readonly number[]): number | undefined {
  if (provider === "ollama") return 0;
  if ((provider === "anthropic") !== model.startsWith("claude-")) return;
  const name = model.replace(/-\d{8}$/, "");
  const rate = RATES[model] ?? RATES[name];
  if (!rate || !["anthropic", "moonshot", "kimi", "moonshotai"].includes(provider)) return;
  return Math.round(counts.reduce((sum, value, i) => sum + value * rate[i], 0) * 100) / 1e8;
}

/** Explicit allowlist: no prompts, content, headers, credentials or raw sessions. */
export function mapGatewayUsage(input: {
  did: string; principal?: string; loopId: string; runId: string; turn: string;
  provider: unknown; model: unknown; usage: unknown; at: number;
}): GatewayUsageRow | undefined {
  if (!identifier(input.provider) || !identifier(input.model)
    || input.provider === "imajin" || input.model.startsWith("imajin/")) return;
  const usage = usageRecord(input.usage);
  const values = [usage.input, usage.output, usage.cacheRead ?? 0, usage.cacheWrite ?? 0].map(count);
  const complete = values.every((value) => value !== undefined);
  const counts = values as number[];
  const provider = input.provider;
  const model = input.model.startsWith(`${provider}/`) ? input.model.slice(provider.length + 1) : input.model;
  const cost = complete ? gatewayCost(provider, model, counts) : undefined;
  const id = createHash("sha256").update(JSON.stringify([input.did, input.runId, input.turn])).digest("hex");
  return {
    source: GATEWAY_USAGE_SOURCE, resource: `model:${provider}/${model}`, provider, model,
    ...(values[0] !== undefined ? { tokens_in: values[0] } : {}),
    ...(values[1] !== undefined ? { tokens_out: values[1] } : {}),
    ...(values[2] !== undefined ? { tokens_cache_read: values[2] } : {}),
    ...(values[3] !== undefined ? { tokens_cache_write: values[3] } : {}),
    ...(complete ? { quantity: counts.reduce((sum, value) => sum + value, 0) } : {}),
    ...(cost !== undefined ? { cost_usd: cost } : {}),
    unit: "tokens", session_id: input.loopId, external_id: `${input.runId}:${id}`,
    ts: new Date(input.at).toISOString(),
    ...(input.principal ? { acting_for: input.principal } : {}),
  };
}
