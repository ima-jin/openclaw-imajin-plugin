import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionSendError, directConnectionInput, ImajinClient } from "./client.js";
import {
  CONNECTION_APPROVAL_TTL_MS, ConnectionSendLimiter, createConnectionSendApprovals,
  validConnectionRequestLimits,
} from "./connection-send.js";
import { createIdentityTool } from "./tools.js";
import type { ApprovalSourceRequest } from "./sources/types.js";
import { validAgentConfig } from "./agent-identities.js";
import { readFile } from "node:fs/promises";

const agentDid = "did:imajin:agent";
const input = { recipient: "ryan-artifact-jin", note: "Connect our agents" };
const raw = (status: number, text = '{"invite":{"id":"inv_fixture"}}') =>
  ({ status, contentType: "application/json", text });
const services: ReturnType<typeof createConnectionSendApprovals>[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

function client(actAs?: string) {
  return new ImajinClient({
    nodeUrl: "https://kernel.invalid", did: agentDid, actAs,
    signer: { did: agentDid, signChallenge: vi.fn(async () => "fixture-signature") },
  });
}

describe("direct send transport", () => {
  it.each([undefined, "did:imajin:person", "did:imajin:org"])(
    "authenticates as its own DID, suppressing acting context %s for DID and exact-handle sends", async (actAs) => {
      const c = client(actAs);
      const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.endsWith("/challenge")) return Response.json({
          challengeId: "fixture", challenge: "fixture", expiresAt: new Date(Date.now() + 300_000).toISOString(),
        });
        if (url.endsWith("/verify")) return Response.json({}, { headers: { "set-cookie": "session=fixture" } });
        return Response.json({ invite: { id: "inv_fixture" } }, { status: 201 });
      });
      vi.stubGlobal("fetch", fetcher);
      for (const recipient of ["did:imajin:recipient", "@Ryan-Artifact-Jin"]) {
        await c.sendDirectConnectionRequest({ recipient }, agentDid);
      }
      expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toEqual({ did: agentDid });
      const sends = fetcher.mock.calls.filter(([url]) => url.includes("/connections/"));
      expect(sends).toHaveLength(2);
      for (const [url, init] of sends) {
        expect(url).toBe("https://kernel.invalid/connections/api/invites");
        expect(init).toMatchObject({ method: "POST", redirect: "error", signal: expect.any(AbortSignal) });
        const headers = new Headers(init!.headers);
        expect(headers.get("cookie")).toBe("session=fixture");
        expect(headers.get("x-agent-did")).toBe(agentDid);
        for (const name of ["x-acting-as", "x-acting-for", "actAs"]) expect(headers.has(name)).toBe(false);
      }
      expect(sends.map(([, init]) => JSON.parse(init!.body as string))).toEqual([
        { delivery: "direct", toDid: "did:imajin:recipient" },
        { delivery: "direct", handle: "@Ryan-Artifact-Jin" },
      ]);
    },
  );

  it("projects only the approved direct-delivery fields, including note", async () => {
    const c = client("did:imajin:owner");
    const io = vi.spyOn(c, "requestRaw").mockResolvedValue(raw(201));
    await c.sendDirectConnectionRequest({ ...input, toEmail: "unused", actAs: "unused" } as typeof input, agentDid);
    expect(io).toHaveBeenCalledWith("/connections/api/invites", expect.objectContaining({
      method: "POST", onBehalfOf: "self", body: { delivery: "direct", handle: input.recipient, note: input.note },
    }));
  });

  it.each(["missing signer", "owner client", "wrong expected DID"])("refuses %s locally", async (fault) => {
    const c = fault === "missing signer" ? new ImajinClient({ nodeUrl: "https://kernel.invalid", did: agentDid })
      : fault === "owner client" ? new ImajinClient({
        nodeUrl: "https://kernel.invalid", did: "did:imajin:owner",
        signer: { did: "did:imajin:owner", signChallenge: vi.fn() },
      }) : client();
    const io = vi.spyOn(c, "requestRaw");
    await expect(c.sendDirectConnectionRequest(input, fault === "wrong expected DID" ? "invalid" : agentDid))
      .rejects.toThrow("cannot send as the owner");
    expect(io).not.toHaveBeenCalled();
  });

  it.each([
    [401, "authentication refused"], [403, "forbidden"], [429, "throttled by kernel"],
    [409, "conflict"], [404, "not found"], [503, "unavailable or refused"],
  ])("maps kernel %s without retry or response values", async (status, message) => {
    const c = client();
    const io = vi.spyOn(c, "requestRaw").mockResolvedValue(raw(status as number, '{"error":"private-detail"}'));
    const outcome = c.sendDirectConnectionRequest(input, agentDid);
    await expect(outcome).rejects.toThrow(message as string);
    await expect(outcome).rejects.not.toThrow("private-detail");
    expect(io).toHaveBeenCalledOnce();
  });

  it.each(["null", "[]", "not-json"])("sanitizes malformed success %s", async (text) => {
    const c = client();
    vi.spyOn(c, "requestRaw").mockResolvedValue(raw(201, text));
    await expect(c.sendDirectConnectionRequest(input, agentDid)).rejects.toThrow("unavailable or refused");
  });

  it("sanitizes transport errors and bounds hung authentication without a retry", async () => {
    vi.useFakeTimers();
    const c = client();
    const io = vi.spyOn(c, "requestRaw").mockRejectedValueOnce(new Error("private-detail"))
      .mockImplementation(() => new Promise(() => {}));
    await expect(c.sendDirectConnectionRequest(input, agentDid)).rejects.toThrow("unavailable or refused");
    const outcome = expect(c.sendDirectConnectionRequest(input, agentDid)).rejects.toThrow("unavailable or refused");
    await vi.advanceTimersByTimeAsync(10_000);
    await outcome;
    expect(io).toHaveBeenCalledTimes(2);
    expect(io.mock.calls[1][1]?.signal?.aborted).toBe(true);
  });
});

