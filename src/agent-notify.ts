import { randomBytes } from "node:crypto";
import type { ImajinSigner } from "./client.js";
import type { KernelNotifyClient } from "./gateway-approvals-bridge.js";
import { KernelNotifyError } from "./kernel-notify-error.js";

/** Only notify:send, minted by this agent; never an internal credential or session fallback. */
export function createAgentNotifyClient(options: {
  nodeUrl: string;
  signer: ImajinSigner;
  operatorDid: string;
  actAs?: string;
  signal?: AbortSignal;
  assertCurrent?: () => void;
}): KernelNotifyClient {
  let end = options.nodeUrl.length;
  while (end > 0 && options.nodeUrl.codePointAt(end - 1) === 47) end--;
  const baseUrl = options.nodeUrl.slice(0, end);
  async function send(scope: string, data: object): Promise<void> {
    try {
      options.signal?.throwIfAborted();
      options.assertCurrent?.();
      const appDid = options.signer.did;
      const nonce = randomBytes(16).toString("hex");
      const timestamp = new Date().toISOString();
      const signature = await options.signer.signChallenge(`${appDid}:${nonce}:${timestamp}`);
      options.assertCurrent?.();
      const signal = AbortSignal.any([
        AbortSignal.timeout(10_000), ...options.signal ? [options.signal] : [],
      ]);
      const minted = await fetch(`${baseUrl}/auth/api/apps/token/service`, {
        method: "POST", redirect: "error", signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appDid, nonce, timestamp, signature }),
      });
      if (!minted.ok) throw new KernelNotifyError(minted.status, "Agent notification publish unavailable");
      const credential = await minted.json() as {
        token?: unknown; scopes?: unknown; expiresIn?: unknown;
      } | null;
      if (typeof credential?.token !== "string" || !credential.token
        || !Array.isArray(credential.scopes) || !credential.scopes.includes("notify:send")
        || typeof credential.expiresIn !== "number" || !Number.isFinite(credential.expiresIn)
        || credential.expiresIn <= 0) throw new KernelNotifyError(403, "Agent notification publish unavailable");
      assertServiceToken(credential.token, appDid);
      options.signal?.throwIfAborted();
      options.assertCurrent?.();
      const response = await fetch(`${baseUrl}/notify/api/send`, {
        method: "POST", redirect: "error", signal,
        headers: {
          "Content-Type": "application/json", Authorization: `Bearer ${credential.token}`,
          ...(options.actAs ? { "X-Acting-As": options.actAs } : {}),
        },
        body: JSON.stringify({ to: options.operatorDid, scope, data }),
      });
      if (!response.ok) throw new KernelNotifyError(response.status, "Agent notification publish unavailable");
    } catch (error) {
      // No provider response, token, cookie or signer exception may escape.
      if (error instanceof KernelNotifyError) throw error;
      throw new Error("Agent notification publish unavailable");
    }
  }
  return {
    publishApprovalRequested: (payload) => send("operator.approval.requested", payload),
    publishMismatch: (proposalId, reason) => send("operator.approval.mismatch", { proposalId, reason }),
  };
}

function assertServiceToken(token: string, did: string): void {
  const [header, payload] = token.split(".");
  const head = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  if (head.typ !== "app-service+jwt" || head.alg !== "EdDSA"
    || claims.azp !== did || claims.sub !== did
    || claims.aud !== "imajin:apps"
    || typeof claims.exp !== "number" || !Number.isFinite(claims.exp)
    || claims.exp * 1000 <= Date.now()
    || typeof claims.scope !== "string" || !claims.scope.split(" ").includes("notify:send")) {
    throw new KernelNotifyError(403, "Agent notification publish unavailable");
  }
}
