import { afterEach, describe, expect, it, vi } from "vitest";
import { ImajinClient } from "./client.js";
import { createCorpusTool } from "./tools.js";
import { readFile } from "node:fs/promises";

const caller = "did:imajin:jin";
const ryan = "did:imajin:ryan";
const org = "did:imajin:business";
const source = "github:ima-jin/imajin-ai";
const permalink = "https://github.com/ima-jin/imajin-ai/issues/1726#issuecomment-6374011762";
const quote = "DECISION ruled · corpus owner (#1726/#1175) · c — a repo/org group DID keyed by source owns the index; agent DID (Jin) and Ryan's DID call it via corpus:read/corpus:write grants onBehalfOf — Ryan 2026-10-23";
const ruling = {
  results: [{
    source, id: "1726", type: "issue", title: "Corpus",
    kind: "decision", subject: "corpus owner (#1726/#1175)", status: "ruled",
    date: "2026-10-23", author: "Ryan", quote, permalink, sourceDid: org,
    evidence: [quote], url: permalink,
  }],
  totalHits: 1, tokensUsed: 25,
};

function fixture(actAs?: string) {
  const client = new ImajinClient({ nodeUrl: "https://kernel.invalid", did: caller, actAs });
  const request = vi.spyOn(client, "requestRaw").mockResolvedValue({
    status: 200, contentType: "application/json", text: JSON.stringify(ruling),
  });
  return { tool: createCorpusTool(client), request };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("imajin_corpus kernel proxy", () => {
  it("forwards decision search and preserves the v0.8.42 ruling provenance in both output modes", async () => {
    const { tool, request } = fixture();
    const output = await tool.execute("search", {
      action: "search", query: "corpus owner", kind: "decision", source, limit: 5, onBehalfOf: ryan,
    });
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("/auth/api/corpus/search", expect.objectContaining({
      method: "POST", body: { query: "corpus owner", kind: "decision", source, limit: 5, onBehalfOf: ryan },
      onBehalfOf: undefined, redirect: "error", signal: expect.any(AbortSignal),
    }));
    expect(output.details).toEqual(ruling);
    expect(JSON.parse(output.content[0].text)).toEqual(ruling);
    expect(output.content[0].text).toContain("2026-10-23");
  });

  it("surfaces an older kernel's unsupported-kind refusal rather than dropping the filter", async () => {
    const { tool, request } = fixture();
    request.mockResolvedValue({ status: 400, contentType: "application/json", text: '{"error":"Unknown corpus argument"}' });
    expect((await tool.execute("search", {
      action: "search", query: "corpus owner", kind: "decision", onBehalfOf: ryan,
    })).details).toEqual({ error: true, status: 400, message: "Unknown corpus argument" });
    expect(request).toHaveBeenCalledOnce();
  });

  it("preserves the production unauthenticated decision-search refusal without retrying as self", async () => {
    const { tool, request } = fixture();
    request.mockResolvedValue({
      status: 401, contentType: "application/json", text: '{"error":"Not authenticated"}',
    });
    const output = await tool.execute("search", {
      action: "search", query: "corpus owner", kind: "decision", onBehalfOf: ryan,
    });
    expect(output.details).toEqual({ error: true, status: 401, message: "Not authenticated" });
    expect(JSON.parse(output.content[0].text)).toEqual(output.details);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][1]?.body).toEqual({
      query: "corpus owner", kind: "decision", onBehalfOf: ryan,
    });
  });

  it.each(["sources", "status"] as const)("returns %s with last sync and source errors unchanged", async (action) => {
    const { tool, request } = fixture(org);
    const status = { sources: [{ source, lastSync: "2026-10-23T00:00:00Z", error: "connection_removed" }] };
    request.mockResolvedValue({ status: 200, contentType: "application/json", text: JSON.stringify(status) });
    const output = await tool.execute("read", { action });
    expect(request).toHaveBeenCalledWith(`/auth/api/corpus/${action}?onBehalfOf=${encodeURIComponent(org)}`,
      expect.objectContaining({ method: "GET" }));
    expect(request.mock.calls[0][1]).not.toHaveProperty("body");
    expect(output.details).toEqual(status);
  });

  it("supports an explicit sources list operation", async () => {
    const { tool, request } = fixture();
    await tool.execute("list", { action: "sources", operation: "list", onBehalfOf: ryan });
    expect(request.mock.calls[0][0]).toBe(`/auth/api/corpus/sources?onBehalfOf=${encodeURIComponent(ryan)}`);
  });

  it.each([
    ["add", "POST", "/auth/api/corpus/sources", { credentialRef: "github:work" }],
    ["remove", "DELETE", "/auth/api/corpus/source", {}],
  ] as const)("proxies source %s through the write-gated kernel endpoint", async (operation, method, path, extra) => {
    const { tool, request } = fixture(org);
    await tool.execute("write", { action: "sources", operation, source, ...extra });
    expect(request).toHaveBeenCalledWith(path, expect.objectContaining({
      method, body: { source, onBehalfOf: org, ...extra },
    }));
  });

  it.each([
    [{ action: "search", query: "corpus owner" }, "corpus:read", 403],
    [{ action: "sources" }, "corpus:read", 403],
    [{ action: "status" }, "corpus:read", 403],
    [{ action: "sources", operation: "add", source }, "corpus:write", 403],
    [{ action: "sources", operation: "remove", source }, "corpus:write", 403],
    [{ action: "status" }, "Authentication required", 401],
  ] as const)("preserves kernel permission refusal for %j", async (params, scope, status) => {
    const { tool, request } = fixture(org);
    const message = `corpus_service_error: ${status} An owner-issued ${scope} grant is required`;
    request.mockResolvedValue({ status, contentType: "application/json", text: JSON.stringify({ error: message }) });
    const output = await tool.execute("denied", { ...params, onBehalfOf: ryan });
    expect(output.details).toEqual({ error: true, status, message });
    expect(JSON.parse(output.content[0].text)).toEqual(output.details);
    expect(request).toHaveBeenCalledOnce(); // No retry as self or against the corpus service.
  });

  it.each([
    [undefined, undefined, caller, undefined],
    [org, undefined, org, org],
    [org, ryan, ryan, org],
    [org, "self", caller, undefined],
  ])("keeps caller identity and corpus target separate (acting=%s, target=%s)", async (actAs, onBehalfOf, target, header) => {
    const fetcher = vi.fn(async () => Response.json({ sources: [] }));
    vi.stubGlobal("fetch", fetcher);
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid", did: caller, actAs, actAsHeader: "X-Acting-As" });
    await createCorpusTool(client).execute("read", { action: "sources", onBehalfOf });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(
      `https://kernel.invalid/auth/api/corpus/sources?onBehalfOf=${encodeURIComponent(target!)}`,
      expect.objectContaining({ headers: { Accept: "application/json", "X-Agent-DID": caller,
        ...(header ? { "X-Acting-As": header } : {}) }, redirect: "error" }),
    );
  });

  it("leaves target unspecified when the client has no identity, so the kernel authenticates/refuses", async () => {
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    const request = vi.spyOn(client, "requestRaw").mockResolvedValue({ status: 401, contentType: "application/json", text: '{"error":"Unauthorized"}' });
    const output = await createCorpusTool(client).execute("read", { action: "status" });
    expect(request.mock.calls[0][0]).toBe("/auth/api/corpus/status");
    expect(output.details).toEqual({ error: true, status: 401, message: "Unauthorized" });
  });

  it.each([
    [{ status: 502, contentType: "text/html", text: "<html>upstream failure</html>" }, "Kernel corpus returned invalid JSON"],
    [{ status: 403, contentType: "application/json", text: '{"detail":"not an error message"}' }, "Kernel corpus request refused"],
    [{ status: 403, contentType: "application/json", text: "null" }, "Kernel corpus request refused"],
  ])("handles malformed kernel responses without echoing raw bodies", async (response, message) => {
    const { tool, request } = fixture();
    request.mockResolvedValue(response);
    expect((await tool.execute("read", { action: "status" })).details).toEqual({ error: true, status: response.status, message });
  });

  it("does not expose authentication or transport exception details", async () => {
    const { tool, request } = fixture();
    request.mockRejectedValue(new Error("private transport diagnostic"));
    expect((await tool.execute("read", { action: "status" })).details).toEqual({ error: true, message: "Kernel corpus request unavailable" });
  });
});

