import { createHash, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentIdentities, publicKeyDid, signerFromValue, type AgentIdentityConfig } from "./agent-identities.js";
import { addOwnerClaimCommand, signOwnerClaim, type OwnerClaimChallenge } from "./owner-claim.js";

const sdk = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("openclaw/plugin-sdk/secret-ref-runtime", () => ({ resolveSecretRefValues: sdk.resolve }));

const now = Date.parse("2026-12-21T08:00:00.000Z");
const ownerDid = "did:imajin:personal-owner";
const keys = generateKeyPairSync("ed25519");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32).toString("hex");
const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
const did = publicKeyDid(publicKey);
const sealed = JSON.stringify({ did, privateKey, publicKey });
const canaries = [privateKey, sealed, randomBytes(24).toString("hex"), randomBytes(24).toString("base64url")];
const failure = "Owner claim refused; check the public challenge, selected agent, owner DID and sealed identity";
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const challenge = (owner = ownerDid): OwnerClaimChallenge => ({
  purpose: "agent.owner.claim:v1", challengeId: "agentclaim_test", agentDid: did, ownerDid: owner,
  actorDid: ownerDid,
  nonce: randomBytes(32).toString("hex"),
  expiresAt: new Date(now + 300_000).toISOString(),
});

beforeEach(() => {
  sdk.resolve.mockReset().mockResolvedValue(new Map([["selected", sealed]]));
  vi.spyOn(Date, "now").mockReturnValue(now);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("owner-claim signing", () => {
  it.each([ownerDid, "did:imajin:organization"])("signs the exact kernel message for %s", async (owner) => {
    const input = challenge(owner);
    const signer = await signerFromValue(sealed, did);
    // Same object construction/order as prepareClaim in kernel PR #3723.
    const message = JSON.stringify({ purpose: "agent.owner.claim:v1", challengeId: input.challengeId,
      agentDid: did, ownerDid: owner, actorDid: ownerDid, nonce: input.nonce, expiresAt: input.expiresAt });
    const result = await signOwnerClaim(message, signer, owner);
    expect(Object.keys(result)).toEqual([...Object.keys(input), "agentSignature"]);
    expect(result).toMatchObject(input);
    expect(verify(null, Buffer.from(message), keys.publicKey, Buffer.from(result.agentSignature, "hex"))).toBe(true);
    expect(canaries.some((secret) => JSON.stringify(result).includes(secret))).toBe(false);
  });

  it("does not reserialize the kernel message before signing", async () => {
    const message = JSON.stringify(challenge(), null, 2);
    const result = await signOwnerClaim(message, await signerFromValue(sealed, did), ownerDid);
    expect(verify(null, Buffer.from(message), keys.publicKey, Buffer.from(result.agentSignature, "hex"))).toBe(true);
    expect(verify(null, Buffer.from(JSON.stringify(JSON.parse(message))), keys.publicKey, Buffer.from(result.agentSignature, "hex"))).toBe(false);
  });

  const malformed: Array<[string, (input: OwnerClaimChallenge) => unknown]> = [
    ["null", () => null], ["array", () => []], ["string", () => "arbitrary-message"],
    ["missing field", ({ nonce: _nonce, ...rest }) => rest],
    ["extra credential", (input) => ({ ...input, token: canaries[2] })],
    ["wrong purpose", (input) => ({ ...input, purpose: "app-token" })],
    ["invalid challenge ID", (input) => ({ ...input, challengeId: "login_test" })],
    ["non-string challenge ID", (input) => ({ ...input, challengeId: null })],
    ["oversized challenge ID", (input) => ({ ...input, challengeId: `agentclaim_${"a".repeat(129)}` })],
    ["foreign DID", (input) => ({ ...input, agentDid: "did:imajin:foreign-agent" })],
    ["malformed agent DID", (input) => ({ ...input, agentDid: "invalid" })],
    ["non-string agent DID", (input) => ({ ...input, agentDid: 7 })],
    ["different owner", (input) => ({ ...input, ownerDid: "did:imajin:other-owner" })],
    ["malformed owner", (input) => ({ ...input, ownerDid: "invalid" })],
    ["non-string owner", (input) => ({ ...input, ownerDid: null })],
    ["oversized owner", (input) => ({ ...input, ownerDid: `did:imajin:${"a".repeat(257)}` })],
    ["malformed actor", (input) => ({ ...input, actorDid: "invalid" })],
    ["non-string actor", (input) => ({ ...input, actorDid: 42 })],
    ["self claim", (input) => ({ ...input, ownerDid: did })],
    ["short nonce", (input) => ({ ...input, nonce: "ab" })],
    ["uppercase nonce", (input) => ({ ...input, nonce: "AB".repeat(32) })],
    ["nonhex nonce", (input) => ({ ...input, nonce: "x".repeat(64) })],
    ["non-string nonce", (input) => ({ ...input, nonce: 42 })],
    ["invalid expiry", (input) => ({ ...input, expiresAt: "tomorrow" })],
    ["non-string time", (input) => ({ ...input, expiresAt: now })],
    ["noncanonical time", (input) => ({ ...input, expiresAt: "2026-12-21T08:05:00Z" })],
    ["expired", (input) => ({ ...input, expiresAt: new Date(now - 1).toISOString() })],
    ["expiry boundary", (input) => ({ ...input, expiresAt: new Date(now).toISOString() })],
    ["oversized lifetime", (input) => ({ ...input, expiresAt: new Date(now + 300_001).toISOString() })],
  ];
  it.each(malformed)("refuses %s before invoking the signer", async (_label, mutate) => {
    const signer = { did, signChallenge: vi.fn() };
    const input = mutate(challenge());
    await expect(signOwnerClaim(JSON.stringify(input), signer, ownerDid)).rejects.toThrow(failure);
    expect(signer.signChallenge).not.toHaveBeenCalled();
  });

  it("refuses a self-claim even when the expected owner matches it", async () => {
    const signer = { did, signChallenge: vi.fn() };
    await expect(signOwnerClaim(JSON.stringify(challenge(did)), signer, did)).rejects.toThrow(failure);
    expect(signer.signChallenge).not.toHaveBeenCalled();
  });
  it("refuses a non-finite clock", async () => {
    const signer = { did, signChallenge: vi.fn() };
    await expect(signOwnerClaim(JSON.stringify(challenge()), signer, ownerDid, () => Number.NaN)).rejects.toThrow(failure);
    expect(signer.signChallenge).not.toHaveBeenCalled();
  });
  it("rechecks expiry after signing", async () => {
    const clock = vi.fn().mockReturnValueOnce(now).mockReturnValue(now + 300_000);
    await expect(signOwnerClaim(JSON.stringify(challenge()), await signerFromValue(sealed, did), ownerDid, clock)).rejects.toThrow(failure);
  });
  it.each(["exception", "malformed result"])("sanitizes signer %s without retaining a cause", async (kind) => {
    const signer = { did, signChallenge: async () => {
      if (kind === "exception") throw new Error(canaries[2]);
      return canaries[3];
    } };
    const error = await signOwnerClaim(JSON.stringify(challenge()), signer, ownerDid).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(failure);
    expect((error as Error).cause).toBeUndefined();
    expect(canaries.some((secret) => String((error as Error).stack).includes(secret))).toBe(false);
  });
});

describe("operator owner-claim CLI", () => {
  async function cli(content: unknown = challenge(), actAs?: string) {
    const directory = await mkdtemp(join(tmpdir(), "owner-claim-"));
    const path = join(directory, "challenge.json");
    await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
    const entry: AgentIdentityConfig = { did, actAs, keypair: { source: "store", provider: "sealed", id: "selected" } };
    const config = { nodeUrl: "https://kernel.invalid", agents: { selected: entry } };
    const host = { secrets: { marker: canaries[2] } };
    const command: any = { command: vi.fn(() => command), description: () => command,
      option: vi.fn(() => command), action: vi.fn() };
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const logs = (["log", "warn", "info", "error", "debug"] as const)
      .map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const network = vi.fn(() => { throw new Error("No network required"); });
    vi.stubGlobal("fetch", network);
    const clear = vi.spyOn(AgentIdentities.prototype, "clear");
    addOwnerClaimCommand(command, config, host);
    const options = { agent: "selected", challenge: path, owner: actAs ?? ownerDid };
    return { command, stdout, stderr, logs, network, clear, config, host, options,
      run: () => command.action.mock.calls[0][0](options) as Promise<void>,
      visible: () => JSON.stringify([stdout.mock.calls, stderr.mock.calls, ...logs.map((log) => log.mock.calls)]),
    };
  }

  it.each([undefined, ownerDid, "did:imajin:organization"])("prints only the proof using own DID, not actAs %s", async (actAs) => {
    const input = challenge(actAs ?? ownerDid);
    // A terminal/editor may append a newline to the textarea's exact message.
    const test = await cli(JSON.stringify(input) + "\n", actAs);
    // CLI registration itself must not read a sealed reference.
    expect(sdk.resolve.mock.calls.map(() => null)).toHaveLength(0);
    expect(test.command.command).toHaveBeenCalledWith("sign-owner-claim");
    expect(test.command.option).toHaveBeenCalledWith("--agent <id>", expect.any(String), "main");
    await test.run();
    expect(test.stdout.mock.calls.map(() => null)).toHaveLength(1);
    expect(canaries.some((secret) => test.visible().includes(secret))).toBe(false);
    const proof = JSON.parse(test.stdout.mock.calls[0][0] as string);
    expect(proof).toMatchObject(input);
    expect(Object.keys(proof)).toEqual([...Object.keys(input), "agentSignature"]);
    expect(proof.actorDid).toBe(ownerDid);
    expect(verify(null, Buffer.from(JSON.stringify(input)), keys.publicKey, Buffer.from(proof.agentSignature, "hex"))).toBe(true);
    // Only counts/fingerprints reach matcher diagnostics, even on failure.
    expect(sdk.resolve.mock.calls.map(() => null)).toHaveLength(1);
    expect(sdk.resolve.mock.calls[0][0]).toEqual([test.config.agents.selected.keypair]);
    expect(fingerprint(sdk.resolve.mock.calls[0][1].config)).toBe(fingerprint(test.host));
    expect(canaries.some((secret) => test.visible().includes(secret))).toBe(false);
    expect(test.network).not.toHaveBeenCalled();
    expect(test.clear).toHaveBeenCalledOnce();
  });

  it.each(["unknown agent", "prototype agent", "invalid agent", "missing challenge", "missing owner", "invalid owner",
    "missing node", "invalid config", "wrong sealed DID", "unavailable store", "duplicate identity",
    "invalid JSON", "extra token", "oversized file", "absent file", "directory",
    "expired", "foreign agent", "wrong owner"])("fails closed for %s with no secret output", async (kind) => {
    const test = await cli();
    if (kind === "unknown agent") test.options.agent = "missing";
    if (kind === "prototype agent") test.options.agent = "constructor";
    if (kind === "invalid agent") test.options.agent = "../selected";
    if (kind === "missing challenge") test.options.challenge = "";
    if (kind === "missing owner") test.options.owner = "";
    if (kind === "invalid owner") test.options.owner = canaries[2];
    if (kind === "missing node") test.config.nodeUrl = "";
    if (kind === "invalid config") test.config.agents.selected.keypair.source = "env" as "store";
    if (kind === "wrong sealed DID") sdk.resolve.mockResolvedValue(new Map([["selected", { did: "did:imajin:foreign", privateKey, publicKey }]]));
    if (kind === "unavailable store") sdk.resolve.mockRejectedValue(new Error(canaries[3]));
    if (kind === "duplicate identity") Object.assign(test.config.agents, { duplicate: { ...test.config.agents.selected } });
    if (kind === "invalid JSON") await writeFile(test.options.challenge, `{${canaries[2]}`);
    if (kind === "extra token") await writeFile(test.options.challenge, JSON.stringify({ ...challenge(), token: canaries[3] }));
    if (kind === "oversized file") await writeFile(test.options.challenge, " ".repeat(4097));
    if (kind === "absent file") test.options.challenge += "-absent";
    if (kind === "directory") test.options.challenge = tmpdir();
    if (kind === "expired") await writeFile(test.options.challenge, JSON.stringify({ ...challenge(), expiresAt: new Date(now).toISOString() }));
    if (kind === "foreign agent") await writeFile(test.options.challenge, JSON.stringify({ ...challenge(), agentDid: "did:imajin:foreign" }));
    if (kind === "wrong owner") test.options.owner = "did:imajin:different-owner";
    const error = await test.run().catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(failure);
    expect((error as Error).cause).toBeUndefined();
    expect(test.stdout.mock.calls.map(() => null)).toHaveLength(0);
    expect(canaries.some((secret) => (test.visible() + String((error as Error).stack)).includes(secret))).toBe(false);
    if (!["invalid config", "wrong sealed DID", "unavailable store", "duplicate identity"].includes(kind)) {
      expect(sdk.resolve.mock.calls.map(() => null)).toHaveLength(0);
    }
    expect(test.network).not.toHaveBeenCalled();
    expect(test.clear).toHaveBeenCalledOnce();
  });
});
