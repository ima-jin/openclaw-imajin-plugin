import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImajinClient } from "./client.js";
import { createWhoamiTool } from "./tools.js";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import { AGENT_TOOL_NAMES, validAgentConfig } from "./agent-identities.js";

const AGENT = "did:imajin:agent";
const OWNER = "did:imajin:owner";
const ORG = "did:imajin:org";
const PATH = "/auth/api/agents/me/grants";
const PRIVATE_MARKER = "private-fixture-must-not-be-forwarded";
const NOW = "2026-12-02T00:00:00.000Z";
const EXPIRES = "2026-12-03T00:00:00.000Z";

function grant(overrides: Record<string, unknown> = {}) {
  return {
    grantId: "grant-1", agentDid: AGENT, delegatorDid: OWNER,
    onBehalfOf: [ORG], capabilities: ["corpus:read", "media:read"],
    audience: { type: "dids", values: [ORG] },
    issuedAt: NOW, expiresAt: EXPIRES, status: "active", revokedAt: null, renewable: true,
    ...overrides,
  };
}

describe("imajin_whoami", () => {
  let envelope: unknown;
  let fetcher: ReturnType<typeof vi.fn>;
  let client: ImajinClient;

  function makeClient(actAs?: string, actAsHeader?: "X-Acting-As") {
    return new ImajinClient({
      nodeUrl: "https://kernel.invalid", did: AGENT, actAs, actAsHeader,
      signer: { did: AGENT, signChallenge: async () => "fixture-signature" },
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    envelope = { agentDid: AGENT, grants: [grant()] };
    fetcher = vi.fn(async (url: string) => {
      if (url.endsWith("/login/challenge")) {
        return Response.json({ challengeId: "fixture", challenge: "fixture", expiresAt: EXPIRES });
      }
      if (url.endsWith("/login/verify")) {
        return Response.json({}, { headers: { "set-cookie": "imajin_session=fixture-session; HttpOnly" } });
      }
      expect(new URL(url).pathname).toBe(PATH);
      expect(new URL(url).search).toBe("");
      return Response.json(envelope);
    });
    vi.stubGlobal("fetch", fetcher);
    client = makeClient();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function call(params: unknown = {}, selected = client) {
    const result = await createWhoamiTool(selected).execute("call", params);
    expect(result.details).toEqual(JSON.parse(result.content[0].text));
    return result.details as any;
  }

  // Error text is deliberately human-readable, while details carries typed error metadata.
  async function failure(params: unknown = {}, selected = client) {
    const result = await createWhoamiTool(selected).execute("call", params);
    expect(result).toMatchObject({ isError: true, details: { error: true, message: expect.any(String) } });
    expect(result.content[0].text).toBe(`Error: ${(result.details as any).message}`);
    expect(JSON.stringify(result)).not.toContain(PRIVATE_MARKER);
    return (result.details as { message: string }).message;
  }

  it.each([undefined, OWNER, ORG])("lists fresh grants in personal/acting context %s, using only the agent credential", async (actAs) => {
    client = makeClient(actAs, "X-Acting-As");
    const data = await call();
    expect(data).toEqual({ agentDid: AGENT, groups: [
      { delegatorDid: OWNER, onBehalfOf: [ORG], grants: [grant()] },
    ] });
    const request = fetcher.mock.calls.find(([url]) => url.endsWith(PATH))!;
    const init = (request as unknown as [string, RequestInit])[1];
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({ Accept: "application/json", Cookie: "imajin_session=fixture-session", "X-Agent-DID": AGENT });
    expect(init).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });
    expect(init.body).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(data.groups[0].grants[0]).toMatchObject({
      capabilities: expect.arrayContaining(["corpus:read"]), expiresAt: EXPIRES, audience: { type: "dids", values: [ORG] },
    });
  });

  it("also suppresses the legacy acting-for header", async () => {
    await call({}, makeClient(ORG));
    const request = fetcher.mock.calls.find(([url]) => url.endsWith(PATH))!;
    expect((request as unknown as [string, RequestInit])[1].headers).not.toHaveProperty("X-Acting-For");
  });

  it("groups by both issuer and full target chain without conflating grants", async () => {
    const grants = [
      grant(), grant({ grantId: "grant-2" }),
      grant({ grantId: "grant-3", delegatorDid: ORG, onBehalfOf: [OWNER], audience: { type: "all" } }),
      grant({ grantId: "grant-4", onBehalfOf: [OWNER] }),
      grant({ grantId: "grant-5", onBehalfOf: [ORG, OWNER] }),
    ];
    envelope = { agentDid: AGENT, grants };
    const data = await call();
    expect(data.groups.map((group: any) => group.grants.length)).toEqual([2, 1, 1, 1]);
    expect(data.groups[1]).toEqual({ delegatorDid: ORG, onBehalfOf: [OWNER], grants: [grants[2]] });
  });

  it("filters capability prefixes, not substrings, and omits empty grants/groups", async () => {
    envelope = { agentDid: AGENT, grants: [
      grant({ capabilities: ["corpus:read", "corpus:write", "media:read", "other:corpus:read"] }),
      grant({ grantId: "media", delegatorDid: ORG, capabilities: ["media:read"] }),
    ] };
    const data = await call({ scope: "corpus:" });
    expect(data.groups).toHaveLength(1);
    expect(data.groups[0].grants[0].capabilities).toEqual(["corpus:read", "corpus:write"]);
    expect((await call({ scope: "missing:" })).groups).toEqual([]);
    expect((await call({ scope: "" })).groups).toHaveLength(2);
  });

  it("reads each call afresh: sees issuance, then immediately observes revocation", async () => {
    envelope = { agentDid: AGENT, grants: [] };
    expect((await call()).groups).toEqual([]);
    envelope = { agentDid: AGENT, grants: [grant()] };
    expect((await call()).groups[0].grants[0].grantId).toBe("grant-1");
    envelope = { agentDid: AGENT, grants: [] };
    expect((await call()).groups).toEqual([]);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith(PATH))).toHaveLength(3);
  });

  it("observes individual capability revocation on the next call", async () => {
    expect((await call({ scope: "corpus:" })).groups).toHaveLength(1);
    envelope = { agentDid: AGENT, grants: [grant({ capabilities: ["media:read"] })] };
    expect((await call({ scope: "corpus:" })).groups).toEqual([]);
  });

  it.each([
    { status: "expired" }, { status: "revoked" }, { expiresAt: NOW },
    { revokedAt: NOW },
  ])("never presents non-live grants: %j", async (overrides) => {
    envelope = { agentDid: AGENT, grants: [grant(overrides)] };
    expect((await call()).groups).toEqual([]);
  });

  it("retains live grants with no remaining capabilities unless a prefix was requested", async () => {
    envelope = { agentDid: AGENT, grants: [grant({ capabilities: [] })] };
    expect((await call()).groups[0].grants[0].capabilities).toEqual([]);
    expect((await call({ scope: "corpus:" })).groups).toEqual([]);
  });

  it("only projects public metadata at every object level", async () => {
    envelope = {
      agentDid: AGENT, value: PRIVATE_MARKER, privateKey: PRIVATE_MARKER,
      grants: [grant({ value: PRIVATE_MARKER, token: PRIVATE_MARKER, vault: { secret: PRIVATE_MARKER },
        audience: { type: "dids", values: [ORG], credential: PRIVATE_MARKER } })],
    };
    const data = await call();
    expect(data.groups[0].grants[0]).toEqual(grant());
    expect(JSON.stringify(data)).not.toContain(PRIVATE_MARKER);
    envelope = { agentDid: AGENT, grants: [grant({ audience: { type: "all", value: PRIVATE_MARKER } })] };
    expect((await call()).groups[0].grants[0].audience).toEqual({ type: "all" });
  });

  it.each([301, 400, 401, 403, 404, 429, 500, 503])("returns an explicit HTTP %s error without the upstream body", async (status) => {
    vi.spyOn(client, "requestRaw").mockResolvedValue({ status, contentType: "text/html", text: PRIVATE_MARKER });
    expect(await failure()).toContain(`HTTP ${status}`);
  });

  it.each(["network", "timeout", "redirect"])("sanitizes %s failures after authentication", async () => {
    await client.authenticate();
    fetcher.mockRejectedValue(new Error(PRIVATE_MARKER));
    expect(await failure()).toContain("unavailable");
  });

  it.each(["challenge", "verify"])("sanitizes authentication %s refusals", async (step) => {
    if (step === "verify") {
      fetcher.mockResolvedValueOnce(Response.json({ challengeId: "fixture", challenge: "fixture", expiresAt: EXPIRES }));
    }
    fetcher.mockResolvedValueOnce(new Response(PRIVATE_MARKER, { status: 403 }));
    expect(await failure()).toContain("authentication");
    expect(fetcher.mock.calls.some(([url]) => url.endsWith(PATH))).toBe(false);
  });

  it("sanitizes an unreadable response body", async () => {
    vi.spyOn(client, "requestRaw").mockRejectedValue(new Error(PRIVATE_MARKER));
    expect(await failure()).toContain("unavailable");
  });

  it.each([null, [], "bad", { scope: 5 }, { scope: null }, { onBehalfOf: ORG }, { agentDid: OWNER }, { include: "expired" }])
  ("refuses invalid input or identity/history selectors before any request: %j", async (params) => {
    expect(await failure(params)).toContain("optional string scope");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    null, [], {}, { agentDid: OWNER, grants: [] }, { agentDid: "invalid", grants: [] },
    { agentDid: AGENT, grants: {} }, { agentDid: AGENT, grants: [null] },
  ])("rejects malformed or wrong-subject envelopes: %j", async (value) => {
    envelope = value;
    expect(await failure()).toContain("response is invalid");
  });

  it.each([
    { grantId: "" }, { grantId: {} }, { agentDid: OWNER }, { delegatorDid: "invalid" },
    { onBehalfOf: {} }, { onBehalfOf: ["invalid"] }, { capabilities: {} },
    { capabilities: [PRIVATE_MARKER, {}] }, { audience: null }, { audience: [] },
    { audience: { type: "unknown" } }, { audience: { type: "dids", values: [5] } },
    { issuedAt: "not-a-date" }, { expiresAt: null }, { expiresAt: "invalid" },
    { revokedAt: "invalid" }, { status: "unknown" }, { renewable: "true" },
  ])("rejects malformed or other-agent grant metadata: %j", async (overrides) => {
    envelope = { agentDid: AGENT, grants: [grant(overrides)] };
    expect(await failure()).toContain("response is invalid");
  });

  it("rejects non-JSON successful responses rather than returning an empty list", async () => {
    vi.spyOn(client, "requestRaw").mockResolvedValue({ status: 200, contentType: "text/html", text: PRIVATE_MARKER });
    expect(await failure()).toContain("response is invalid");
  });

  it("declares the tool in the manifest and per-agent admission lists", () => {
    expect(AGENT_TOOL_NAMES).toContain("imajin_whoami");
    expect(manifest.contracts.tools).toContain("imajin_whoami");
    expect(manifest.configSchema.properties.agents.additionalProperties.properties.tools.items.enum).toContain("imajin_whoami");
    expect(validAgentConfig("main", { did: AGENT, keypair: { source: "store", provider: "sealed", id: "agent" },
      tools: ["imajin_whoami"] })).toBe(true);
  });
});
