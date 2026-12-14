import { afterEach, describe, expect, it, vi } from "vitest";
import type { getPluginRuntimeGatewayRequestScope } from "openclaw/plugin-sdk/plugin-runtime";
import * as sdk from "openclaw/plugin-sdk/plugin-runtime";
import { createGatewayOperatorReader, readGatewayOperator } from "./webchat-operator.js";

function fixture() {
  const scope = {
    hasCurrentClientAuthority: vi.fn(() => true),
    signal: new AbortController().signal,
    client: {
      connect: { role: "operator", device: { id: "paired-device" } },
      authPolicy: { authMethod: "device-token" },
      internal: {
        authenticatedControlUi: true, authenticatedOperator: true,
        operatorDeviceTokenIdentity: { deviceId: "paired-device" },
      },
      connectionSignal: new AbortController().signal,
      invalidated: false,
    },
  };
  return scope;
}

afterEach(() => vi.restoreAllMocks());

describe("server-owned Control UI operator evidence", () => {
  it("reads a paired device and rechecks the exact live authority", () => {
    const scope = fixture();
    const operator = readGatewayOperator(() => scope)!;
    expect(operator.deviceId).toBe("paired-device");
    expect(Object.isFrozen(operator)).toBe(true);
    operator.assertCurrent();
    scope.hasCurrentClientAuthority.mockReturnValue(false);
    expect(() => operator.assertCurrent()).toThrow("authority unavailable");
  });

  it("accepts token-authenticated Control UI without a paired device", () => {
    const scope = fixture();
    const client = {
      ...scope.client, connect: { role: "operator" }, authPolicy: { authMethod: "token" },
      internal: { authenticatedControlUi: true, authenticatedOperator: true },
    };
    expect(readGatewayOperator(() => ({ ...scope, client }))).toEqual({ assertCurrent: expect.any(Function) });
  });

  it.each(["password", "tailscale", "trusted-proxy"])("accepts %s only with verified paired-device evidence", (authMethod) => {
    const scope = fixture();
    scope.client.authPolicy.authMethod = authMethod;
    expect(readGatewayOperator(() => scope)?.deviceId).toBe("paired-device");
    const client = { ...scope.client, internal: { authenticatedControlUi: true, authenticatedOperator: true } };
    expect(readGatewayOperator(() => ({ ...scope, client }))).toBeUndefined();
  });

  it.each([
    undefined, {}, { client: null }, { client: { connect: { role: "operator" } } },
  ])("refuses missing scope, client, handshake evidence or authority %#", (scope) => {
    expect(readGatewayOperator(() => scope as ReturnType<typeof getPluginRuntimeGatewayRequestScope>)).toBeUndefined();
  });

  it.each(["none", "unknown", "", undefined])("refuses unrecognized auth method %s even with a device claim", (authMethod) => {
    const scope = fixture();
    const client = { ...scope.client, authPolicy: { authMethod } };
    expect(readGatewayOperator(() => ({ ...scope, client }))).toBeUndefined();
  });

  it.each([
    { authenticatedControlUi: false }, { authenticatedOperator: false },
    { syntheticClient: true }, { agentRuntimeIdentity: {} }, { agentToolCaller: {} },
  ])("rejects non-Control UI, unauthenticated or synthetic clients %#", (change) => {
    const scope = fixture();
    Object.assign(scope.client.internal, change);
    expect(readGatewayOperator(() => scope)).toBeUndefined();
  });

  it.each(["node", "", undefined])("refuses a non-operator role %s", (role) => {
    const scope = fixture();
    const client = { ...scope.client, connect: { ...scope.client.connect, role } };
    expect(readGatewayOperator(() => ({ ...scope, client }))).toBeUndefined();
  });

  it.each(["", " ", "a\nb", "a".repeat(513), "different-device"])("rejects invalid/mismatched verified device %#", (deviceId) => {
    const scope = fixture();
    scope.client.internal.operatorDeviceTokenIdentity.deviceId = deviceId;
    expect(readGatewayOperator(() => scope)).toBeUndefined();
  });

  it("does not accept a wire device ID in place of server-verified paired identity", () => {
    const scope = fixture();
    const client = { ...scope.client, internal: { authenticatedControlUi: true, authenticatedOperator: true } };
    expect(readGatewayOperator(() => ({ ...scope, client }))).toBeUndefined();
  });

  it.each(["signal", "connection", "invalidated", "missing", "false", "throws"])("fails closed for authority %s", (failure) => {
    const scope = fixture();
    const stopped = new AbortController();
    stopped.abort();
    if (failure === "signal") scope.signal = stopped.signal;
    if (failure === "connection") scope.client.connectionSignal = stopped.signal;
    if (failure === "invalidated") scope.client.invalidated = true;
    if (failure === "false") scope.hasCurrentClientAuthority.mockReturnValue(false);
    if (failure === "throws") scope.hasCurrentClientAuthority.mockImplementation(() => { throw new Error("private"); });
    const read = () => failure === "missing" ? { ...scope, hasCurrentClientAuthority: undefined } : scope;
    expect(readGatewayOperator(read)).toBeUndefined();
  });

  it("catches unavailable readers and loads the SDK once, not a cached caller", async () => {
    expect(readGatewayOperator(() => { throw new Error("private"); })).toBeUndefined();
    const getScope = vi.spyOn(sdk, "getPluginRuntimeGatewayRequestScope");
    const reader = await createGatewayOperatorReader();
    getScope.mockReturnValue(fixture());
    expect(reader()?.deviceId).toBe("paired-device");
    getScope.mockReturnValue(undefined);
    expect(reader()).toBeUndefined();
  });
});