it("advertises the tool in the plugin manifest and documents its actions and grant requirements", async () => {
  const manifest = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  expect(manifest.contracts.tools).toContain("imajin_corpus");
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  for (const term of ["imajin_corpus", "kind:\"decision\"", "corpus:read", "corpus:write", "`sources`", "`status`"]) {
    expect(readme).toContain(term);
  }
});

describe("corpus argument validation", () => {
  const invalidInputs: Array<[Record<string, unknown>, string]> = [
    [{ action: "other" }, "Unknown corpus action"],
    [{ action: "status", extra: true }, "Unknown corpus argument"],
    [{ action: "search" }, "search requires query"],
    ...["query", "source", "kind", "credentialRef"].flatMap((key) =>
      [" ", 7].map((value): [Record<string, unknown>, string] => [{ action: "search", query: "q", [key]: value }, `${key} must be a non-empty string`])),
    ...["", "not-a-did", 5].map((onBehalfOf): [Record<string, unknown>, string] => [{ action: "status", onBehalfOf }, "onBehalfOf must be a DID or self"]),
    ...[0, 101, 1.5, "5", NaN, Infinity].map((limit): [Record<string, unknown>, string] => [{ action: "search", query: "q", limit }, "limit must be an integer from 1 to 100"]),
    ...["query", "kind", "limit"].map((key): [Record<string, unknown>, string] => [{ action: "status", [key]: key === "limit" ? 5 : "x" }, "query, kind and limit are search-only"]),
    [{ action: "status", operation: "list" }, "operation is sources-only"],
    [{ action: "sources", operation: "other" }, "Unknown sources operation"],
    ...["add", "remove"].map((operation): [Record<string, unknown>, string] => [{ action: "sources", operation }, "sources add/remove requires source"]),
    ...["status", "sources"].map((action): [Record<string, unknown>, string] => [{ action, source }, "source is only supported for search or sources add/remove"]),
    [{ action: "sources", operation: "remove", source, credentialRef: "github:work" }, "credentialRef is sources add-only"],
    ...["github:", "invalid-ref"].map((credentialRef): [Record<string, unknown>, string] => [{ action: "sources", operation: "add", source, credentialRef }, "credentialRef must be an owner GitHub connector reference"]),
  ];
  it.each(invalidInputs)("rejects %j before contacting the kernel", async (params, message) => {
    const { tool, request } = fixture();
    expect((await tool.execute("invalid", params as unknown as Parameters<typeof tool.execute>[1])).details).toEqual({ error: true, message });
    expect(request).not.toHaveBeenCalled();
  });
});
