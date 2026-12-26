import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentNotifyClient } from "./agent-notify.js";

function credential(did: string, changes: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    token: `${encode({ typ: "app-service+jwt", alg: "EdDSA", ...header })}.${encode({
      azp: did, sub: did, aud: "imajin:apps", scope: "notify:send",
      exp: Date.now() / 1000 + 600, ...changes,
    })}.fixture`,
    expiresIn: 600, scopes: ["notify:send"],
  };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("agent-owned kernel notifications", () => {
  it.each(["before-sign", "after-sign", "during-mint"])("refuses a requester retired %s without a fallback", async (stage) => {
    let current = stage !== "before-sign";
    const signChallenge = vi.fn(async () => {
      if (stage === "after-sign") current = false;
      return "fixture";
    });
    const transport = vi.fn(async () => {
      current = false;
      return Response.json(credential("did:imajin:tenant"));
    });
    vi.stubGlobal("fetch", transport);
    const client = createAgentNotifyClient({
      nodeUrl: "https://kernel.invalid", signer: { did: "did:imajin:tenant", signChallenge },
      operatorDid: "did:imajin:operator",
      assertCurrent: () => { if (!current) throw new Error("protected-identity-detail"); },
    });
    await expect(client.publishMismatch("p", "drift")).rejects.toThrow("Agent notification publish unavailable");
    expect(signChallenge).toHaveBeenCalledTimes(stage === "before-sign" ? 0 : 1);
    expect(transport).toHaveBeenCalledTimes(stage === "during-mint" ? 1 : 0);
  });

  it.each([undefined, "did:imajin:business"])("uses only each caller's signer and acting context %s", async (actAs) => {
    const wire: Array<{ path: string; body: any; headers: Headers }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      wire.push({ path: new URL(url).pathname, body, headers: new Headers(init?.headers) });
      return Response.json(url.endsWith("/token/service") ? credential(body.appDid) : {});
    }));
    for (const id of ["main", "artifact"]) {
      const did = `did:imajin:${id}`;
      const signChallenge = vi.fn(async () => `signature-${id}`);
      const client = createAgentNotifyClient({
        nodeUrl: "https://kernel.invalid/", signer: { did, signChallenge }, actAs,
        operatorDid: "did:imajin:operator",
      });
      await client.publishMismatch("proposal", "drift");
      const mint = wire.at(-2)!;
      expect(mint.body).toMatchObject({ appDid: did, signature: `signature-${id}` });
      expect(signChallenge).toHaveBeenCalledWith(`${did}:${mint.body.nonce}:${mint.body.timestamp}`);
      expect(mint.body.nonce).toHaveLength(32);
      const sent = wire.at(-1)!;
      const payload = sent.headers.get("authorization")!.split(".")[1];
      expect(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))).toMatchObject({ azp: did, sub: did });
      expect(sent.headers.get("x-acting-as")).toBe(actAs ?? null);
      expect(sent.headers.has("x-webhook-secret")).toBe(false);
      expect(sent.headers.has("cookie")).toBe(false);
      expect(sent.body).toEqual({
        to: "did:imajin:operator", scope: "operator.approval.mismatch", data: { proposalId: "proposal", reason: "drift" },
      });
    }
    expect(wire.map(({ path }) => path)).toEqual([
      "/auth/api/apps/token/service", "/notify/api/send",
      "/auth/api/apps/token/service", "/notify/api/send",
    ]);
  });

  it.each(["sign", "mint", "send", "network", "retired", "retired-during-mint"])(
    "fails closed on %s, never consulting internal config or environment authority", async (failure) => {
      const protectedValue = randomUUID();
      vi.stubEnv("IMAJIN_NOTIFY_WEBHOOK_SECRET", protectedValue);
      const controller = new AbortController();
      const signChallenge = vi.fn(async () => {
        if (failure === "sign") throw new Error(protectedValue);
        return "fixture";
      });
      const transport = vi.fn(async (url: string) => {
        if (failure === "network") throw new Error(protectedValue);
        if (url.endsWith("/token/service")) {
          if (failure === "retired-during-mint") controller.abort();
          return Response.json(credential("did:imajin:artifact"), { status: failure === "mint" ? 403 : 200 });
        }
        return new Response(protectedValue, { status: failure === "send" ? 403 : 200 });
      });
      vi.stubGlobal("fetch", transport);
      if (failure === "retired") controller.abort();
      const client = createAgentNotifyClient({
        nodeUrl: "https://kernel.invalid", signer: { did: "did:imajin:artifact", signChallenge },
        operatorDid: "did:imajin:operator", signal: controller.signal,
      });
      await expect(client.publishMismatch("p", "drift")).rejects.toThrow("Agent notification publish unavailable");
      expect(transport).toHaveBeenCalledTimes(
        ["sign", "retired"].includes(failure) ? 0 : failure === "send" ? 2 : 1,
      );
      expect(JSON.stringify(transport.mock.calls)).not.toContain(protectedValue);
    },
  );

  it.each([
    null, {}, { token: "", expiresIn: 600, scopes: ["notify:send"] },
    { ...credential("did:imajin:artifact"), scopes: [] },
    { ...credential("did:imajin:artifact"), expiresIn: 0 },
    { ...credential("did:imajin:artifact"), expiresIn: "600" },
    { ...credential("did:imajin:artifact"), expiresIn: -1 },
    { ...credential("did:imajin:artifact"), expiresIn: null },
    { ...credential("did:imajin:artifact"), token: "not-a-jwt" },
    credential("did:imajin:main"),
    credential("did:imajin:artifact", { sub: "did:imajin:main" }),
    credential("did:imajin:artifact", { aud: "other" }),
    credential("did:imajin:artifact", { exp: 1 }),
    credential("did:imajin:artifact", { exp: "later" }),
    credential("did:imajin:artifact", { scope: "" }),
    credential("did:imajin:artifact", {}, { typ: "app+jwt" }),
    credential("did:imajin:artifact", {}, { alg: "none" }),
  ])("refuses malformed, expired or other-agent mint response %# before publishing", async (body) => {
    const transport = vi.fn(async () => Response.json(body));
    vi.stubGlobal("fetch", transport);
    const client = createAgentNotifyClient({
      nodeUrl: "https://kernel.invalid",
      signer: { did: "did:imajin:artifact", signChallenge: async () => "fixture" },
      operatorDid: "did:imajin:operator",
    });
    await expect(client.publishMismatch("p", "drift")).rejects.toThrow("Agent notification publish unavailable");
    expect(transport).toHaveBeenCalledOnce();
  });
});
