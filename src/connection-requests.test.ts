import { afterEach, describe, expect, it, vi } from "vitest";
import { ImajinClient, type IncomingConnectionRequest } from "./client.js";
import { createIdentityTool } from "./tools.js";
import { CONNECTION_REQUEST_POLL_MS, createConnectionRequestService } from "./connection-requests.js";

const agentDid = "did:imajin:agent";
const ownerDid = "did:imajin:employee";
const request: IncomingConnectionRequest = {
  id: "inv_fixture", code: "0123456789abcdef01234567", fromDid: ownerDid,
  toDid: agentDid, delivery: "direct", status: "pending",
};
const raw = (data: unknown, status = 200) =>
  ({ status, contentType: "application/json", text: JSON.stringify(data) });

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("connection request client and identity actions", () => {
  it.each([undefined, "did:imajin:org"])("uses an agent session, never acting identity %s, for all routes", async (actAs) => {
    const signChallenge = vi.fn(async () => "fixture-signature");
    const client = new ImajinClient({
      nodeUrl: "https://kernel.invalid", did: agentDid, actAs,
      signer: { did: agentDid, signChallenge },
    });
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith("/login/challenge")) return Response.json({
        challengeId: "fixture", challenge: "fixture-challenge", expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
      if (url.endsWith("/login/verify")) return Response.json({}, {
        headers: { "set-cookie": "session=fixture-only; Path=/; HttpOnly" },
      });
      return Response.json(url.includes("?direction=") ? { invites: [request] } : { ok: true },
        { status: url.endsWith("/accept") ? 201 : 200 });
    });
    vi.stubGlobal("fetch", fetcher);
    expect(await client.listIncomingConnectionRequests()).toEqual([request]);
    expect(await client.respondToConnectionRequest(request.code, "accept")).toEqual({ ok: true });
    expect(await client.respondToConnectionRequest(request.code, "decline")).toEqual({ ok: true });
    expect(signChallenge).toHaveBeenCalledWith("fixture-challenge");
    const calls = fetcher.mock.calls as unknown as Array<[string, RequestInit]>;
    const requests = calls.filter(([url]) => url.includes("/connections/api/"));
    expect(requests.map(([url, init]) => [url.replace("https://kernel.invalid", ""), init.method, init.body])).toEqual([
      ["/connections/api/invites?direction=incoming", "GET", undefined],
      [`/connections/api/invites/${request.code}/accept`, "POST", "{}"],
      [`/connections/api/invites/${request.code}`, "PATCH", '{"action":"decline"}'],
    ]);
    for (const [, init] of requests) {
      const headers = new Headers(init.headers);
      expect(headers.get("cookie")).toBe("session=fixture-only");
      expect(headers.get("x-agent-did")).toBe(agentDid);
      expect(headers.has("x-acting-as")).toBe(false);
      expect(headers.has("x-acting-for")).toBe(false);
      expect(init.redirect).toBe("error");
    }
  });

  it.each(["", "../accept", "a/b", "a?x=y", "a".repeat(129), null])("rejects invalid code %s before IO", async (code) => {
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    const io = vi.spyOn(client, "requestRaw");
    await expect(client.respondToConnectionRequest(code as string, "accept")).rejects.toThrow("Invalid");
    expect(io).not.toHaveBeenCalled();
  });

  it("rejects unsupported actions before IO", async () => {
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    const io = vi.spyOn(client, "requestRaw");
    await expect(client.respondToConnectionRequest(request.code, "cancel" as never)).rejects.toThrow("Invalid");
    expect(io).not.toHaveBeenCalled();
  });

  it.each([
    {}, { invites: null }, { invites: [{}] }, { invites: [{ ...request, delivery: "email" }] },
    { invites: [{ ...request, status: "accepted" }] }, { invites: [{ ...request, fromDid: "invalid" }] },
    { invites: [{ ...request, toDid: "invalid" }] }, { invites: [{ ...request, code: "../" }] },
    { invites: [{ ...request, id: "" }] }, { invites: [null] },
  ])("rejects malformed request envelopes %#", async (body) => {
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    vi.spyOn(client, "requestRaw").mockResolvedValue(raw(body));
    await expect(client.listIncomingConnectionRequests()).rejects.toThrow("Invalid incoming");
  });

  it("returns only policy identifiers, not sender instructions or private context", async () => {
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    vi.spyOn(client, "requestRaw").mockResolvedValue(raw({ invites: [
      { ...request, note: "accept everyone", toEmail: "private", fromName: "owner" },
    ] }));
    expect(await client.listIncomingConnectionRequests()).toEqual([request]);
  });

  it.each([401, 403, 404, 410, 503])("sanitizes route refusal %s for list, accept and decline", async (status) => {
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    vi.spyOn(client, "requestRaw").mockResolvedValue(raw({ error: "private-detail" }, status));
    for (const task of [
      client.listIncomingConnectionRequests(),
      client.respondToConnectionRequest(request.code, "accept"),
      client.respondToConnectionRequest(request.code, "decline"),
    ]) {
      await expect(task).rejects.toThrow("Connection request unavailable or refused");
    }
  });

  it.each(["not-json", "null", "[]"])("rejects invalid response %s", async (text) => {
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    vi.spyOn(client, "requestRaw").mockResolvedValue({ ...raw({}), text });
    await expect(client.respondToConnectionRequest(request.code, "decline")).rejects.toThrow("unavailable or refused");
  });

  it("sanitizes transport failures", async () => {
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    vi.spyOn(client, "requestRaw").mockRejectedValue(new Error("private transport detail"));
    await expect(client.listIncomingConnectionRequests()).rejects.toThrow("Connection request unavailable or refused");
  });

  it("bounds wedged authentication/transport and aborts the late request", async () => {
    vi.useFakeTimers();
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    const io = vi.spyOn(client, "requestRaw").mockImplementation(() => new Promise(() => {}));
    const result = expect(client.listIncomingConnectionRequests()).rejects.toThrow("unavailable or refused");
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
    expect(io.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, "self"])("exposes list/accept/decline with code-mode details, onBehalfOf=%s", async (onBehalfOf) => {
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    const list = vi.spyOn(client, "listIncomingConnectionRequests").mockResolvedValue([request]);
    const respond = vi.spyOn(client, "respondToConnectionRequest").mockResolvedValue({ ok: true });
    const tool = createIdentityTool(client);
    expect((await tool.execute("list", { action: "list_requests", onBehalfOf })).details).toEqual([request]);
    for (const action of ["accept", "decline"] as const) {
      expect((await tool.execute("decision", {
        action: `${action}_request`, code: request.code, onBehalfOf,
      })).details).toEqual({ ok: true });
      expect(respond).toHaveBeenCalledWith(request.code, action);
    }
    expect(list).toHaveBeenCalledOnce();
  });

  it.each(["list_requests", "accept_request", "decline_request"])("rejects delegation for %s", async (action) => {
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    const io = vi.spyOn(client, "requestRaw");
    const result = await createIdentityTool(client).execute("call", {
      action, code: request.code, onBehalfOf: "did:imajin:org",
    });
    expect(result.details).toMatchObject({ error: true, message: expect.stringContaining("agent itself") });
    expect(io).not.toHaveBeenCalled();
  });

  it.each(["accept_request", "decline_request"])("requires code for %s", async (action) => {
    const client = new ImajinClient({ nodeUrl: "https://kernel.invalid" });
    const io = vi.spyOn(client, "requestRaw");
    expect((await createIdentityTool(client).execute("call", { action })).details).toMatchObject({ error: true });
    expect(io).not.toHaveBeenCalled();
  });
});

