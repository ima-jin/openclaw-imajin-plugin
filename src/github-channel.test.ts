import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGithubChannel, type GithubLocalChannelConfig } from "./github-channel.js";
import { AgentGithubAuth } from "./github-auth.js";

const uid = process.getuid!();
const channels: ReturnType<typeof createGithubChannel>[] = [];
afterEach(async () => { await Promise.all(channels.splice(0).map(channel => channel.stop())); });
async function availablePort() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}
async function setup(changes: Partial<GithubLocalChannelConfig> = {}) {
  const config: GithubLocalChannelConfig = {
    port: await availablePort(), agentId: "main", passthroughUid: uid,
    github: { scope: "github:write", grantId: "selected-grant",
      ownerDid: "did:imajin:org", audienceDid: "did:imajin:github-connection:primary" }, ...changes,
  };
  const auth = new AgentGithubAuth(undefined, () => undefined);
  const credential = { token: randomBytes(64).toString("hex"), expiresAt: Date.now() + 600_000 };
  const mint = vi.spyOn(auth, "credential").mockResolvedValue(credential);
  const channel = createGithubChannel(config, auth);
  channels.push(channel);
  await channel.start();
  const send = (init: RequestInit = {}, path = "/github-credential") =>
    fetch(`http://127.0.0.1:${config.port}${path}`, {
      method: "POST", headers: { "Content-Length": "0" }, ...init,
    });
  return { config, channel, send, mint, credential };
}
describe("private plugin token channel", () => {
  it.each(["did:imajin:personal", "did:imajin:org"])("uses configured agent/grant, not a caller identity (%s)", async ownerDid => {
    const fixture = await setup({ github: { scope: "github:write", grantId: "selected-grant",
      ownerDid, audienceDid: "did:imajin:github-connection:primary" } });
    fixture.config.github.ownerDid = "did:imajin:other";
    // Mutating the caller's configuration after setup cannot change the bound selection.
    const response = await fixture.send({ headers: {
      "Content-Length": "0", "x-agent-id": "other", "x-acting-as": ownerDid, "x-imajin-grant-id": "other",
    } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(fixture.credential);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(fixture.mint).toHaveBeenCalledWith("main", expect.objectContaining({
      ownerDid, grantId: "selected-grant", scope: "github:write",
    }));
  });
  it("refuses another OS user before consulting the token cache", async () => {
    const { send, mint } = await setup({ passthroughUid: uid + 1 });
    expect((await send()).status).toBe(403);
    expect(mint).not.toHaveBeenCalled();
  });
  it.skipIf(uid !== 0)("refuses a real different-UID process without exposing a credential", async () => {
    const { config, mint } = await setup();
    const status = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, ["-e",
        'fetch(process.argv[1],{method:"POST",headers:{"Content-Length":"0"}}).then(r=>process.stdout.write(String(r.status))).catch(()=>process.exit(1))',
        `http://127.0.0.1:${config.port}/github-credential`],
      { uid: 65534, gid: 65534, env: {}, timeout: 5000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    expect(status).toBe("403");
    expect(mint).not.toHaveBeenCalled();
  });
  it.each(["method", "path", "body", "authorization"])("refuses caller-controlled %s", async invalid => {
    const { send, mint } = await setup();
    const response = await send(
      invalid === "method" ? { method: "GET", headers: {} }
        : invalid === "body" ? { body: "{}", headers: {} }
        : invalid === "authorization" ? { headers: { "Content-Length": "0", Authorization: randomBytes(16).toString("hex") } } : {},
      invalid === "path" ? "/github-credential?agentId=other" : undefined,
    );
    expect(response.status).toBe(400);
    expect(mint).not.toHaveBeenCalled();
  });
  it.each(["expired", "refused"])("returns only a value-free %s error", async mode => {
    const { send, mint, credential } = await setup();
    if (mode === "expired") mint.mockResolvedValueOnce({ ...credential, expiresAt: 1 });
    else mint.mockRejectedValueOnce(new Error(credential.token));
    const response = await send();
    expect(response.status).toBe(401);
    expect(await response.text()).toBe('{"error":"github_plugin_token_unavailable"}');
  });
  it("stops the listener on lifecycle disposal", async () => {
    const { channel, send } = await setup();
    await channel.stop();
    await expect(send()).rejects.toThrow();
  });
  it.each([{ port: 0 }, { port: 65536 }, { passthroughUid: -1 }, { agentId: "" },
    { github: {} }, { github: { scope: "infer:completions" } }])("rejects invalid configuration %#", changes => {
      const valid = { port: 8789, passthroughUid: uid, agentId: "main",
        github: { scope: "github:read", grantId: "grant", ownerDid: "did:imajin:org", audienceDid: "did:imajin:github-connection:primary" } };
      expect(() => createGithubChannel({ ...valid, ...changes } as unknown as GithubLocalChannelConfig,
        new AgentGithubAuth(undefined, () => undefined))).toThrow("Invalid GitHub local channel");
    });
});
