import { validateDid, type ImajinClient } from "./client.js";

export const CONTROLLER_LOOKUP_TIMEOUT_MS = 3_000;
const CONTROLLER_VIA = new Set(["owner", "employee", "org_owner", "org_admin", "runtime_operate"]);
type FailureReason = "invalid_did" | "forbidden" | "not_found" | "http_error"
  | "invalid_response" | "not_controller" | "timeout" | "unavailable";

function parseController(text: string): { controller: boolean; via: unknown } | undefined {
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
    if (typeof body.controller !== "boolean") return undefined;
    return { controller: body.controller, via: body.via };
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
  const lookup = createControllerStatusLookup(client, warn);
  return async (agentDid: string, did: string): Promise<boolean> => await lookup(agentDid, did) === true;
}

/** undefined distinguishes unavailable authority from a verified non-controller. */
export function createControllerStatusLookup(
  client: Pick<ImajinClient, "requestRaw">,
  warn: (message: string) => void = console.warn,
) {
  const warned = new Set<FailureReason | "unknown_via">();
  function warnOnce(reason: FailureReason | "unknown_via"): void {
    if (!warned.has(reason)) {
      warned.add(reason);
      warn(reason === "unknown_via"
        ? "[imajin-chat] controller lookup: unknown via; honoring kernel controller boolean"
        : `[imajin-chat] controller lookup denied: ${reason}`);
    }
  }
  function deny(reason: FailureReason): false | undefined {
    warnOnce(reason);
    return reason === "not_controller" ? false : undefined;
  }

  return async (agentDid: string, did: string): Promise<boolean | undefined> => {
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
      if (!result.controller) return deny("not_controller");
      // via is diagnostic metadata, not a second authorization policy. A new
      // kernel controller category must not silently lock out its controllers.
      if (typeof result.via !== "string" || !CONTROLLER_VIA.has(result.via)) warnOnce("unknown_via");
      return true;
    } catch {
      return deny(controller.signal.aborted ? "timeout" : "unavailable");
    } finally {
      clearTimeout(timer);
    }
  };
}
