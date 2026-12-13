import { randomBytes } from "node:crypto";
import type { ImajinSigner } from "./client.js";
import type { GatewayUsageRow } from "./gateway-usage-mapper.js";
import { receiptBody } from "./horizon/outbox.js";

/** Mint from the existing agent signer; never borrow a human cookie or log responses. */
export function createGatewayUsageClient(options: {
  nodeUrl: string; signer: ImajinSigner; signal?: AbortSignal;
  fetchImpl?: typeof fetch; now?: () => number;
}) {
  const fetcher = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const base = options.nodeUrl.replace(/\/+$/, "");
  let credential: { token: string; expiresAt: number } | undefined;
  async function mint(signal: AbortSignal): Promise<string> {
    if (credential && credential.expiresAt - 60_000 > now()) return credential.token;
    const appDid = options.signer.did;
    const nonce = randomBytes(16).toString("hex");
    const timestamp = new Date(now()).toISOString();
    const signature = await options.signer.signChallenge(`${appDid}:${nonce}:${timestamp}`);
    signal.throwIfAborted();
    const response = await fetcher(`${base}/auth/api/apps/token/service`, {
      method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appDid, nonce, timestamp, signature }),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error("Usage token unavailable"); }
    const minted = JSON.parse(await receiptBody(response));
    if (typeof minted?.token !== "string" || !Array.isArray(minted.scopes)
      || !minted.scopes.includes("usage:emit") || typeof minted.expiresIn !== "number"
      || !Number.isFinite(minted.expiresIn) || minted.expiresIn <= 0) throw new Error("Usage token unavailable");
    const [head, payload] = minted.token.split(".");
    const header = JSON.parse(Buffer.from(head, "base64url").toString("utf8"));
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (header.typ !== "app-service+jwt" || header.alg !== "EdDSA"
      || claims.sub !== appDid || claims.azp !== appDid || claims.aud !== "imajin:apps"
      || typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now()
      || typeof claims.scope !== "string" || !claims.scope.split(" ").includes("usage:emit")) {
      throw new Error("Usage token unavailable");
    }
    credential = { token: minted.token, expiresAt: Math.min(claims.exp * 1000, now() + minted.expiresIn * 1000) };
    return credential.token;
  }
  return async (row: GatewayUsageRow): Promise<boolean> => {
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(10_000), ...options.signal ? [options.signal] : []]);
      signal.throwIfAborted();
      const token = await mint(signal);
      signal.throwIfAborted();
      const response = await fetcher(`${base}/usage/api/incurred`, {
        method: "POST", redirect: "error", signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify([row]),
      });
      if (response.status === 401) credential = undefined;
      if (response.status !== 202) { await response.body?.cancel(); return false; }
      const result = JSON.parse(await receiptBody(response));
      // 202 alone is not success: the ingest rejects individual rows in a successful batch.
      return result.rejected?.length === 0 && result.inserted + result.skipped === 1;
    } catch {
      return false;
    }
  };
}
