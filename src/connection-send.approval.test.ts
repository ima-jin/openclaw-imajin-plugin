import { afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import * as ed from "@noble/ed25519";
import { canonicalize } from "./approval-bridge.js";
import { createConnectionSendApprovals } from "./connection-send.js";
import { ConnectionSendError, ImajinClient } from "./client.js";
import {
  GatewayApprovalsBridge, KernelNotifyError, type KernelApprovalRequestedPayload,
  type KernelBusEventFrame,
} from "./gateway-approvals-bridge.js";

const agentDid = "did:imajin:tenant";
const gatewayDid = "did:imajin:gateway";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); });

async function setup(operatorDid: string) {
  const operatorKey = randomBytes(32);
  const gatewayKey = randomBytes(32);
  const publicKey = Buffer.from(await ed.getPublicKeyAsync(operatorKey)).toString("hex");
  const approvals = createConnectionSendApprovals();
  const kernel = {
    publishApprovalRequested: vi.fn(async (_payload: KernelApprovalRequestedPayload) => {}),
    publishMismatch: vi.fn(async () => {}),
  };
  const bridge = new GatewayApprovalsBridge({
    agentDid: gatewayDid, operatorDid, agentPrivateKeyHex: gatewayKey.toString("hex"),
    requireOperatorCountersignature: false, // this source still always requires one
  }, new Map([[approvals.source.id, approvals.source]]), kernel,
  { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  { resolveOperatorPublicKey: async (did) => did === operatorDid ? publicKey : null });
  cleanups.push(() => { bridge.dispose(); approvals.dispose(); });
  const client = new ImajinClient({
    nodeUrl: "https://kernel.invalid", did: agentDid, actAs: operatorDid,
    signer: { did: agentDid, signChallenge: vi.fn() },
  });
  const io = vi.spyOn(client, "requestRaw").mockResolvedValue({
    status: 201, contentType: "application/json",
    text: JSON.stringify({ invite: { id: "inv_fixture", fromDid: agentDid, delivery: "direct", status: "pending" } }),
  });
  async function start() {
    const result = approvals.request({
      agentDid, input: { recipient: "ryan-artifact-jin", note: "Connect our agents" },
      assertCurrent: () => client.assertConnectionSender(agentDid),
      send: (input) => client.sendDirectConnectionRequest(input, agentDid),
    }).catch((error) => error);
    await vi.waitFor(() => expect(kernel.publishApprovalRequested).toHaveBeenCalledOnce());
    return { result, card: kernel.publishApprovalRequested.mock.calls[0][0] };
  }
  async function decision(card: KernelApprovalRequestedPayload, decision = "approve"): Promise<KernelBusEventFrame> {
    const decidedAt = new Date().toISOString();
    const signature = await ed.signAsync(new TextEncoder().encode(canonicalize({
      contentHash: card.contentHash.replace(/^sha256:/, ""), decision, decidedAt,
    })), operatorKey);
    return {
      type: "bus_event", eventType: "operator.approval.decided",
      issuer: operatorDid, subject: gatewayDid, scope: "operator",
      payload: {
        proposalId: card.proposalId, decision, decidedBy: operatorDid, decidedAt, contentHash: card.contentHash,
        operatorSignature: { keyId: publicKey, alg: "ed25519", sig: Buffer.from(signature).toString("hex") },
      },
    };
  }
  return { approvals, bridge, kernel, io, start, decision };
}

describe.each(["did:imajin:person", "did:imajin:org"])("connection approval rail for %s", (operatorDid) => {
  it("publishes recipient/note and sends as the tenant, not the gateway or acting operator", async () => {
    const h = await setup(operatorDid);
    const { result, card } = await h.start();
    expect(card).toMatchObject({
      source: "connection-send", kind: "connection-send:once",
      detail: { agentDid, recipient: "ryan-artifact-jin", note: "Connect our agents" },
    });
    expect(h.io).not.toHaveBeenCalled();
    const frame = await h.decision(card);
    await Promise.all([h.bridge.handleKernelDecision(frame), h.bridge.handleKernelDecision(frame)]);
    expect(await result).toMatchObject({ invite: { fromDid: agentDid, delivery: "direct", status: "pending" } });
    expect(h.io).toHaveBeenCalledOnce();
    expect(h.io).toHaveBeenCalledWith("/connections/api/invites", expect.objectContaining({
      onBehalfOf: "self", method: "POST",
      body: { delivery: "direct", handle: "ryan-artifact-jin", note: "Connect our agents" },
    }));
  });

  it.each(["reject", "withdrawn"])("sends nothing after signed %s", async (decision) => {
    const h = await setup(operatorDid);
    const { result, card } = await h.start();
    await h.bridge.handleKernelDecision(await h.decision(card, decision));
    expect(await result).toBeInstanceOf(ConnectionSendError);
    expect(h.io).not.toHaveBeenCalled();
  });

  it.each(["unsigned", "wrong signature", "wrong hash", "wrong operator", "wrong subject", "mode", "replyMessage"])(
    "cannot send after %s even with generic signature enforcement disabled", async (fault) => {
      const h = await setup(operatorDid);
      const { result, card } = await h.start();
      const frame = await h.decision(card);
      if (fault === "unsigned") delete frame.payload!.operatorSignature;
      if (fault === "wrong signature") (frame.payload!.operatorSignature as { sig: string }).sig = "00".repeat(64);
      if (fault === "wrong hash") frame.payload!.contentHash = `sha256:${"0".repeat(64)}`;
      if (fault === "wrong operator") frame.issuer = "did:imajin:other";
      if (fault === "wrong subject") frame.subject = "did:imajin:other";
      if (fault === "mode") frame.payload!.mode = "always";
      if (fault === "replyMessage") frame.payload!.replyMessage = "send now";
      expect(await h.bridge.handleKernelDecision(frame)).toBe("rejected");
      h.approvals.dispose();
      expect(await result).toBeInstanceOf(ConnectionSendError);
      expect(h.io).not.toHaveBeenCalled();
    },
  );
});

it("fails closed when the operator card cannot be published", async () => {
  const h = await setup("did:imajin:person");
  h.kernel.publishApprovalRequested.mockRejectedValue(new KernelNotifyError(400, "card refused"));
  const { result } = await h.start();
  expect(await result).toBeInstanceOf(ConnectionSendError);
  expect(h.io).not.toHaveBeenCalled();
});
