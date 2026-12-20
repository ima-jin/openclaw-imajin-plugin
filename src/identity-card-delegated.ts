import { publicText, record, row, type ConnectorRow } from "./identity-card-facts.js";
import { redactWakeText } from "./wake-redaction.js";

function publicProse(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048 || /[\r\n]/.test(value)) return null;
  return redactWakeText(value);
}

function reason(value: unknown) {
  const source = record(value);
  return { code: publicText(source.code), message: publicProse(source.message) };
}

/** Kernel fixing controls are root-relative links, not credential paths or arbitrary URLs. */
function fixHref(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048 || !value.startsWith("/")
    || value.startsWith("//") || /[\\\r\n]/.test(value)) return null;
  return redactWakeText(value);
}

function scopes(value: unknown): string[] {
  return Array.isArray(value) ? value.map(publicText).filter((scope): scope is string => scope !== null) : [];
}

function usabilityStatus(usable: boolean | null): string {
  if (usable === null) return "unknown";
  return usable ? "usable" : "denied";
}

function delegatedRow(value: unknown): ConnectorRow {
  const source = record(value);
  const usable = typeof source.usable === "boolean" ? source.usable : null;
  const denial = source.reason ? reason(source.reason) : null;
  const fix = record(source.fix);
  return row(publicText(source.provider) ?? "unknown connector", {
    configured: typeof source.configured === "boolean" ? source.configured : null,
    owner: publicText(source.ownerDid),
    provider: publicText(source.provider),
    flagged: usable !== true,
    reason: denial?.message ?? (usable === true
      ? "Kernel reports delegated connector usable; credentials not probed and no service call observed"
      : "Delegated connector denied or usability unknown; no fallback inferred"),
    details: {
      kind: "delegated", grantId: publicText(source.grantId), grantorDid: publicText(source.grantorDid),
      ownerDid: publicText(source.ownerDid), family: publicText(source.family), slot: publicText(source.slot),
      grantedScopes: scopes(source.grantedScopes), authorizedScopes: scopes(source.authorizedScopes),
      authority: publicText(source.authority), grantStatus: publicText(source.grantStatus), usable, status: usabilityStatus(usable),
      configurationStatus: publicText(source.configurationStatus), credentialStatus: publicText(source.credentialStatus),
      label: publicProse(source.label), accountEmail: publicText(source.accountEmail),
      reason: denial,
      fix: source.fix ? { control: publicProse(fix.control), href: fixHref(fix.href), actingDid: publicText(fix.actingDid) } : null,
      evidence: { kernel: "Observed live", outboundIdentity: "Unverified" },
    },
  });
}

/** Append only: delegated rows must never enter the own/gateway connector merge. */
export function delegatedSection(body: Record<string, any> | null): {
  rows: ConnectorRow[];
  status?: { status: string; reason?: ReturnType<typeof reason> };
} {
  if (!body || (body.delegatedConnectors === undefined && body.delegatedConnectorsStatus === undefined)) return { rows: [] };
  const status = record(body.delegatedConnectorsStatus);
  if (!Array.isArray(body.delegatedConnectors)
    || (body.delegatedConnectorsStatus !== undefined && status.status !== "available")) {
    return { rows: [], status: { status: "unavailable", reason: status.reason ? reason(status.reason) : {
      code: "delegated_connectors_unavailable", message: "Delegated connector discovery is unavailable.",
    } } };
  }
  return { rows: body.delegatedConnectors.map(delegatedRow), status: { status: "available" } };
}
