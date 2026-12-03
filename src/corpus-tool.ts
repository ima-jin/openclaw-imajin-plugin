import { validateDid, type ImajinClient } from "./client.js";

interface CorpusParams {
  action: string;
  operation?: string;
  query?: string;
  source?: string;
  kind?: string;
  limit?: number;
  credentialRef?: string;
  onBehalfOf?: string;
}

const properties = {
  action: { type: "string", enum: ["search", "sources", "status"] },
  operation: { type: "string", enum: ["list", "add", "remove"], description: "sources operation; defaults to list. add/remove require corpus:write." },
  query: { type: "string", minLength: 1, description: "Search query text." },
  source: { type: "string", minLength: 1, description: "Source filter or source to register/remove, e.g. github:ima-jin/imajin-ai or local:workspace." },
  kind: { type: "string", minLength: 1, description: "Evidence kind, including decision. Forwarded unchanged; requires kernel kind-filter support." },
  limit: { type: "integer", minimum: 1, maximum: 100 },
  credentialRef: { type: "string", description: "sources add only: owner GitHub connector reference, e.g. github:work. Never a token." },
  onBehalfOf: { type: "string", description: "Corpus owner DID; defaults to the configured acting identity. self selects the caller's own corpus." },
} as const;

function validateFields(params: CorpusParams): string | undefined {
  for (const key of ["query", "source", "kind", "credentialRef"] as const) {
    const value = params[key];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) return `${key} must be a non-empty string`;
  }
  if (params.onBehalfOf !== undefined && (typeof params.onBehalfOf !== "string"
    || (params.onBehalfOf !== "self" && !validateDid(params.onBehalfOf)))) return "onBehalfOf must be a DID or self";
  if (params.limit !== undefined && (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 100)) {
    return "limit must be an integer from 1 to 100";
  }
  return undefined;
}

function validateAction(params: CorpusParams): string | undefined {
  if (params.action === "search" && !params.query) return "search requires query";
  if (params.action !== "search" && (params.query !== undefined || params.kind !== undefined || params.limit !== undefined)) {
    return "query, kind and limit are search-only";
  }
  if (params.action !== "sources" && params.operation !== undefined) return "operation is sources-only";
  if (params.action === "sources" && params.operation !== undefined
    && !["list", "add", "remove"].includes(params.operation)) return "Unknown sources operation";
  return undefined;
}

function validateSource(params: CorpusParams): string | undefined {
  const mutation = params.action === "sources" && ["add", "remove"].includes(params.operation ?? "");
  if (mutation && !params.source) return "sources add/remove requires source";
  if (!mutation && params.action !== "search" && params.source !== undefined) return "source is only supported for search or sources add/remove";
  if (params.credentialRef !== undefined) {
    if (params.action !== "sources" || params.operation !== "add") return "credentialRef is sources add-only";
    if (!params.credentialRef.startsWith("github:") || params.credentialRef.length <= 7) {
      return "credentialRef must be an owner GitHub connector reference";
    }
  }
  return undefined;
}

function validate(params: CorpusParams): string | undefined {
  if (Object.keys(params).some((key) => !Object.hasOwn(properties, key))) return "Unknown corpus argument";
  if (!["search", "sources", "status"].includes(params.action)) return "Unknown corpus action";
  return validateFields(params) ?? validateAction(params) ?? validateSource(params);
}

function result(details: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }], details };
}

function failure(message: string, status?: number) {
  return result({ error: true, ...(status === undefined ? {} : { status }), message });
}

function request(params: CorpusParams, target: string | undefined) {
  const body: Record<string, unknown> = target === undefined ? {} : { onBehalfOf: target };
  if (params.action === "search") {
    for (const key of ["query", "source", "kind", "limit"] as const) {
      if (params[key] !== undefined) body[key] = params[key];
    }
    return { path: "/auth/api/corpus/search", method: "POST" as const, body };
  }
  if (params.action === "sources" && params.operation === "add") {
    body.source = params.source;
    if (params.credentialRef !== undefined) body.credentialRef = params.credentialRef;
    return { path: "/auth/api/corpus/sources", method: "POST" as const, body };
  }
  if (params.action === "sources" && params.operation === "remove") {
    body.source = params.source;
    return { path: "/auth/api/corpus/source", method: "DELETE" as const, body };
  }
  const query = new URLSearchParams(target === undefined ? {} : { onBehalfOf: target }).toString();
  const suffix = query ? "?" + query : "";
  return { path: `/auth/api/corpus/${params.action}${suffix}`, method: "GET" as const };
}

/** The kernel alone authorizes corpus grants, mints claims and attests changes. */
export function createCorpusTool(client: ImajinClient) {
  return {
    name: "imajin_corpus",
    label: "Imajin Corpus",
    description: "Search prior threads, decisions and rulings through the kernel corpus proxy. " +
      "search (query, source?, kind?, limit?), sources (operation: list/add/remove), status (source freshness/errors). " +
      "Reads require corpus:read; source add/remove require corpus:write. Kernel denials are returned, never bypassed.",
    parameters: { type: "object" as const, properties, required: ["action"], additionalProperties: false },
    async execute(_id: string, params: CorpusParams) {
      const invalid = validate(params);
      if (invalid) return failure(invalid);
      try {
        const target = await client.resolveActingDid(params.onBehalfOf);
        const { path, ...options } = request(params, target);
        const response = await client.requestRaw(path, {
          ...options,
          // The corpus target is an argument, not a replacement for the
          // authenticated caller's verified acting-as context.
          onBehalfOf: params.onBehalfOf === "self" ? "self" : undefined,
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
        let data: unknown;
        try {
          data = JSON.parse(response.text);
        } catch {
          return failure("Kernel corpus returned invalid JSON", response.status);
        }
        if (response.status < 200 || response.status >= 300) {
          const message = (data as { error?: unknown } | null)?.error;
          return failure(typeof message === "string" ? message : "Kernel corpus request refused", response.status);
        }
        return result(data);
      } catch {
        return failure("Kernel corpus request unavailable");
      }
    },
  };
}
