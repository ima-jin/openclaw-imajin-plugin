import { createControllerLookup } from "./agent-controllers.js";
import type { ImajinClient, IncomingConnectionRequest } from "./client.js";

export const CONNECTION_REQUEST_POLL_MS = 60_000;

/** WS payloads are hints only: decisions always use freshly fetched agent-self rows. */
export function createConnectionRequestService(options: {
  client: ImajinClient;
  agentDid: string;
  autoAcceptOwner?: boolean;
  surface: (request: IncomingConnectionRequest) => boolean;
  warn?: (message: string) => void;
}) {
  const warn = options.warn ?? console.warn;
  const isController = createControllerLookup(options.client, warn);
  const surfaced = new Set<string>();
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: Promise<void> | undefined;
  let warned = false;

  async function processRequest(request: IncomingConnectionRequest): Promise<void> {
    // Never trust a notification's claimed sender/recipient or a local owner DID.
    if (stopped || request.toDid !== options.agentDid || request.fromDid === options.agentDid) return;
    try {
      const accept = options.autoAcceptOwner !== false
        && await isController(options.agentDid, request.fromDid);
      if (stopped) return;
      if (accept) {
        await options.client.respondToConnectionRequest(request.code, "accept");
        return;
      }
    } catch {
      // Failed accept remains pending and is surfaced; retry on the next pass.
      warnOnce();
    }
    if (!stopped && !surfaced.has(request.code) && options.surface(request)) {
      surfaced.add(request.code);
    }
  }

  async function reconcile(): Promise<void> {
    try {
      const requests = await options.client.listIncomingConnectionRequests();
      if (stopped) return;
      const current = new Set(requests.map((request) => request.code));
      for (const code of surfaced) if (!current.has(code)) surfaced.delete(code);
      for (const request of requests) {
        try {
          await processRequest(request);
        } catch {
          warnOnce();
        }
      }
    } catch {
      if (!stopped) warnOnce();
    }
  }

  function warnOnce(): void {
    if (warned) return;
    warned = true;
    warn("[imajin-connections] request reconciliation unavailable; pending requests retained");
  }

  function refresh(): Promise<void> {
    if (stopped) return Promise.resolve();
    pending ??= reconcile().finally(() => { pending = undefined; });
    return pending;
  }

  return {
    refresh,
    start() {
      if (stopped || timer) return;
      void refresh();
      timer = setInterval(() => { void refresh(); }, CONNECTION_REQUEST_POLL_MS);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      surfaced.clear();
    },
  };
}
