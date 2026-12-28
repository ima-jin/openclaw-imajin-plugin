import { generateKeyPairSync, sign, verify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { canonicalize } from "./approval-bridge.js";
import { createChatDeliveryFailureReporter, type ChatDeliveryFailure } from "./chat-delivery-failure.js";

const DID = "did:imajin:agent";
const PRINCIPAL = "did:imajin:owner";
const failure: ChatDeliveryFailure = {
  notificationId: "ntf-dm", conversationDid: "did:imajin:dm:thread", attempts: 4, reason: "gateway_draining",
};
function fixture() {
  const keys = generateKeyPairSync("ed25519");
  const signer = {
    did: DID, publicKey: keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    signChallenge: vi.fn(async (text: string) => sign(null, Buffer.from(text), keys.privateKey).toString("hex")),
  };
  const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("{}", { status: 201 }));
  const client = { authenticatedCookie: vi.fn(async () => "session=test") };
  const controller = new AbortController();
  const report = createChatDeliveryFailureReporter({
    nodeUrl: "https://kernel.invalid/", did: DID, principal: PRINCIPAL, agentId: "staff",
    signer, client, fetchImpl, signal: controller.signal, now: () => 1_800_000_000_000,
  });
  return { keys, signer, fetchImpl, client, controller, report };
}

describe("signed DM delivery failure signal", () => {
  it("publishes a verifiable operator-visible blocked event through the existing loops rail", async () => {
    const f = fixture();
    await f.report(failure);
    expect(f.fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = f.fetchImpl.mock.calls[0];
    expect(url).toBe("https://kernel.invalid/api/loops");
    const event = JSON.parse(String(init?.body));
    expect(event).toMatchObject({
      type: "loop.blocked", publisherDid: DID,
      payload: { principal: PRINCIPAL, state: "blocked", blockedOnYou: true, agentId: "staff", deliveryFailure: failure },
      signature: { keyId: f.signer.publicKey, alg: "ed25519" },
    });
    expect(event.payload.summary).toContain("unacked");
    expect(event.payload.loopId).toMatch(/^openclaw\.session:[a-f0-9]{32}$/);
    expect(verify(null, Buffer.from(canonicalize({ type: event.type, payload: event.payload })),
      f.keys.publicKey, Buffer.from(event.signature.sig, "hex"))).toBe(true);
  });

  it.each(["mismatched-signer", "retired", "auth-failed", "retired-during-auth"])(
    "does not publish without the current agent authority: %s", async (reason) => {
      const f = fixture();
      if (reason === "mismatched-signer") f.signer.did = "did:imajin:other";
      if (reason === "retired") f.controller.abort();
      if (reason === "auth-failed") f.client.authenticatedCookie.mockRejectedValue(new Error("unavailable"));
      if (reason === "retired-during-auth") f.client.authenticatedCookie.mockImplementation(async () => {
        f.controller.abort();
        return "session=test";
      });
      await expect(f.report(failure)).rejects.toThrow();
      expect(f.fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([401, 403, 500])("does not claim successful signaling on HTTP %s", async (status) => {
    const f = fixture();
    f.fetchImpl.mockResolvedValue(new Response("private body", { status }));
    await expect(f.report(failure)).rejects.toThrow("DM delivery failure event rejected");
    expect(f.fetchImpl).toHaveBeenCalledOnce();
  });
});