describe("input, tool and config contracts", () => {
  it.each([undefined, "", "Ryan Artifact", "person@example.invalid", "../invites", "did:other:recipient", "@@name", "a".repeat(31)])(
    "rejects non-exact or invalid selector %s", (recipient) => {
      expect(() => directConnectionInput(recipient)).toThrow(ConnectionSendError);
    },
  );
  it.each([null, 42, "x".repeat(281)])("rejects invalid note %#", (note) => {
    expect(() => directConnectionInput(input.recipient, note)).toThrow("280");
  });
  it("preserves the exact note and accepts bounded selectors", () => {
    expect(directConnectionInput(" @Ryan-Artifact-Jin ", "x".repeat(280))).toEqual({
      recipient: "@Ryan-Artifact-Jin", note: "x".repeat(280),
    });
  });
  it("requires an installed approval callback; an omitted bridge cannot send", async () => {
    const c = client();
    const io = vi.spyOn(c, "requestRaw");
    expect((await createIdentityTool(c).execute("call", { action: "request_connection", ...input })).details)
      .toMatchObject({ error: true, message: expect.stringContaining("approval bridge") });
    expect(io).not.toHaveBeenCalled();
  });
  it.each([{ onBehalfOf: "did:imajin:owner" }, { onBehalfOf: "did:imajin:org" }, { agentId: "other" }])(
    "refuses owner/other-agent overrides %# before requesting approval", async (override) => {
      const send = vi.fn();
      const result = await createIdentityTool(client(), undefined, send).execute("call", {
        action: "request_connection", ...input, ...override,
      });
      expect(result.details).toMatchObject({ error: true, message: expect.stringContaining("never the owner") });
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each([undefined, "self"])("returns structured details using onBehalfOf=%s", async (onBehalfOf) => {
    const send = vi.fn(async () => ({ invite: { id: "inv_fixture" } }));
    const result = await createIdentityTool(client(), undefined, send).execute("call", {
      action: "request_connection", ...input, onBehalfOf,
    });
    expect(send).toHaveBeenCalledWith(input);
    expect(result.details).toEqual({ invite: { id: "inv_fixture" } });
    expect(JSON.parse(result.content[0].text)).toEqual(result.details);
  });
  it("does not echo unexpected callback errors", async () => {
    const tool = createIdentityTool(client(), undefined, async () => { throw new Error("private-detail"); });
    expect((await tool.execute("call", { action: "request_connection", ...input })).details)
      .toEqual({ error: true, message: "Connection request unavailable" });
  });
  it.each([null, [], { perHour: -1 }, { perDay: 1.5 }, { perHour: NaN }, { perDay: Infinity }, { bypass: true }])(
    "fails closed for invalid limits %#", (limits) => {
      expect(validConnectionRequestLimits(limits)).toBe(false);
      expect(() => new ConnectionSendLimiter().check(agentDid, limits as never)).toThrow("local rate limit");
      expect(validAgentConfig("agent", {
        did: agentDid, keypair: { source: "store", provider: "sealed", id: "agent" }, connectionRequests: limits,
      })).toBe(false);
    },
  );
  it("publishes the default limits in the per-agent schema and accepts valid config", async () => {
    const manifest = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    expect(manifest.configSchema.properties.agents.additionalProperties.properties.connectionRequests.properties)
      .toMatchObject({ perHour: { default: 5 }, perDay: { default: 20 } });
    expect(validAgentConfig("agent", {
      did: agentDid, keypair: { source: "store", provider: "sealed", id: "agent" },
      connectionRequests: { perHour: 2, perDay: 10 },
    })).toBe(true);
  });
});

function approvals() {
  let time = Date.now();
  const service = createConnectionSendApprovals(() => time);
  services.push(service);
  const cards: ApprovalSourceRequest[] = [];
  const unsubscribe = service.source.subscribe((card) => cards.push(card));
  const send = vi.fn(async () => ({ invite: { id: "inv_fixture" } }));
  const assertCurrent = vi.fn();
  const request = (overrides = {}) => service.request({ agentDid, input, send, assertCurrent, ...overrides });
  const decide = (card = cards.at(-1)!, decision: "approve" | "reject" = "approve", revision = card.sourceRevision) =>
    service.source.resolve(card.proposalId, decision, revision);
  return { service, cards, send, assertCurrent, request, decide, unsubscribe, advance: (ms: number) => { time += ms; } };
}

describe("one-shot connection approvals", () => {
  it("shows sender, recipient and note and never sends before the exact approval", async () => {
    const h = approvals();
    const result = h.request({ sessionKey: "agent:agent:main" });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.cards[0]).toMatchObject({
      kind: "connection-send:once", detail: { agentDid, recipient: input.recipient, note: input.note },
      owner: { sessionKey: "agent:agent:main" },
    });
    await Promise.all([h.decide(), h.decide()]);
    expect(await result).toEqual({ invite: { id: "inv_fixture" } });
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.send).toHaveBeenCalledWith(input);
    expect(await h.service.source.list()).toEqual([]);
    expect(await h.service.source.getCurrent(h.cards[0].proposalId)).toBeNull();
    const second = h.request();
    expect(h.cards[1].proposalId).not.toBe(h.cards[0].proposalId);
    expect(h.send).toHaveBeenCalledOnce();
    await h.decide(h.cards[1], "reject");
    await expect(second).rejects.toThrow("fresh approval");
  });
  it.each(["denied", "expired", "timer", "wrong revision", "stopped", "unsubscribed", "identity changed"])(
    "sends nothing when %s", async (fault) => {
      vi.useFakeTimers();
      const h = approvals();
      const result = h.request().catch((error) => error);
      if (fault === "denied") await h.decide(h.cards[0], "reject");
      if (fault === "wrong revision") await h.decide(h.cards[0], "approve", "different");
      if (fault === "expired") { h.advance(CONNECTION_APPROVAL_TTL_MS); await h.decide(); }
      if (fault === "timer") await vi.advanceTimersByTimeAsync(CONNECTION_APPROVAL_TTL_MS);
      if (fault === "stopped") h.service.dispose();
      if (fault === "unsubscribed") h.unsubscribe();
      if (fault === "identity changed") {
        h.assertCurrent.mockImplementation(() => { throw new Error("private-detail"); });
        expect(await h.service.source.getCurrent(h.cards[0].proposalId)).toMatchObject({ pending: false });
      }
      expect(await result).toBeInstanceOf(ConnectionSendError);
      await h.decide();
      expect(h.send).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it("fails closed without a subscriber and after disposal", async () => {
    const h = approvals();
    h.unsubscribe();
    await expect(h.request()).rejects.toThrow("fresh approval");
    h.service.dispose();
    await expect(h.request()).rejects.toThrow("fresh approval");
    expect(h.send).not.toHaveBeenCalled();
  });
  it("pins caller input and published card copies against mutation", async () => {
    const h = approvals();
    const mutable = { ...input };
    const result = h.request({ input: mutable });
    mutable.recipient = "different-handle";
    h.cards[0].detail!.note = "different note";
    const [staged] = await h.service.source.list();
    staged.detail!.recipient = "different";
    expect((await h.service.source.getCurrent(staged.proposalId))?.detail).toMatchObject(input);
    await h.decide();
    await result;
    expect(h.send).toHaveBeenCalledWith(input);
  });
  it("counts failed approved attempts conservatively but not denied approvals", async () => {
    const h = approvals();
    const limits = { perHour: 1, perDay: 1 };
    const denied = h.request({ limits }).catch((error) => error);
    await h.decide(h.cards[0], "reject");
    await denied;
    h.send.mockRejectedValueOnce(new ConnectionSendError("Connection request throttled by kernel (429)"));
    const failed = h.request({ limits }).catch((error) => error);
    await h.decide();
    expect((await failed).message).toContain("429");
    await expect(h.request({ limits })).rejects.toThrow("local rate limit");
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.cards).toHaveLength(2);
  });
  it("rechecks quota for concurrent approved cards and isolates agent DIDs", async () => {
    const h = approvals();
    const limits = { perHour: 1 };
    const first = h.request({ limits });
    const second = h.request({ limits }).catch((error) => error);
    await Promise.all([h.decide(h.cards[0]), h.decide(h.cards[1])]);
    await first;
    expect((await second).message).toBe("Connection request refused by local rate limit");
    await expect(h.request({ limits })).rejects.toThrow("local rate limit");
    expect(h.cards).toHaveLength(2); // no approval publish/kernel call when already limited
    const other = h.request({ agentDid: "did:imajin:other", limits });
    await h.decide();
    await other;
    expect(h.send).toHaveBeenCalledTimes(2);
  });
});

describe("rolling local limits", () => {
  it("defaults to five per hour with exact boundary expiry", () => {
    const limiter = new ConnectionSendLimiter();
    for (let i = 0; i < 5; i++) limiter.consume(agentDid, {}, 0);
    expect(() => limiter.consume(agentDid, {}, 3_599_999)).toThrow("local rate limit");
    expect(() => limiter.consume(agentDid, {}, 3_600_000)).not.toThrow();
  });
  it("defaults to twenty per day across hour windows and releases at 24 hours", () => {
    const limiter = new ConnectionSendLimiter();
    for (let hour = 0; hour < 4; hour++) {
      for (let i = 0; i < 5; i++) limiter.consume(agentDid, {}, hour * 3_600_000);
    }
    expect(() => limiter.consume(agentDid, {}, 86_399_999)).toThrow("local rate limit");
    expect(() => limiter.consume(agentDid, {}, 86_400_000)).not.toThrow();
  });
  it.each([{ perHour: 0 }, { perDay: 0 }])("supports zero to disable sends: %j", (limits) => {
    expect(() => new ConnectionSendLimiter().consume(agentDid, limits)).toThrow("local rate limit");
  });
  it("supports custom hour/day limits independently", () => {
    const limiter = new ConnectionSendLimiter();
    const limits = { perHour: 1, perDay: 2 };
    limiter.consume(agentDid, limits, 0);
    expect(() => limiter.consume(agentDid, limits, 1)).toThrow("local rate limit");
    limiter.consume(agentDid, limits, 3_600_000);
    expect(() => limiter.consume(agentDid, limits, 7_200_000)).toThrow("local rate limit");
  });
});
