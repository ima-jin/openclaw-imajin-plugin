import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ImajinClient } from "../client.js";
import { listGrantsMine, fetchGrantValue, ackGrant, validateAckInput, VaultError } from "./kernel-contract.js";

const KNOWN_SECRET = "ghp_super-secret-runner-registration-token-do-not-leak";

function makeMockClient(): ImajinClient {
  return { requestRaw: vi.fn() } as unknown as ImajinClient;
}

describe("listGrantsMine", () => {
  let client: ReturnType<typeof makeMockClient>;

  beforeEach(() => {
    client = makeMockClient();
  });

  it("GETs /api/vault/delegation/grants with no query params and returns grants verbatim", async () => {
    const grants = [
      {
        grantId: "vdg_1",
        subject: "did:imajin:owner",
        field: "gha-runner-token",
        purpose: "gha-runner-registration",
        oneTime: true,
        status: "active",
        expiresAt: null,
        consumedAt: null,
        createdAt: "2025-12-31T00:00:00Z",
      },
    ];
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 200,
      contentType: "application/json",
      text: JSON.stringify({ grants }),
    });
    const result = await listGrantsMine(client);
    expect(result).toEqual(grants);
    const [path, opts] = vi.mocked(client.requestRaw).mock.calls[0];
    expect(path).toBe("/api/vault/delegation/grants");
    expect(opts).toEqual({ onBehalfOf: undefined });
  });

  it("includes a purpose filter when provided, and no other params", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 200,
      contentType: "application/json",
      text: JSON.stringify({ grants: [] }),
    });
    await listGrantsMine(client, { purpose: "gha-runner-registration" });
    const [path] = vi.mocked(client.requestRaw).mock.calls[0];
    expect(path).toBe("/api/vault/delegation/grants?purpose=gha-runner-registration");
  });

  it("returns an empty array when grants is missing or malformed", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 200,
      contentType: "application/json",
      text: "not json",
    });
    expect(await listGrantsMine(client)).toEqual([]);
  });

  it("throws vault_request_failed on a non-2xx status", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 500,
      contentType: "text/plain",
      text: "internal error, secret was: " + KNOWN_SECRET,
    });
    let caught: unknown;
    try {
      await listGrantsMine(client);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(VaultError);
    expect((caught as VaultError).code).toBe("vault_request_failed");
    expect((caught as VaultError).message).not.toContain(KNOWN_SECRET);
  });
});

