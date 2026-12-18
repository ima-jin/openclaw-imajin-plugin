import { generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentGithubAuth, type GithubTokenRequest } from "./github-auth.js";
import { AgentInferenceAuth } from "./inference-auth.js";
import { ImajinClient } from "./client.js";
import type { AgentIdentity } from "./agent-identities.js";

const kernelKey = generateKeyPairSync("ed25519");
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const identities = new Map<string, AgentIdentity>();
const publicKeys = new Map<string, ReturnType<typeof generateKeyPairSync>["publicKey"]>();
function agent(id: string, actAs?: string): AgentIdentity {
  const keys = generateKeyPairSync("ed25519");
  const did = `did:imajin:${id}`;
  publicKeys.set(did, keys.publicKey);
  return {
    config: { did, actAs, keypair: { source: "store", provider: "sealed", id } },
    signer: { did, signChallenge: async challenge => sign(null, Buffer.from(challenge), keys.privateKey).toString("hex") },
    client: new ImajinClient({ nodeUrl: "https://kernel.test" }),
  };
}
const request: GithubTokenRequest = {
  scope: "github:read", grantId: "grant", ownerDid: "did:imajin:owner",
  audienceDid: "did:imajin:github-connection:primary",
};
let now: number;
let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;
let auth: AgentGithubAuth;
function minted(body: any, claimsPatch = {}, responsePatch = {}, headerPatch = {}) {
  const unsigned = `${encode({ typ: "app+jwt", alg: "EdDSA", ...headerPatch })}.${encode({
    sub: body.appDid, azp: body.appDid, aud: "imajin:apps", scope: body.scope,
    exp: now / 1000 + 600, attestationId: "consent", jti: randomUUID(),
    ...(body.github ? { github_grant: body.github } : {}), ...claimsPatch,
  })}`;
  const token = `${unsigned}.${sign(null, Buffer.from(unsigned), kernelKey.privateKey).toString("base64url")}`;
  return { token, expiresIn: 600, scopes: [body.scope], ...responsePatch };
}
function bodyAt(index = 0) {
  return JSON.parse(String(fetcher.mock.calls[index][1]?.body));
}
beforeEach(() => {
  now = 1_800_000_000_000;
  identities.clear(); publicKeys.clear();
  identities.set("personal", agent("personal"));
  identities.set("artifact", agent("artifact", "did:imajin:org"));
  fetcher = vi.fn(async (_url, init) => Response.json(minted(JSON.parse(String(init?.body)))));
  auth = new AgentGithubAuth("https://kernel.test/", id => identities.get(id), fetcher, () => now);
});

describe("separate per-agent GitHub cache", () => {
  it("normalizes repeated trailing URL slashes without changing the mint path", async () => {
    auth = new AgentGithubAuth(`https://kernel.test${"/".repeat(20_000)}`,
      id => identities.get(id), fetcher, () => now);
    await auth.credential("personal", request);
    expect(fetcher.mock.calls[0][0]).toBe("https://kernel.test/auth/api/apps/token");
  });
  it.each(["personal", "artifact"])("signs a self-context, grant-bound mint in %s context without acting headers", async id => {
    const credential = await auth.credential(id, request);
    expect(credential.expiresAt).toBe(now + 600_000);
    expect(Object.isFrozen(credential)).toBe(true);
    const body = bodyAt();
    const challenge = JSON.stringify(["github-agent-token:v1", body.appDid, body.principalDid,
      body.nonce, body.timestamp, body.scope, null, body.github.grantId, body.github.ownerDid, body.github.audienceDid]);
    expect(verify(null, Buffer.from(challenge), publicKeys.get(body.appDid)!, Buffer.from(body.signature, "hex"))).toBe(true);
    expect(body).toMatchObject({ appDid: identities.get(id)!.config.did, principalDid: identities.get(id)!.config.did,
      scope: request.scope, github: { grantId: request.grantId, ownerDid: request.ownerDid, audienceDid: request.audienceDid } });
    expect(body).not.toHaveProperty("actAs");
    expect(body).not.toHaveProperty("aud");
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).has("x-acting-as")).toBe(false);
    expect(fetcher.mock.calls[0][1]?.redirect).toBe("error");
  });
  it.each([{ typ: "app-service+jwt" }, { alg: "none" }])("rejects invalid JWT headers %#", async patch => {
    fetcher.mockImplementationOnce(async (_url, init) => Response.json(minted(JSON.parse(String(init?.body)), {}, {}, patch)));
    await expect(auth.credential("personal", request)).rejects.toThrow("unavailable or invalid response");
  });
  it("sanitizes signer exceptions", async () => {
    identities.get("personal")!.signer.signChallenge = async () => { throw new Error("sensitive provider detail"); };
    const failure = await auth.credential("personal", request).catch(error => error);
    expect(String(failure)).toBe("GithubAuthError: Imajin GitHub: app-token mint unavailable or invalid response");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects responses already expired by network completion", async () => {
    fetcher.mockImplementationOnce(async (_url, init) => {
      const response = minted(JSON.parse(String(init?.body)), {}, { expiresIn: 30 });
      now += 31_000;
      return Response.json(response);
    });
    await expect(auth.credential("personal", request)).rejects.toThrow("unavailable or invalid response");
  });
  it("coalesces concurrent mints and refreshes at the pre-expiry boundary", async () => {
    const [first, same] = await Promise.all([auth.credential("personal", request), auth.credential("personal", request)]);
    expect(first).toBe(same);
    expect(fetcher).toHaveBeenCalledTimes(1);
    now += 539_000;
    expect(await auth.credential("personal", request)).toBe(first);
    now += 1_000;
    expect(await auth.credential("personal", request)).not.toBe(first);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("isolates agent, scope, grant, owner, audience and inference tokens", async () => {
    const credentials = await Promise.all([
      auth.credential("personal", request), auth.credential("artifact", request),
      auth.credential("personal", { ...request, scope: "github:write" }),
      auth.credential("personal", { ...request, grantId: "other-grant" }),
      auth.credential("personal", { ...request, ownerDid: "did:imajin:other" }),
      auth.credential("personal", { ...request, audienceDid: "did:imajin:github-pat:writer" }),
    ]);
    const inference = new AgentInferenceAuth("https://kernel.test", id => identities.get(id), fetcher, () => now);
    const infer = await inference.credential("personal");
    expect(new Set([...credentials.map(c => c.token), infer.token]).size).toBe(7);
    expect(fetcher).toHaveBeenCalledTimes(7);
    expect(bodyAt(6)).toHaveProperty("scope", "infer:completions");
    expect(bodyAt(6)).not.toHaveProperty("github");
    expect(await auth.credential("personal", request)).toBe(credentials[0]);
  });
  it("does not evict a newer token after a late rejection", async () => {
    const old = await auth.credential("personal", request);
    const fresh = await auth.credential("personal", request, old.token);
    expect(fresh).not.toBe(old);
    expect(await auth.credential("personal", request, old.token)).toBe(fresh);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("rotates identities and evicts only the selected agent", async () => {
    const old = await auth.credential("personal", request);
    const org = await auth.credential("artifact", request);
    identities.set("personal", agent("personal", "did:imajin:new-context"));
    expect(await auth.credential("personal", request)).not.toBe(old);
    auth.forget("personal");
    expect(await auth.credential("artifact", request)).toBe(org);
    auth.clear();
    expect(await auth.credential("artifact", request)).not.toBe(org);
  });
  it.each(["rotation", "forget", "clear", "removal"])("rejects a mint completing after %s", async action => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    fetcher.mockImplementationOnce(async (_url, init) => {
      const response = minted(JSON.parse(String(init?.body)));
      await gate;
      return Response.json(response);
    });
    const pending = auth.credential("personal", request);
    if (action === "rotation") identities.set("personal", agent("personal"));
    if (action === "forget") auth.forget("personal");
    if (action === "clear") auth.clear();
    if (action === "removal") identities.delete("personal");
    release();
    await expect(pending).rejects.toThrow(/identity/);
  });
  it("does not return stale credentials when refresh is refused, and can retry", async () => {
    const old = await auth.credential("personal", request);
    now += 541_000;
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ error: old.token }), { status: 403 }));
    await expect(auth.credential("personal", request)).rejects.toMatchObject({
      message: "Imajin GitHub: app-token mint refused", status: 403,
    });
    expect(await auth.credential("personal", request)).not.toBe(old);
  });
  it("snapshots mutable selection before signing or transport yields", async () => {
    const selected = { ...request };
    const pending = auth.credential("personal", selected);
    selected.grantId = "changed";
    await pending;
    expect(bodyAt().github.grantId).toBe(request.grantId);
  });
});

