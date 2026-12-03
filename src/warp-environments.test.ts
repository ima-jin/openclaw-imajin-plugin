import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImajinClient, type ImajinClientConfig, type WarpEnvironment } from "./client.js";
import { createWarpTool } from "./tools.js";

const BASE_URL = "https://test.imajin.ai";
const ENVIRONMENT: WarpEnvironment = {
  uid: "env-artifact",
  id: "env-artifact",
  name: "Artifact",
  image: "ghcr.io/ima-jin/agent:latest",
  repos: [{ owner: "ima-jin", repo: "openclaw-imajin-plugin" }],
  setupCommands: ["pnpm install"],
  config: {
    name: "Artifact",
    docker_image: "ghcr.io/ima-jin/agent:latest",
    github_repos: [{ owner: "ima-jin", repo: "openclaw-imajin-plugin" }],
    setup_commands: ["pnpm install"],
    // The kernel owns redaction; only names ever cross this plugin boundary.
    environment_variables: ["BUILD_TOKEN"],
    secrets: ["REGISTRY_TOKEN"],
    nested: { env_vars: ["CACHE_TOKEN"], working_directory: "/workspace" },
    provider_extension: { enabled: true },
  },
};
const ACTIONS = ["list_environments", "get_environment"] as const;

function tool(config: Partial<ImajinClientConfig> = {}) {
  return createWarpTool(new ImajinClient({
    nodeUrl: BASE_URL,
    did: "did:imajin:personal",
    ...config,
  }));
}