describe("fetchGrantValue", () => {
  let client: ReturnType<typeof makeMockClient>;

  beforeEach(() => {
    client = makeMockClient();
  });

  it("POSTs to /api/vault/delegation/grants/{grantId}/fetch and returns the value + metadata", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 200,
      contentType: "application/json",
      text: JSON.stringify({
        ok: true,
        field: "gha-runner-token",
        value: KNOWN_SECRET,
        purpose: "gha-runner-registration",
        oneTime: true,
        expiresAt: "2026-01-01T00:00:00Z",
      }),
    });
    const result = await fetchGrantValue(client, "vdg_1");
    expect(result).toEqual({
      value: KNOWN_SECRET,
      field: "gha-runner-token",
      purpose: "gha-runner-registration",
      oneTime: true,
      expiresAt: "2026-01-01T00:00:00Z",
    });
    const [path, opts] = vi.mocked(client.requestRaw).mock.calls[0];
    expect(path).toBe("/api/vault/delegation/grants/vdg_1/fetch");
    expect(opts).toMatchObject({ method: "POST" });
  });

  it("passes a null expiresAt straight through (no expiry on the grant) instead of fabricating one", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 200,
      contentType: "application/json",
      text: JSON.stringify({ ok: true, field: "F", value: "v", purpose: null, oneTime: false, expiresAt: null }),
    });
    const result = await fetchGrantValue(client, "vdg_1");
    expect(result.expiresAt).toBeNull();
    expect(result.purpose).toBeNull();
  });

  it("URL-encodes the grantId", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 200,
      contentType: "application/json",
      text: JSON.stringify({ ok: true, field: "F", value: "v", purpose: null, oneTime: false, expiresAt: null }),
    });
    await fetchGrantValue(client, "g/1");
    const [path] = vi.mocked(client.requestRaw).mock.calls[0];
    expect(path).toBe("/api/vault/delegation/grants/g%2F1/fetch");
  });

  it("maps 404 to grant_not_found (covers both unknown grantId and a grant belonging to another agent)", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 404,
      contentType: "text/plain",
      text: `not found, would-be value: ${KNOWN_SECRET}`,
    });
    let caught: unknown;
    try {
      await fetchGrantValue(client, "vdg_1");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(VaultError);
    expect((caught as VaultError).code).toBe("grant_not_found");
    expect((caught as VaultError).message).not.toContain(KNOWN_SECRET);
  });

  it("maps 403 to grant_not_active (inactive/expired/revoked)", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({ status: 403, contentType: "", text: "" });
    await expect(fetchGrantValue(client, "vdg_1")).rejects.toMatchObject({ code: "grant_not_active" });
  });

  it("preserves the kernel's fixed revoked code without exposing any response fields", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 403,
      contentType: "application/json",
      text: JSON.stringify({ error: "This grant has been revoked", code: "grant_revoked", value: KNOWN_SECRET }),
    });
    await expect(fetchGrantValue(client, "vdg_1")).rejects.toMatchObject({
      name: "VaultError",
      code: "grant_revoked",
      message: "Grant has been revoked.",
    });
  });

  it.each([
    "",
    "{",
    "null",
    "false",
    "42",
    '"grant_revoked"',
    "[]",
    '[{"code":"grant_revoked"}]',
    "{}",
    '{"error":"grant_revoked"}',
    '{"nested":{"code":"grant_revoked"}}',
    '{"code":null}',
    '{"code":403}',
    '{"code":["grant_revoked"]}',
    '{"code":{"code":"grant_revoked"}}',
    '{"code":"GRANT_REVOKED"}',
    '{"code":"grant_revoked "}',
    JSON.stringify({ code: "unknown", error: KNOWN_SECRET }),
  ])("falls back safely for unrecognized 403 body %#", async (text) => {
    vi.mocked(client.requestRaw).mockResolvedValue({ status: 403, contentType: "", text });
    await expect(fetchGrantValue(client, "vdg_1")).rejects.toMatchObject({
      name: "VaultError",
      code: "grant_not_active",
      message: "Grant is inactive, expired, or revoked.",
    });
  });

  it.each(["x", "é"])("accepts exactly 4096 UTF-8 bytes with %s padding, rejects one byte more without parsing", async (padding) => {
    const base = JSON.stringify({ code: "grant_revoked", padding: "" });
    const remainingBytes = 4096 - Buffer.byteLength(base);
    const text = JSON.stringify({
      code: "grant_revoked",
      padding: padding.repeat(Math.floor(remainingBytes / Buffer.byteLength(padding))) + " ".repeat(remainingBytes % Buffer.byteLength(padding)),
    });
    expect(Buffer.byteLength(text)).toBe(4096);
    vi.mocked(client.requestRaw).mockResolvedValue({ status: 403, contentType: "", text });
    await expect(fetchGrantValue(client, "vdg_1")).rejects.toMatchObject({ code: "grant_revoked" });

    vi.mocked(client.requestRaw).mockResolvedValue({ status: 403, contentType: "", text: text + " " });
    const parse = vi.spyOn(JSON, "parse");
    try {
      await expect(fetchGrantValue(client, "vdg_1")).rejects.toMatchObject({ code: "grant_not_active" });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it.each([
    [401, "vault_request_failed", "Vault fetch request failed (401)."],
    [404, "grant_not_found", "Grant not found or not issued to this agent."],
    [410, "grant_already_consumed", "One-time grant has already been consumed."],
    [500, "vault_request_failed", "Vault fetch request failed (500)."],
  ])("does not trust a revoked code on HTTP %i", async (status, code, message) => {
    vi.mocked(client.requestRaw).mockResolvedValue({
      status,
      contentType: "application/json",
      text: JSON.stringify({ code: "grant_revoked", error: KNOWN_SECRET }),
    });
    await expect(fetchGrantValue(client, "vdg_1")).rejects.toMatchObject({ code, message });
  });

  it("does not change list or ack 403 mappings even with a revoked code", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 403,
      contentType: "application/json",
      text: JSON.stringify({ code: "grant_revoked" }),
    });
    await expect(listGrantsMine(client)).rejects.toMatchObject({ code: "grant_not_active" });
    await expect(ackGrant(client, "vdg_1", { outcome: "used" })).rejects.toMatchObject({ code: "grant_not_active" });
  });

  it("maps 410 to grant_already_consumed", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({ status: 410, contentType: "", text: "" });
    await expect(fetchGrantValue(client, "vdg_1")).rejects.toMatchObject({ code: "grant_already_consumed" });
  });

  it("redacts an upstream 500 error message (never includes the response body)", async () => {
    const upstreamBody = `<html>internal server crash, dump: ${KNOWN_SECRET}</html>`;
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 500,
      contentType: "text/html",
      text: upstreamBody,
    });
    let caught: unknown;
    try {
      await fetchGrantValue(client, "vdg_1");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(VaultError);
    expect((caught as VaultError).code).toBe("vault_request_failed");
    const message = (caught as VaultError).message;
    expect(message).not.toContain(KNOWN_SECRET);
    expect(message).not.toContain(upstreamBody);
  });

  it("throws vault_request_failed when a 2xx body is missing a value", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 200,
      contentType: "application/json",
      text: JSON.stringify({ ok: true, oneTime: true }),
    });
    await expect(fetchGrantValue(client, "vdg_1")).rejects.toMatchObject({ code: "vault_request_failed" });
  });
});

