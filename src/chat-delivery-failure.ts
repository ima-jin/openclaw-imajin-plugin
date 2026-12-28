import { createLoopTransport, deriveLoopId, type LoopSenderOptions } from "./loop-publisher.js";

export interface ChatDeliveryFailure {
  notificationId: string;
  conversationDid: string;
  attempts: number;
  reason: "gateway_draining" | "delivery_unavailable";
}

/** Existing signed loops rail, independent of the unavailable model dispatcher. */
export function createChatDeliveryFailureReporter(options: LoopSenderOptions & { agentId: string }) {
  const transport = createLoopTransport(options);
  return async (failure: ChatDeliveryFailure): Promise<void> => {
    const request = await transport.sign("loop.blocked", {
      loopId: deriveLoopId(options.did, "openclaw.session", "chat-delivery", failure.notificationId),
      kind: "openclaw.session",
      principal: options.principal ?? options.did,
      parentLoopId: null,
      refs: {},
      state: "blocked",
      blockedOnYou: true,
      agentId: options.agentId,
      summary: "Inbound DM delivery failed; notification remains unacked. Check gateway health and reconnect to redrive.",
      at: new Date((options.now ?? Date.now)()).toISOString(),
      // Correlation only: never include the preview, prompt, or raw error.
      deliveryFailure: failure,
    });
    const response = await transport.post(request);
    if (!response.ok) throw new Error("DM delivery failure event rejected");
  };
}