describe("GitHub cache fail-closed contract", () => {
  it.each(["", " missing", "__proto__", "personal\n"])("rejects invalid or missing calling agent %#", async id => {
    await expect(auth.credential(id, request)).rejects.toThrow("Imajin GitHub: calling agent identity");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([{ scope: "infer:completions" }, { grantId: "" }, { ownerDid: 5 }, { audienceDid: "x".repeat(257) }])(
    "refuses malformed request %#", async patch => {
      await expect(auth.credential("personal", { ...request, ...patch } as never)).rejects.toThrow("invalid grant selection");
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  it.each([
    { sub: "foreign" }, { azp: "foreign" }, { aud: "foreign" }, { scope: "infer:completions" },
    { exp: 0 }, { exp: null }, { attestationId: "" }, { github_grant: null },
    { github_grant: { ...request, grantId: "foreign" } },
    { github_grant: { grantId: request.grantId, ownerDid: "foreign", audienceDid: request.audienceDid } },
    { github_grant: { grantId: request.grantId, ownerDid: request.ownerDid, audienceDid: "foreign" } },
  ])("rejects mismatched/expired response claims %#", async patch => {
    fetcher.mockImplementationOnce(async (_url, init) => Response.json(minted(JSON.parse(String(init?.body)), patch)));
    await expect(auth.credential("personal", request)).rejects.toThrow("unavailable or invalid response");
  });
  it.each([
    { expiresIn: 0 }, { expiresIn: 601 }, { expiresIn: "600" }, { scopes: ["github:read", "github:write"] },
    { scopes: ["infer:completions"] }, { token: "malformed" },
  ])("rejects malformed response metadata %#", async patch => {
    fetcher.mockImplementationOnce(async (_url, init) => Response.json(minted(JSON.parse(String(init?.body)), {}, patch)));
    await expect(auth.credential("personal", request)).rejects.toThrow("unavailable or invalid response");
  });
  it("sanitizes signer and transport exceptions without a cause or stale fallback", async () => {
    const old = await auth.credential("personal", request);
    fetcher.mockRejectedValueOnce(new Error(old.token));
    const failure = await auth.credential("personal", request, old.token).catch(error => error);
    expect(failure.message).toBe("Imajin GitHub: app-token mint unavailable or invalid response");
    expect(failure).not.toHaveProperty("cause");
    expect(String(failure)).not.toContain(old.token);
  });
  it("counts response TTL from request start, not slow response completion", async () => {
    fetcher.mockImplementationOnce(async (_url, init) => {
      const response = minted(JSON.parse(String(init?.body)), {}, { expiresIn: 120 });
      now += 100_000;
      return Response.json(response);
    });
    const startedAt = now;
    expect((await auth.credential("personal", request)).expiresAt).toBe(startedAt + 120_000);
  });
});
