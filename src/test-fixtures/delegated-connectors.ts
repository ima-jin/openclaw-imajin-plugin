/** Public GET /infer/v1/self grant metadata; no service invocation or credentials. */
export function delegatedConnectorFixture(overrides: Record<string, unknown> = {}) {
  return {
    grantId: "grant-ryan-github", grantorDid: "did:imajin:ryan", ownerDid: "did:imajin:ryan",
    provider: "github", family: "http", authority: "delegated", slot: "artifact",
    grantedScopes: ["github:read", "github:write"], authorizedScopes: ["github:read"],
    configured: true, grantStatus: "granted", usable: true, configurationStatus: "configured",
    credentialStatus: "not-probed", label: "Artifact GitHub", accountEmail: "ryan@example.invalid",
    ...overrides,
  };
}

export const delegatedUnavailableFixture = {
  status: "unavailable",
  reason: { code: "delegated_connectors_unavailable", message: "Delegated connector discovery is temporarily unavailable." },
};