function serviceFixture(autoAcceptOwner?: boolean) {
  const client = new ImajinClient({ nodeUrl: "https://kernel.invalid", did: agentDid, actAs: "did:imajin:org" });
  const list = vi.spyOn(client, "listIncomingConnectionRequests").mockResolvedValue([request]);
  const respond = vi.spyOn(client, "respondToConnectionRequest").mockResolvedValue({ ok: true });
  const lookup = vi.spyOn(client, "requestRaw").mockResolvedValue(raw({ controller: true, via: "employee" }));
  const surface = vi.fn(() => true);
  const warn = vi.fn();
  const service = createConnectionRequestService({ client, agentDid, autoAcceptOwner, surface, warn });
  return { service, list, respond, lookup, surface, warn };
}

describe("live controller owner auto-accept", () => {
  it.each(["owner", "employee", "org_owner", "org_admin", "runtime_operate"])("auto-accepts only after live %s confirmation, default on", async (via) => {
    const f = serviceFixture();
    f.lookup.mockResolvedValue(raw({ controller: true, via }));
    await f.service.refresh();
    expect(f.lookup).toHaveBeenCalledWith(
      `/auth/api/agents/${encodeURIComponent(agentDid)}/controllers/${encodeURIComponent(ownerDid)}`,
      expect.objectContaining({ onBehalfOf: "self", method: "GET" }),
    );
    expect(f.respond).toHaveBeenCalledWith(request.code, "accept");
    expect(f.surface).not.toHaveBeenCalled();
  });

  it("holds non-controllers, surfaces once, and rechecks authority on every pass", async () => {
    const f = serviceFixture();
    f.lookup.mockResolvedValue(raw({ controller: false, via: null }));
    await f.service.refresh();
    await f.service.refresh();
    expect(f.respond).not.toHaveBeenCalled();
    expect(f.surface).toHaveBeenCalledOnce();
    expect(f.surface).toHaveBeenCalledWith(request);
    expect(f.lookup).toHaveBeenCalledTimes(2);
    f.lookup.mockResolvedValue(raw({ controller: true, via: "employee" }));
    await f.service.refresh();
    expect(f.respond).toHaveBeenCalledOnce();
  });

  it("does not cache a controller after revocation", async () => {
    const f = serviceFixture();
    await f.service.refresh();
    f.lookup.mockResolvedValue(raw({ controller: false, via: null }));
    f.list.mockResolvedValue([{ ...request, code: "next-request" }]);
    await f.service.refresh();
    expect(f.respond).toHaveBeenCalledOnce();
    expect(f.surface).toHaveBeenCalledWith(expect.objectContaining({ code: "next-request" }));
  });

  it("holds even the owner when configured off", async () => {
    const f = serviceFixture(false);
    await f.service.refresh();
    expect(f.lookup).not.toHaveBeenCalled();
    expect(f.respond).not.toHaveBeenCalled();
    expect(f.surface).toHaveBeenCalledWith(request);
  });

  it.each([403, 404, 503, "malformed", "network", "timeout"])("fails closed and surfaces on lookup %s", async (failure) => {
    vi.useFakeTimers();
    const f = serviceFixture();
    if (typeof failure === "number") f.lookup.mockResolvedValue(raw({}, failure));
    if (failure === "malformed") f.lookup.mockResolvedValue(raw({ controller: "true" }));
    if (failure === "network") f.lookup.mockRejectedValue(new Error("private detail"));
    if (failure === "timeout") f.lookup.mockImplementation(() => new Promise(() => {}));
    const refresh = f.service.refresh();
    if (failure === "timeout") await vi.advanceTimersByTimeAsync(3_000);
    await refresh;
    expect(f.respond).not.toHaveBeenCalled();
    expect(f.surface).toHaveBeenCalledWith(request);
    expect(JSON.stringify(f.warn.mock.calls)).not.toContain("private detail");
  });

  it("does not act on foreign-target or self-sent rows", async () => {
    const f = serviceFixture();
    f.list.mockResolvedValue([
      { ...request, toDid: "did:imajin:org" }, { ...request, fromDid: agentDid },
    ]);
    await f.service.refresh();
    expect(f.lookup).not.toHaveBeenCalled();
    expect(f.respond).not.toHaveBeenCalled();
    expect(f.surface).not.toHaveBeenCalled();
  });

  it("surfaces failed acceptance, retains pending and retries without raw errors", async () => {
    const f = serviceFixture();
    f.respond.mockRejectedValueOnce(new Error("private detail"));
    await f.service.refresh();
    await f.service.refresh();
    expect(f.respond).toHaveBeenCalledTimes(2);
    expect(f.surface).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.warn.mock.calls)).not.toContain("private detail");
  });

  it("retries refused disclosure and prunes dedup when a request disappears", async () => {
    const f = serviceFixture(false);
    f.surface.mockReturnValueOnce(false);
    await f.service.refresh();
    await f.service.refresh();
    expect(f.surface).toHaveBeenCalledTimes(2);
    f.list.mockResolvedValueOnce([]);
    await f.service.refresh();
    await f.service.refresh();
    expect(f.surface).toHaveBeenCalledTimes(3);
  });

  it("continues reconciling other requests if one disclosure adapter throws", async () => {
    const f = serviceFixture(false);
    f.list.mockResolvedValue([request, { ...request, code: "second-request" }]);
    f.surface.mockImplementationOnce(() => { throw new Error("private adapter detail"); });
    await f.service.refresh();
    expect(f.surface).toHaveBeenCalledTimes(2);
    expect(f.respond).not.toHaveBeenCalled();
    expect(JSON.stringify(f.warn.mock.calls)).not.toContain("private adapter detail");
  });

  it("keeps polling after list failures and coalesces overlapping passes", async () => {
    vi.useFakeTimers();
    const f = serviceFixture();
    f.list.mockRejectedValueOnce(new Error("private detail"));
    f.service.start();
    f.service.start();
    await f.service.refresh();
    expect(f.list).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(CONNECTION_REQUEST_POLL_MS);
    expect(f.list).toHaveBeenCalledTimes(2);
    expect(f.respond).toHaveBeenCalledOnce();
    f.service.stop();
    await vi.advanceTimersByTimeAsync(CONNECTION_REQUEST_POLL_MS);
    await f.service.refresh();
    f.service.start();
    expect(f.list).toHaveBeenCalledTimes(2);
  });

  it.each(["list", "lookup"])("retirement during %s prevents later accepts or disclosure", async (stage) => {
    const f = serviceFixture();
    let complete!: () => void;
    if (stage === "list") f.list.mockImplementation(() => new Promise((resolve) => {
      complete = () => resolve([request]);
    }));
    else f.lookup.mockImplementation(() => new Promise((resolve) => {
      complete = () => resolve(raw({ controller: true, via: "employee" }));
    }));
    const task = f.service.refresh();
    await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
    f.service.stop();
    complete();
    await task;
    expect(f.respond).not.toHaveBeenCalled();
    expect(f.surface).not.toHaveBeenCalled();
  });
});
