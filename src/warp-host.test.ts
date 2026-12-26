import { afterEach, describe, expect, it, vi } from "vitest";
import { ImajinClient, type WarpAgentRun } from "./client.js";
import { createWarpTool } from "./tools.js";

const BASE_URL = "https://test.imajin.ai";
const HOST = "imajin-ml";
const RUN: WarpAgentRun = {
  runId: "worker-run", state: "QUEUED", sessionLink: null, title: null, configName: "owner-jin",
};

function tool() {
  return createWarpTool(new ImajinClient({
    nodeUrl: BASE_URL, did: "did:imajin:agent", actAs: "did:imajin:org",
  }));
}

function respond(body: unknown = RUN, status = 201) {
  const fetch = vi.fn().mockImplementation(async () =>
    new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe("imajin_warp self-hosted worker dispatch (#257)", () => {
  it("advertises an optional string host without a default", () => {
    const warp = tool();
    expect(warp.parameters.properties).toHaveProperty("host", {
      type: "string", description: expect.stringContaining("self-hosted worker"),
    });
    expect(warp.parameters.required).not.toContain("host");
    expect(warp.description).toContain("host");
  });

  it.each([{}, { host: undefined }])("keeps minimal omitted-host request bytes unchanged (%j)", async (optional) => {
    const fetch = respond();
    await tool().execute("dispatch", { action: "dispatch", prompt: "go", ...optional });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].body).toBe('{"prompt":"go"}');
  });

  it("keeps every existing optional field's omitted-host request bytes unchanged", async () => {
    const fetch = respond();
    await tool().execute("dispatch", {
      action: "dispatch", prompt: "go", title: "title", name: "owner-jin",
      modelId: "model", basePrompt: "base", environmentId: "env",
      conversationId: "conversation", parentRunId: "parent", skillSpec: "owner/repo:skill",
      mcpServers: { example: { url: "https://mcp.example.test" } },
      attachImajinMcp: false, computerUseEnabled: false,
    });
    expect(fetch.mock.calls[0][1].body).toBe(
      '{"prompt":"go","title":"title","name":"owner-jin","modelId":"model","basePrompt":"base",' +
      '"environmentId":"env","conversationId":"conversation","parentRunId":"parent",' +
      '"skillSpec":"owner/repo:skill","mcpServers":{"example":{"url":"https://mcp.example.test"}},' +
      '"attachImajinMcp":false,"computerUseEnabled":false}',
    );
  });

  it.each([HOST, "Worker_EXACT-01", " worker ", ""])("forwards host %j unchanged for kernel validation", async (host) => {
    const fetch = respond();
    const result = await tool().execute("dispatch", {
      action: "dispatch", prompt: "go", host, environmentId: "env",
    });
    expect(result.details).toEqual(RUN);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(`${BASE_URL}/warp/api/dispatch`, expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ prompt: "go", environmentId: "env", host }),
      headers: expect.objectContaining({ "X-Acting-As": "did:imajin:org" }),
    }));
  });

  it.each([
    [400, "invalid_host", " worker ", undefined],
    [403, "warp_host_forbidden", "unknown-worker", undefined],
    [403, "warp_host_forbidden", "foreign-worker", undefined],
    [403, "warp_host_forbidden", HOST, "self"],
    [403, "acting_identity_denied", HOST, "did:imajin:other-org"],
    [401, "unauthorized", HOST, undefined],
    [409, "warp_key_not_sealed", HOST, undefined],
    [422, "worker_unavailable", HOST, undefined],
    [429, "rate_limited", HOST, undefined],
  ] as const)("surfaces %s %s for host %j (%s) without retry or fallback", async (
    status, error, host, onBehalfOf,
  ) => {
    const body = { error };
    const fetch = respond(body, status);
    const result = await tool().execute("dispatch", {
      action: "dispatch", prompt: "go", host, onBehalfOf,
    });
    const message = `Imajin API ${status}: ${JSON.stringify(body)}`;
    expect(result.details).toEqual({ error: true, message });
    expect(result.content[0].text).toBe(`Error: ${message}`);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(`${BASE_URL}/warp/api/dispatch`);
    expect(fetch.mock.calls[0][1].body).toBe(JSON.stringify({ prompt: "go", host }));
    const headers = new Headers(fetch.mock.calls[0][1].headers);
    expect(headers.get("X-Agent-DID")).toBe("did:imajin:agent");
    expect(headers.get("X-Acting-As")).toBe(
      onBehalfOf === "self" ? null : onBehalfOf ?? "did:imajin:org",
    );
  });

  describe.each(["get_run", "list_runs"] as const)("%s output", (action) => {
    describe.each([false, true])("compact=%s", (compact) => {
      it.each([HOST, null, undefined])("retains kernel host %j in text and structured output", async (host) => {
        const run: WarpAgentRun = { ...RUN, ...(host === undefined ? {} : { host }) };
        const fetch = respond(action === "get_run"
          ? run : { runs: [run], hasNextPage: false, nextCursor: null }, 200);
        const result = await tool().execute("read", { action, compact, runId: RUN.runId });
        const text = JSON.parse(result.content[0].text);
        expect(result.details).toEqual(text);
        const output = action === "get_run" ? text : text.runs[0];
        if (host === undefined) expect(output).not.toHaveProperty("host");
        else expect(output.host).toBe(host);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0][0]).toBe(
          `${BASE_URL}/warp/api/runs${action === "get_run" ? `/${RUN.runId}` : ""}`,
        );
      });
    });
  });
});