describe("ackGrant", () => {
  let client: ReturnType<typeof makeMockClient>;

  beforeEach(() => {
    client = makeMockClient();
  });

  const ok = (outcome = "used") => ({
    status: 200,
    contentType: "application/json",
    text: JSON.stringify({ ok: true, grantId: "vdg_1", outcome, ackedAt: "2026-09-22T00:00:00.000Z" }),
  });

  it("POSTs only { outcome, note, evidence } to /api/vault/delegation/grants/{grantId}/ack", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue(ok());
    const receipt = await ackGrant(
      client,
      "vdg_1",
      { outcome: "used", note: "runner registered", evidence: { kind: "gha-runner", ref: "imajin-gx10", extra: "dropped" } },
      { onBehalfOf: "did:imajin:owner" },
    );
    expect(receipt).toEqual({ grantId: "vdg_1", outcome: "used", ackedAt: "2026-09-22T00:00:00.000Z" });
    const [path, opts] = vi.mocked(client.requestRaw).mock.calls[0];
    expect(path).toBe("/api/vault/delegation/grants/vdg_1/ack");
    expect(opts).toEqual({
      method: "POST",
      body: { outcome: "used", note: "runner registered", evidence: { kind: "gha-runner", ref: "imajin-gx10" } },
      onBehalfOf: "did:imajin:owner",
    });
  });

  it("omits note and evidence when not provided", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue(ok("discarded"));
    await ackGrant(client, "vdg_1", { outcome: "discarded" });
    expect(vi.mocked(client.requestRaw).mock.calls[0][1]).toMatchObject({ body: { outcome: "discarded" } });
  });

  it("URL-encodes the grantId", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue(ok());
    await ackGrant(client, "g/1", { outcome: "used" });
    expect(vi.mocked(client.requestRaw).mock.calls[0][0]).toBe("/api/vault/delegation/grants/g%2F1/ack");
  });

  it("tolerates a receipt body without outcome/ackedAt", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({ status: 200, contentType: "", text: "not json" });
    expect(await ackGrant(client, "vdg_1", { outcome: "failed" })).toEqual({
      grantId: "vdg_1",
      outcome: "failed",
      ackedAt: null,
    });
  });

  it("maps 404 -> grant_not_found", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({ status: 404, contentType: "", text: "" });
    await expect(ackGrant(client, "vdg_1", { outcome: "used" })).rejects.toMatchObject({ code: "grant_not_found" });
  });

  it("maps 409 grant_not_fetched and 409 ack_conflict to distinct codes", async () => {
    vi.mocked(client.requestRaw).mockResolvedValueOnce({
      status: 409,
      contentType: "application/json",
      text: JSON.stringify({ error: "grant_not_fetched" }),
    });
    await expect(ackGrant(client, "vdg_1", { outcome: "used" })).rejects.toMatchObject({ code: "grant_not_fetched" });
    vi.mocked(client.requestRaw).mockResolvedValueOnce({
      status: 409,
      contentType: "application/json",
      text: JSON.stringify({ error: "ack_conflict", ackOutcome: "failed", ackedAt: "2026-09-22T00:00:00.000Z" }),
    });
    await expect(ackGrant(client, "vdg_1", { outcome: "used" })).rejects.toMatchObject({ code: "ack_conflict" });
    vi.mocked(client.requestRaw).mockResolvedValueOnce({ status: 409, contentType: "", text: "garbage" });
    await expect(ackGrant(client, "vdg_1", { outcome: "used" })).rejects.toMatchObject({ code: "ack_conflict" });
  });

  it("redacts an upstream 500 / 409 body from the error message", async () => {
    vi.mocked(client.requestRaw).mockResolvedValue({ status: 500, contentType: "text/html", text: `dump ${KNOWN_SECRET}` });
    await expect(ackGrant(client, "vdg_1", { outcome: "used" })).rejects.toMatchObject({ code: "vault_request_failed" });
    vi.mocked(client.requestRaw).mockResolvedValue({
      status: 409,
      contentType: "application/json",
      text: JSON.stringify({ error: KNOWN_SECRET }),
    });
    let caught: unknown;
    try {
      await ackGrant(client, "vdg_1", { outcome: "used" });
    } catch (err) {
      caught = err;
    }
    expect((caught as VaultError).message).not.toContain(KNOWN_SECRET);
  });

  it("rejects invalid input before any request, with messages that never echo the input", async () => {
    await expect(ackGrant(client, "vdg_1", { outcome: "nope" })).rejects.toMatchObject({ code: "invalid_ack" });
    expect(client.requestRaw).not.toHaveBeenCalled();
  });
});

