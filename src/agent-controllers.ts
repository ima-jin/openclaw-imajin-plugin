import { validateDid, type ImajinClient } from "./client.js";

export const CONTROLLER_LOOKUP_TIMEOUT_MS = 3_000;
const CONTROLLER_VIA = new Set(["owner", "org_owner", "org_admin", "runtime_operate"]);
type FailureReason = "invalid_did" | "forbidden" | "not_found" | "http_error"
  | "invalid_response" | "not_controller" | "timeout" | "unavailable";

function parseController(text: string): boolean | undefined {
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
    if (body.controller === true && CONTROLLER_VIA.has(body.via)) return true;
    if (body.controller === false && body.via === null) return false;
  } catch {
    // Response bodies and parsing errors must not escape into logs.
  }
  return undefined;
}

function statusReason(status: number): FailureReason {
  if (status === 403) return "forbidden";
  return status === 404 ? "not_found" : "http_error";
}

/** No cache: revocations take effect on the next message. One warning per reason/identity lifetime. */
export function createControllerLookup(
  client: Pick<ImajinClient, "requestRaw">,
  warn: (message: string) => void = console.warn,
) {
  const warned = new Set<FailureReason>();
  function deny(reason: FailureReason): false {
    if (!warned.has(reason)) {
      warned.add(reason);
      warn(`[imajin-chat] controller lookup denied: ${reason}`);
    }
    return false;
  }

  return async (agentDid: string, did: string): Promise<boolean> => {
    if (!validateDid(agentDid) || !validateDid(did)) return deny("invalid_did");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Race the entire operation (including session authentication), not only
      // fetch: a wedged auth/transport must not hold up ordinary chat admission.
      const response = await Promise.race([
        client.requestRaw(
          `/auth/api/agents/${encodeURIComponent(agentDid)}/controllers/${encodeURIComponent(did)}`,
          { method: "GET", onBehalfOf: "self", redirect: "error", signal: controller.signal },
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("controller lookup timeout"));
          }, CONTROLLER_LOOKUP_TIMEOUT_MS);
        }),
      ]);
      if (response.status !== 200) return deny(statusReason(response.status));
      const result = parseController(response.text);
      if (result === undefined) return deny("invalid_response");
      return result || deny("not_controller");
    } catch {
      return deny(controller.signal.aborted ? "timeout" : "unavailable");
    } finally {
      clearTimeout(timer);
    }
  };
}