function respond(body: unknown, status = 200, raw = false) {
  const fetch = vi.fn().mockImplementation(async () =>
    new Response(raw ? String(body) : JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe("imajin_warp environment discovery", () => {
  it("advertises both read actions and their id parameter", () => {
    const warp = tool();
    expect(warp.parameters.properties.action.enum).toEqual(expect.arrayContaining([...ACTIONS]));
    expect(warp.parameters.properties.id.type).toBe("string");
    expect(warp.description).toContain("list_environments");
    expect(warp.description).toContain("get_environment");
  });

  it("lists every record with all acceptance fields, without the run display cap", async () => {
    const environments = Array.from({ length: 25 }, (_, index) => ({
      ...ENVIRONMENT, id: `env-${index}`,
    }));
    const page = { environments, providerMetadata: { version: 1 } };
    respond(page);
    const result = await tool().execute("list", { action: "list_environments" });
    expect(result.details).toEqual(page);
    expect(JSON.parse(result.content[0].text)).toEqual(page);
    expect(environments[24]).toMatchObject({
      id: "env-24", name: "Artifact", image: ENVIRONMENT.image,
      repos: ENVIRONMENT.repos, setupCommands: ENVIRONMENT.setupCommands,
    });
  });

  it("retains a genuinely empty successful response", async () => {
    respond({ environments: [] });
    expect((await tool().execute("list", { action: "list_environments" })).details)
      .toEqual({ environments: [] });
  });

  it.each(ACTIONS)("preserves the full kernel-redacted config for %s in text and code mode", async (action) => {
    const payload = action === "list_environments" ? { environments: [ENVIRONMENT] } : ENVIRONMENT;
    respond(payload);
    const result = await tool().execute("read", { action, id: ENVIRONMENT.id });
    expect(result.details).toEqual(payload);
    expect(JSON.parse(result.content[0].text)).toEqual(payload);
    const record = action === "list_environments"
      ? (result.details as { environments: WarpEnvironment[] }).environments[0]
      : result.details as WarpEnvironment;
    expect(record.config.environment_variables).toEqual(["BUILD_TOKEN"]);
    expect(record.config.secrets).toEqual(["REGISTRY_TOKEN"]);
    expect(record.config.nested).toEqual({ env_vars: ["CACHE_TOKEN"], working_directory: "/workspace" });
  });

  it.each(ACTIONS)("%s uses only a kernel GET without a credential or request body", async (action) => {
    const fetch = respond(action === "list_environments" ? { environments: [] } : ENVIRONMENT);
    await tool().execute("read", { action, id: "  env/a?b#c  " });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      `${BASE_URL}/warp/api/environments${action === "get_environment" ? "/env%2Fa%3Fb%23c" : ""}`,
      { headers: { Accept: "application/json", "X-Agent-DID": "did:imajin:personal" } },
    );
  });

  const identities = [
    { label: "personal", config: {}, onBehalfOf: undefined, header: undefined, target: undefined },
    { label: "org", config: { actAs: "did:imajin:org", actAsHeader: "X-Acting-As" as const },
      onBehalfOf: undefined, header: "X-Acting-As", target: "did:imajin:org" },
    { label: "delegated default", config: { actAs: "did:imajin:principal" },
      onBehalfOf: undefined, header: "X-Acting-For", target: "did:imajin:principal" },
    { label: "explicit override", config: { actAs: "did:imajin:default" },
      onBehalfOf: "did:imajin:override", header: "X-Acting-For", target: "did:imajin:override" },
    { label: "self", config: { actAs: "did:imajin:org", actAsHeader: "X-Acting-As" as const },
      onBehalfOf: "self", header: undefined, target: undefined },
  ];
  describe.each(ACTIONS)("%s acting identity", (action) => {
    it.each(identities)("uses $label without deriving ownership from the session DID", async ({
      config, onBehalfOf, header, target,
    }) => {
      const fetch = respond(action === "list_environments" ? { environments: [] } : ENVIRONMENT);
      await tool(config).execute("read", { action, id: ENVIRONMENT.id, onBehalfOf });
      const headers = new Headers(fetch.mock.calls[0][1].headers);
      expect(headers.get("X-Agent-DID")).toBe("did:imajin:personal");
      expect(headers.get("X-Acting-As")).toBe(header === "X-Acting-As" ? target : null);
      expect(headers.get("X-Acting-For")).toBe(header === "X-Acting-For" ? target : null);
    });

    it("rejects an invalid acting DID before transport", async () => {
      const fetch = respond({});
      const result = await tool().execute("read", { action, id: ENVIRONMENT.id, onBehalfOf: "not-a-did" });
      expect(result.details).toEqual({ error: true, message: "Invalid DID format for onBehalfOf: not-a-did" });
      expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
      [401, '{"error":"unauthorized"}'],
      [403, '{"error":"warp_dispatch_not_granted"}'],
      [403, '{"error":"acting_identity_denied"}'],
      [409, '{"error":"warp_key_not_sealed"}'],
      [409, '{"error":"delegation_revoked"}'],
      [404, '{"error":"environment_not_found"}'],
      [429, '{"error":"rate_limited","retry_after":30}'],
      [501, '  {"error":"unsupported","detail":"environment reads unavailable"}\n'],
      [503, "Warp environments temporarily unavailable\n"],
    ])("preserves status %s and the exact error body, with no fallback", async (status, body) => {
      const fetch = respond(body, status as number, true);
      const result = await tool().execute("read", { action, id: ENVIRONMENT.id });
      const message = `Imajin API ${status}: ${body}`;
      expect(result.details).toEqual({ error: true, message });
      expect(result.content[0].text).toBe(`Error: ${message}`);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("does not disguise transport failure as an empty list", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("connection unavailable")));
      const result = await tool().execute("read", { action, id: ENVIRONMENT.id });
      expect(result.details).toEqual({ error: true, message: "connection unavailable" });
    });
  });

  it.each([undefined, "", " \t\n", ".", "..", " .. "])("rejects missing/blank/dot id %j before transport", async (id) => {
    const fetch = respond({});
    const result = await tool().execute("read", { action: "get_environment", id });
    expect(result.details).toEqual({
      error: true, message: "get_environment requires a non-blank, non-dot-segment 'id'",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(ACTIONS)("does not turn malformed successful JSON into an empty %s result", async (action) => {
    respond("not json", 200, true);
    expect((await tool().execute("read", { action, id: ENVIRONMENT.id })).details)
      .toMatchObject({ error: true });
  });

  it("documents both actions and required fields in the README tool table", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    const row = readme.split("\n").find((line) => line.startsWith("| `imajin_warp`"))!;
    for (const term of [...ACTIONS, "id", "name", "image", "repos", "setupCommands", "secret", "errors"]) {
      expect(row).toContain(term);
    }
  });
});
