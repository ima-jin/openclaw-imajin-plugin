import { validateDid, type ImajinClient } from "./client.js";

/** Kernel identity, never senderName or notification-supplied subtype. No cache. */
export function createPeerSenderLookup(client: Pick<ImajinClient, "lookupIdentity">) {
  return async (did: string): Promise<"agent" | "human"> => {
    if (!validateDid(did)) throw new Error("Peer sender identity unavailable");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const identity = await Promise.race([
        client.lookupIdentity(did),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("Peer sender identity unavailable")), 3_000);
        }),
      ]);
      if (identity?.did !== did || !identity.subtype) throw new Error("Peer sender identity unavailable");
      // Business/org identities are human acting contexts, not a personal-DID fallback.
      return identity.subtype === "agent" ? "agent" : "human";
    } catch {
      throw new Error("Peer sender identity unavailable");
    } finally {
      clearTimeout(timer);
    }
  };
}
