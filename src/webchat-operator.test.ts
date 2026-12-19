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

function tuiFixture(authMethod = "token", device = false) {
  const scope = fixture();
  return {
    ...scope,
    client: {
      ...scope.client,
      connect: {
        role: "operator", client: { id: "openclaw-tui", mode: "ui" },
        ...device ? { device: { id: "paired-device" } } : {},
      },
      authPolicy: { authMethod },
      // Unlike Control UI, the host does not stamp authenticatedControlUi.
      internal: {
        authenticatedOperator: true,
        ...device ? { operatorDeviceTokenIdentity: { deviceId: "paired-device" } } : {},
      },
    },
  };
}

function identityFixture(authMethod: string, deviceId?: string) {
  const scope = fixture();
  return {
    ...scope,
    client: {
      ...scope.client,
      connect: { role: "operator", device: deviceId === undefined ? undefined : { id: deviceId } },
      authPolicy: { authMethod, verifiedIdentity: "operator@example.invalid" },
      internal: { authenticatedControlUi: true, authenticatedOperator: true },
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("server-authenticated TUI operator evidence (#237)", () => {
  it.each(["token", "device-token", "password"])("admits %s without the Control UI marker", (method) => {
    const scope = tuiFixture(method, method !== "token");
    const operator = readGatewayOperator(() => scope)!;
    expect(operator).toBeDefined();
    expect(operator.deviceId).toBe(method === "token" ? undefined : "paired-device");
    operator.assertCurrent();
    scope.hasCurrentClientAuthority.mockReturnValue(false);
    expect(() => operator.assertCurrent()).toThrow("authority unavailable");
  });

  it.each(["backend", "cli", "node", "", undefined])("refuses TUI with non-UI mode %s", (mode) => {
    const scope = tuiFixture();
    const client = { ...scope.client, connect: { ...scope.client.connect, client: { id: "openclaw-tui", mode } } };
    expect(readGatewayOperator(() => ({ ...scope, client }))).toBeUndefined();
  });

  it.each(["gateway-client", "cli", "webchat", "", undefined])("refuses non-Control UI client id %s", (id) => {
    const scope = tuiFixture();
    const client = { ...scope.client, connect: { ...scope.client.connect, client: { id, mode: "ui" } } };
    expect(readGatewayOperator(() => ({ ...scope, client }))).toBeUndefined();
  });

  it.each([
    { authenticatedOperator: false }, { syntheticClient: true },
    { agentRuntimeIdentity: {} }, { agentToolCaller: {} },
  ])("refuses unauthenticated or synthetic TUI %#", (change) => {
    const scope = tuiFixture();
    Object.assign(scope.client.internal, change);
    expect(readGatewayOperator(() => scope)).toBeUndefined();
  });

  it.each(["none", "unknown", "tailscale", "trusted-proxy", "device-token", "password"])(
    "does not expand non-Control UI authentication to %s without paired evidence", (method) => {
      expect(readGatewayOperator(() => tuiFixture(method))).toBeUndefined();
    },
  );

  it.each(["client-id", "mode", "role", "method", "marker", "client", "signal", "connection", "invalidated"])(
    "rechecks TUI request authority after %s changes", (change) => {
      const scope = tuiFixture();
      const operator = readGatewayOperator(() => scope)!;
      expect(operator).toBeDefined();
      if (change === "client-id") scope.client.connect.client.id = "gateway-client";
      if (change === "mode") scope.client.connect.client.mode = "backend";
      if (change === "role") scope.client.connect.role = "node";
      if (change === "method") scope.client.authPolicy.authMethod = "none";
      if (change === "marker") scope.client.internal.authenticatedOperator = false;
      if (change === "client") scope.client = { ...scope.client };
      const stopped = AbortSignal.abort();
      if (change === "signal") scope.signal = stopped;
      if (change === "connection") scope.client.connectionSignal = stopped;
      if (change === "invalidated") scope.client.invalidated = true;
      expect(() => operator.assertCurrent()).toThrow("authority unavailable");
    },
  );
});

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

  describe.each(["tailscale", "trusted-proxy"])("%s operator identity", (authMethod) => {
    it.each([undefined, "handshake-device"])("admits the gateway identity with device %s and no device token", (deviceId) => {
      const scope = identityFixture(authMethod, deviceId);
      const operator = readGatewayOperator(() => scope)!;
      expect(operator).toEqual({ ...deviceId ? { deviceId } : {}, assertCurrent: expect.any(Function) });
      // The verified user pins authority privately, not a profile DID or receipt label.
      expect(JSON.stringify(operator)).not.toContain(scope.client.authPolicy.verifiedIdentity);
      scope.hasCurrentClientAuthority.mockReturnValue(false);
      expect(() => operator.assertCurrent()).toThrow("authority unavailable");
    });

    it("uses the handshake device even when the policy omits the verified user", () => {
      const scope = identityFixture(authMethod, "handshake-device");
      const client = { ...scope.client, authPolicy: { authMethod } };
      expect(readGatewayOperator(() => ({ ...scope, client }))?.deviceId).toBe("handshake-device");
    });

    it("refuses missing identity even with caller auth claims", () => {
      const scope = identityFixture(authMethod);
      const client = { ...scope.client, authPolicy: { authMethod },
        connect: { role: "operator", auth: { token: "untrusted-claim", user: "claimed-user" } } };
      expect(readGatewayOperator(() => ({ ...scope, client }))).toBeUndefined();
    });

    it.each(["", " ", "a\nb", "a\u007fb", "a".repeat(513)])("refuses malformed device and verified identity %#", (invalid) => {
      const scope = identityFixture(authMethod, invalid);
      expect(readGatewayOperator(() => scope)).toBeUndefined();
      scope.client.connect.device = undefined;
      scope.client.authPolicy.verifiedIdentity = invalid;
      expect(readGatewayOperator(() => scope)).toBeUndefined();
    });

    it.each(["device", "identity", "method", "client", "markers", "synthetic", "token-device"])(
      "refuses changed request binding %s", (change) => {
        const scope = identityFixture(authMethod, "handshake-device");
        const operator = readGatewayOperator(() => scope)!;
        if (change === "device") scope.client.connect.device!.id = "other-device";
        if (change === "identity") scope.client.authPolicy.verifiedIdentity = "other@example.invalid";
        if (change === "method") scope.client.authPolicy.authMethod = "token";
        if (change === "client") scope.client = { ...scope.client };
        if (change === "markers") scope.client.internal.authenticatedOperator = false;
        if (change === "synthetic") Object.assign(scope.client.internal, { syntheticClient: true });
        if (change === "token-device") Object.assign(scope.client.internal, { operatorDeviceTokenIdentity: { deviceId: "other-device" } });
        expect(() => operator.assertCurrent()).toThrow("authority unavailable");
      },
    );
  });

  it("accepts token-authenticated Control UI without a paired device", () => {
    const scope = fixture();
    const client = {
      ...scope.client, connect: { role: "operator" }, authPolicy: { authMethod: "token" },
      internal: { authenticatedControlUi: true, authenticatedOperator: true },
    };
    expect(readGatewayOperator(() => ({ ...scope, client }))).toEqual({ assertCurrent: expect.any(Function) });
  });

  it.each(["device-token", "password"])("accepts %s only with verified paired-device evidence", (authMethod) => {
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

  describe.each(["device-token", "password", "token", "tailscale", "trusted-proxy"])("%s boundaries", (authMethod) => {
    const authenticatedScope = () => {
      const scope = identityFixture(authMethod, "paired-device");
      if (authMethod === "device-token" || authMethod === "password") {
        Object.assign(scope.client.internal, { operatorDeviceTokenIdentity: { deviceId: "paired-device" } });
      }
      return scope;
    };
    it.each([
      { authenticatedControlUi: false }, { authenticatedOperator: false },
      { syntheticClient: true }, { agentRuntimeIdentity: {} }, { agentToolCaller: {} },
    ])("rejects non-Control UI, unauthenticated or synthetic clients %#", (change) => {
      const scope = authenticatedScope();
      Object.assign(scope.client.internal, change);
      expect(readGatewayOperator(() => scope)).toBeUndefined();
    });

    it.each(["node", "", undefined])("refuses a non-operator role %s", (role) => {
      const scope = authenticatedScope();
      const client = { ...scope.client, connect: { ...scope.client.connect, role } };
      expect(readGatewayOperator(() => ({ ...scope, client }))).toBeUndefined();
    });

    it.each(["signal", "connection", "invalidated", "missing", "false", "throws"])("fails closed for authority %s", (failure) => {
      const scope = authenticatedScope();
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
  });

  it.each(["device-token", "password", "token", "tailscale", "trusted-proxy"])("rejects invalid/mismatched token devices with %s", (authMethod) => {
    for (const deviceId of ["", " ", "a\nb", "a".repeat(513), "different-device"]) {
      const scope = fixture();
      scope.client.authPolicy.authMethod = authMethod;
      scope.client.internal.operatorDeviceTokenIdentity.deviceId = deviceId;
      expect(readGatewayOperator(() => scope)).toBeUndefined();
    }
  });

  it("does not accept a wire device ID in place of server-verified paired identity", () => {
    const scope = fixture();
    const client = { ...scope.client, internal: { authenticatedControlUi: true, authenticatedOperator: true } };
    expect(readGatewayOperator(() => ({ ...scope, client }))).toBeUndefined();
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
