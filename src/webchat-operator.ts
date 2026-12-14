import type { getPluginRuntimeGatewayRequestScope } from "openclaw/plugin-sdk/plugin-runtime";

export interface GatewayOperator {
  readonly deviceId?: string;
  /** Recheck the original transport, not an event's claimed authentication. */
  assertCurrent: () => void;
}

type ScopeReader = typeof getPluginRuntimeGatewayRequestScope;
const PAIRED_AUTH_METHODS = new Set(["device-token", "password", "tailscale", "trusted-proxy"]);

function validDeviceId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
    && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Verified against openclaw@2026.10.9 and 2026.12.10:
 * plugin-sdk/plugin-runtime exports the request-scoped reader. The handshake
 * stamps internal.authenticatedControlUi/authenticatedOperator and
 * operatorDeviceTokenIdentity; authPolicy.authMethod is server-owned too.
 * Never inspect connect.auth, event metadata, sender labels or session names.
 */
export function readGatewayOperator(readScope: ScopeReader): GatewayOperator | undefined {
  try {
    const scope = readScope();
    const client = scope?.client;
    const internal = client?.internal;
    if (!client || client.connect.role !== "operator"
      || internal?.authenticatedControlUi !== true || internal.authenticatedOperator !== true
      || internal.syntheticClient || internal.agentRuntimeIdentity || internal.agentToolCaller
      || !scope.hasCurrentClientAuthority) return;
    const method = client.authPolicy?.authMethod;
    const deviceId = internal.operatorDeviceTokenIdentity?.deviceId;
    if (deviceId !== undefined && (!validDeviceId(deviceId) || deviceId !== client.connect.device?.id)) return;
    if (method !== "token" && !(PAIRED_AUTH_METHODS.has(method ?? "") && validDeviceId(deviceId))) return;
    const assertCurrent = () => {
      if (scope.signal?.aborted || client.connectionSignal?.aborted || client.invalidated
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