describe("validateAckInput", () => {
  it("accepts every outcome and boundary lengths", () => {
    for (const outcome of ["used", "failed", "discarded"]) expect(validateAckInput({ outcome }).outcome).toBe(outcome);
    expect(
      validateAckInput({
        outcome: "used",
        note: "n".repeat(280),
        evidence: { kind: "k".repeat(100), ref: "r".repeat(120) },
      }).evidence,
    ).toEqual({ kind: "k".repeat(100), ref: "r".repeat(120) });
  });

  it.each([
    [{ outcome: 1 }],
    [{ outcome: "used", note: "" }],
    [{ outcome: "used", note: 5 }],
    [{ outcome: "used", note: "n".repeat(281) }],
    [{ outcome: "used", evidence: "x" }],
    [{ outcome: "used", evidence: [] }],
    [{ outcome: "used", evidence: { kind: "", ref: "r" } }],
    [{ outcome: "used", evidence: { kind: "k".repeat(101), ref: "r" } }],
    [{ outcome: "used", evidence: { kind: "k", ref: 1 } }],
    [{ outcome: "used", evidence: { kind: "k", ref: "r".repeat(121) } }],
  ])("rejects %j", (input) => {
    expect(() => validateAckInput(input as never)).toThrow(VaultError);
  });

  it("treats null note/evidence as absent", () => {
    expect(validateAckInput({ outcome: "used", note: null, evidence: null })).toEqual({ outcome: "used" });
  });
});
