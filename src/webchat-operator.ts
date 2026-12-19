import type { getPluginRuntimeGatewayRequestScope } from "openclaw/plugin-sdk/plugin-runtime";

export interface GatewayOperator {
  readonly deviceId?: string;
  /** Recheck the original transport, not an event's claimed authentication. */
  assertCurrent: () => void;
}

type ScopeReader = typeof getPluginRuntimeGatewayRequestScope;
type GatewayClient = NonNullable<NonNullable<ReturnType<ScopeReader>>["client"]>;
const PAIRED_AUTH_METHODS = new Set(["device-token", "password"]);
const IDENTITY_AUTH_METHODS = new Set(["tailscale", "trusted-proxy"]);

function validIdentity(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
    && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
}

function isOperatorClient(client: GatewayClient): boolean {
  const internal = client.internal;
  // The host stamps authenticatedControlUi only for the browser Control UI,
  // not openclaw-tui. Client id/mode alone are never authentication evidence.
  const tui = client.connect.client?.id === "openclaw-tui" && client.connect.client.mode === "ui"
    && (client.authPolicy?.authMethod === "token" || PAIRED_AUTH_METHODS.has(client.authPolicy?.authMethod ?? ""));
  return client.connect.role === "operator"
    && (internal?.authenticatedControlUi === true || tui) && internal?.authenticatedOperator === true
    && !internal.syntheticClient && !internal.agentRuntimeIdentity && !internal.agentToolCaller;
}

function operatorBinding(client: GatewayClient) {
  const method = client.authPolicy?.authMethod;
  const tokenDevice = client.internal?.operatorDeviceTokenIdentity?.deviceId;
  if (tokenDevice !== undefined
    && (!validIdentity(tokenDevice) || tokenDevice !== client.connect.device?.id)) return;
  if (IDENTITY_AUTH_METHODS.has(method ?? "")) {
    // The handshake validates connect.device's signature, independently of
    // device-token issuance. Identity-only proxy sessions use the policy user.
    const deviceId = client.connect.device?.id;
    const verifiedIdentity = client.authPolicy?.verifiedIdentity;
    if (![deviceId, verifiedIdentity].every((value) => value === undefined || validIdentity(value))) return;
    if (deviceId === undefined && verifiedIdentity === undefined) return;
    return { deviceId, verifiedIdentity };
  }
  if (method === "token" || (PAIRED_AUTH_METHODS.has(method ?? "") && validIdentity(tokenDevice))) {
    return { deviceId: tokenDevice, verifiedIdentity: undefined };
  }
}

/**
 * Verified against openclaw@2026.10.9 and 2026.12.10:
 * plugin-sdk/plugin-runtime exports the request-scoped reader. The handshake
 * stamps internal.authenticatedOperator for authenticated operators, but
 * internal.authenticatedControlUi only for openclaw-control-ui, not the TUI.
 * gateway-chat constructs openclaw-tui with mode "ui". The host also stamps
 * operatorDeviceTokenIdentity; authPolicy.authMethod is server-owned too.
 * 2026.12.10 also validates connect.device and captures the authenticated
 * Tailscale/proxy user as authPolicy.verifiedIdentity, without a device token.
 * Never inspect connect.auth, event metadata, sender labels or session names.
 */
export function readGatewayOperator(readScope: ScopeReader): GatewayOperator | undefined {
  try {
    const scope = readScope();
    const client = scope?.client;
    if (!client || !isOperatorClient(client) || !scope?.hasCurrentClientAuthority) return;
    const method = client.authPolicy?.authMethod;
    const clientId = client.connect.client?.id;
    const clientMode = client.connect.client?.mode;
    const binding = operatorBinding(client);
    if (!binding) return;
    const { deviceId, verifiedIdentity } = binding;
    const assertCurrent = () => {
      const current = operatorBinding(client);
      if (scope.signal?.aborted || client.connectionSignal?.aborted || client.invalidated
        || scope.client !== client || !isOperatorClient(client)
        || client.connect.client?.id !== clientId || client.connect.client?.mode !== clientMode
        || client.authPolicy?.authMethod !== method || !current
        || current.deviceId !== deviceId || current.verifiedIdentity !== verifiedIdentity
        || !scope.hasCurrentClientAuthority!()) throw new Error("Gateway operator authority unavailable");
    };
    assertCurrent();
    return Object.freeze({ ...deviceId === undefined ? {} : { deviceId }, assertCurrent });
  } catch {
    return undefined;
  }
}

/** Older hosts without this SDK seam fail closed; never infer auth from config. */
export async function createGatewayOperatorReader(): Promise<() => GatewayOperator | undefined> {
  try {
    const sdk = await import("openclaw/plugin-sdk/plugin-runtime");
    return () => readGatewayOperator(sdk.getPluginRuntimeGatewayRequestScope);
  } catch {
    return () => undefined;
  }
}
