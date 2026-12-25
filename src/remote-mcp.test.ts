import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ImajinClient } from "./client.js";
import { AGENT_TOOL_NAMES } from "./agent-identities.js";
import { createRemoteMcpTool } from "./tools.js";
import { remoteMcpConnections } from "./remote-mcp.js";

const did = "did:imajin:fixture-agent";
const id = "a".repeat(48);
const input = { ownerDid: "did:imajin:fixture-owner", id, name: "read_record", arguments: { record: "fake-record" } };
const connection = {
  id, url: "https://mcp.example.test/mcp", agentDid: did, phase: "approved",
  readScope: "read", scopes: ["read"], approvedTools: ["read_record"],
  tools: [{ name: "read_record", readOnlyHint: true }, { name: "write_record", readOnlyHint: false }],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function setup() {
  const transport = vi.fn<typeof fetch>().mockRejectedValue(new Error("Unexpected network request"));
  const signer = { did, signChallenge: vi.fn(async () => "fake-signature") };
  const client = new ImajinClient({ nodeUrl: "https://kernel.example.test", did, actAs: input.ownerDid, signer, transport });
  transport.mockResolvedValueOnce(json({ challengeId: "fake-challenge", challenge: "fake-bytes", expiresAt: "2099-01-01" }))
    .mockResolvedValueOnce(new Response("{}", { headers: { "set-cookie": "imajin_session=fake-session; HttpOnly" } }));
  return { transport, signer, client, tool: createRemoteMcpTool(client) };
}

describe("imajin_remote_mcp", () => {
  it("calls the exact kernel contract with the agent's signed session and no acting selector", async () => {
    const { transport, signer, tool } = setup();
    const response = { content: [{ type: "text", text: "fake outside record" }] };
    transport.mockResolvedValueOnce(json(response));
    const result = await tool.execute("call", { action: "call", ...input });
    expect(result.details).toEqual(response);
    expect(JSON.parse(result.content[0].text)).toEqual(response);
    expect(signer.signChallenge).toHaveBeenCalledWith("fake-bytes");
    expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toEqual({ did });
    expect(JSON.parse(String(transport.mock.calls[1][1]?.body))).toEqual({ challengeId: "fake-challenge", signature: "fake-signature" });
    const [url, init] = transport.mock.calls[2];
    expect(url).toBe("https://kernel.example.test/connections/api/upstreams/mcp/call");
    expect(init).toMatchObject({ method: "POST", redirect: "error", signal: expect.any(AbortSignal) });
    expect(JSON.parse(String(init?.body))).toEqual(input);
    const headers = new Headers(init?.headers);
    expect(headers.get("cookie")).toBe("imajin_session=fake-session");
    expect(headers.get("x-agent-did")).toBe(did);
    for (const key of ["x-acting-as", "x-acting-for", "authorization"]) expect(headers.has(key)).toBe(false);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  // The kernel intentionally uses the same refusal at these authorization boundaries.
  // These tests prove error forwarding, not a local reimplementation of its policy.
  it.each(["tool not approved", "grant missing", "grant expired", "connection revoked", "write on read", "write grant missing", "audience mismatch"])(
    "preserves the kernel refusal: %s", async boundary => {
      const { transport, tool } = setup();
      const text = '{ "error": "Remote MCP approval or live agent grant required" }';
      transport.mockResolvedValueOnce(new Response(text, { status: 403 }));
      expect(await tool.execute("call", { action: "call", ...input, name: boundary.startsWith("write") ? "write_record" : input.name }))
        .toMatchObject({ isError: true, content: [{ type: "text", text }], details: { status: 403, body: JSON.parse(text) } });
      expect(transport).toHaveBeenCalledTimes(3);
    },
  );

  it.each(["connection", "grant"])("makes a fresh request after %s revocation", async () => {
    const { transport, tool } = setup();
    transport.mockResolvedValueOnce(json({ content: [] })).mockResolvedValueOnce(json({ error: "Remote MCP approval or live agent grant required" }, 403));
    expect((await tool.execute("first", { action: "call", ...input })).details).toEqual({ content: [] });
    expect(await tool.execute("next", { action: "call", ...input })).toMatchObject({ isError: true, details: { status: 403 } });
    expect(transport.mock.calls.filter(([url]) => String(url).endsWith("/mcp/call"))).toHaveLength(2);
  });

  it.each([401, 409, 413, 429, 502, 503])("preserves HTTP %s without retries", async status => {
    const { transport, tool } = setup();
    const body = { error: "fixture kernel refusal" };
    transport.mockResolvedValueOnce(json(body, status));
    expect(await tool.execute("call", { action: "call", ...input })).toMatchObject({ isError: true, details: { status, body } });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("surfaces an upstream tool error without changing the bounded result", async () => {
    const { transport, tool } = setup();
    const body = { isError: true, content: [{ type: "text", text: "fake tool error" }] };
    transport.mockResolvedValueOnce(json(body));
    expect(await tool.execute("call", { action: "call", ...input })).toMatchObject({ isError: true, details: body });
  });

  it("lists only this agent's public metadata; unknown owner/grants remain unknown", async () => {
    const { transport, tool } = setup();
    transport.mockResolvedValueOnce(json({ connections: [
      { ...connection, tokens: "fake-private-marker" }, { ...connection, agentDid: "did:imajin:other" },
    ] }));
    const result = await tool.execute("list", { action: "list" });
    expect(result.details).toEqual({ connections: [{
      id, ownerDid: null, server: connection.url, scopes: ["read"], readScope: "read",
      phase: "approved", approvedToolCount: 1, grantStatus: "unavailable",
    }] });
    expect(JSON.stringify(result)).not.toContain("fake-private-marker");
    expect(transport.mock.calls[2][0]).toBe("https://kernel.example.test/connections/api/upstreams/mcp");
    expect(transport.mock.calls[2][1]?.method).toBe("GET");
    expect(new Headers(transport.mock.calls[2][1]?.headers).has("x-acting-as")).toBe(false);
  });

  it("returns only approved tool names and read-only flags", async () => {
    const { transport, tool } = setup();
    transport.mockResolvedValueOnce(json({ connections: [connection] }));
    expect((await tool.execute("tools", { action: "tools", id })).details).toEqual({ id, tools: [{ name: "read_record", readOnlyHint: true }] });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("refuses an unlisted tools connection", async () => {
    const { transport, tool } = setup();
    transport.mockResolvedValueOnce(json({ connections: [] }));
    expect(await tool.execute("tools", { action: "tools", id })).toMatchObject({ isError: true });
  });

  it.each(["list", "tools"] as const)("does not bypass human-only discovery for %s", async action => {
    const { transport, tool } = setup();
    const body = { error: "Direct connector owner session required" };
    transport.mockResolvedValueOnce(json(body, 403));
    expect(await tool.execute("discover", action === "list" ? { action } : { action, id }))
      .toMatchObject({ isError: true, details: { status: 403, body } });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.each([
    null, [], {}, { action: "unknown" }, { action: "constructor" }, { action: "list", ownerDid: input.ownerDid },
    { action: "list", token: "fake" }, { action: "call", ...input, onBehalfOf: input.ownerDid },
    { action: "tools" }, { action: "tools", id: "../call" }, { action: "tools", id: 123 },
    { action: "call", ...input, ownerDid: "" }, { action: "call", ...input, ownerDid: 123 },
    { action: "call", ...input, id: "A".repeat(48) }, { action: "call", ...input, name: "" },
    { action: "call", ...input, name: "x".repeat(129) }, { action: "call", ...input, name: 123 },
    ...[null, [], "text", 123].map(args => ({ action: "call", ...input, arguments: args })),
  ])("rejects invalid input without any request: %j", async params => {
    const { transport, tool } = setup();
    expect(await tool.execute("invalid", params as never)).toMatchObject({ isError: true });
    expect(transport).not.toHaveBeenCalled();
  });

  it("defaults arguments and projects direct client calls", async () => {
    const { transport, client } = setup();
    transport.mockResolvedValueOnce(json({ content: [] }));
    const request = { ...input, arguments: undefined, extra: "not-forwarded" };
    await client.callRemoteMcp(request);
    expect(JSON.parse(String(transport.mock.calls[2][1]?.body))).toEqual({ ...input, arguments: {} });
    await expect(client.callRemoteMcp({ ...input, name: "" })).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("requires a signer instead of trusting a DID header", async () => {
    const transport = vi.fn<typeof fetch>();
    const client = new ImajinClient({ nodeUrl: "https://kernel.example.test", did, transport });
    expect(await createRemoteMcpTool(client).execute("unsigned", { action: "call", ...input })).toMatchObject({ isError: true });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(["network", "auth", "parser"])("does not echo private %s diagnostics", async stage => {
    const { transport, tool } = setup();
    if (stage === "auth") transport.mockReset().mockRejectedValueOnce(new Error("fake-private-marker"));
    if (stage === "network") transport.mockRejectedValueOnce(new Error("fake-private-marker"));
    if (stage === "parser") transport.mockResolvedValueOnce(new Response("<html>fake-private-marker</html>"));
    const result = await tool.execute("call", { action: "call", ...input });
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).not.toContain("fake-private-marker");
    expect(transport).toHaveBeenCalledTimes(stage === "auth" ? 1 : 3);
  });

  it("registers both host and per-agent allowlists", () => {
    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    expect(manifest.contracts.tools).toContain("imajin_remote_mcp");
    expect(AGENT_TOOL_NAMES).toContain("imajin_remote_mcp");
    expect(manifest.configSchema.properties.agents.additionalProperties.properties.tools.items.enum).toContain("imajin_remote_mcp");
  });
});

describe("remote MCP metadata", () => {
  it.each([null, {}, { connections: null }, { connections: {} }, { connections: [null] }])("rejects invalid envelope %j", body => {
    expect(() => remoteMcpConnections(body, did)).toThrow();
  });
  it.each([
    { id: "bad" }, { url: "http://mcp.example.test" }, { url: "not a url" }, { url: 123 },
    { url: "https://user:fake@mcp.example.test" }, { url: "https://mcp.example.test?token=fake" },
    { url: "https://mcp.example.test#fake" }, { phase: null }, { scopes: "read" }, { scopes: [1] },
    { readScope: null }, { approvedTools: null }, { approvedTools: [1] }, { tools: null },
    { tools: [null] }, { tools: [{ name: 1, readOnlyHint: true }] }, { tools: [{ name: "x", readOnlyHint: "true" }] },
  ])("rejects malformed metadata %j", override => {
    expect(() => remoteMcpConnections({ connections: [{ ...connection, ...override }] }, did)).toThrow();
  });
});
