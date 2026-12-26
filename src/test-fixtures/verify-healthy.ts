import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createVerifyDeps } from "../verify.js";
import { captureLoadedArtifact } from "../verify-artifact.js";
import { createVerifyRuntime } from "../verify-runtime.js";
import { createImajinDefaultRouter } from "../imajin-default-routing.js";
import { ImajinCatalogCache } from "../imajin-provider.js";
import { AGENT_TOOL_NAMES, type AgentIdentity } from "../agent-identities.js";
import { createChannelSpeakerResolver } from "../channel-speaker.js";

/** Synthetic host/kernel boundaries, real verifier/router/speaker/artifact code.
 * No network, live box, Telegram delivery or real credential is used.
 */
export async function healthyVerifyFixture(actAs = "did:imajin:owner") {
  const root = mkdtempSync(join(tmpdir(), "imajin-healthy-fixture-"));
  mkdirSync(join(root, "dist"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
  writeFileSync(join(root, "index.ts"), "// fixture source\n");
  const sourceTime = Date.now() / 1000 - 10;
  utimesSync(join(root, "index.ts"), sourceTime, sourceTime);
  writeFileSync(join(root, "dist/index.js"), "// fixture build\n");
  const artifact = await captureLoadedArtifact(pathToFileURL(join(root, "dist/index.js")).href, async () => undefined);
  const agent = { did: "did:imajin:agent", actAs, autoAcceptOwnerConnections: true,
    keypair: { source: "store", provider: "sealed", id: "fixture" },
    wsNotifications: { directSend: { target: "12345" }, hookToken: "fixture-not-a-credential" } };
  const host = {
    plugins: { entries: { imajin: { config: { gatewayAgent: "main", agents: { main: agent },
      autoAcceptOwnerConnections: false, approvals: { operatorDid: "did:imajin:owner" } } } } },
    channels: { telegram: { accounts: { jin: { dmPolicy: "allowlist", allowFrom: ["tg:12345"] } } } },
    agents: { defaults: { model: { primary: "imajin/default" }, modelPolicy: { allow: ["imajin/*"] } } },
    hooks: { enabled: true, allowRequestSessionKey: true, allowedSessionKeyPrefixes: ["agent:main:warp-events:"] },
  };
  const identity = { config: agent,
    client: { invalidateAuthentication() {}, authenticatedCookie: () => Promise.resolve("fixture-not-a-credential") },
  } as unknown as AgentIdentity;
  const catalog = { data: [{ id: "fixture-model", imajin: { picked: true, contextWindow: 200_000, maxOutputTokens: 8192 } }] };
  const cache = new ImajinCatalogCache(async () => catalog, 60_000, Date.now, { info() {}, warn() {} });
  const router = createImajinDefaultRouter({ cache, cacheForAgent: async () => cache, hasIdentity: () => true,
    gatewayAgent: "main", getConfig: () => host, baseUrl: "https://kernel.invalid", probe: async () => ({ ok: true }) });
  const resolveSpeaker = createChannelSpeakerResolver("https://kernel.invalid", {
    identity: () => identity, credential: async () => ({ token: "fixture-not-a-credential", expiresAt: Date.now() + 60_000 }),
  }, () => Promise.resolve(Response.json({ did: "did:imajin:owner", admitted: true, reason: null })));
  const probe = createVerifyRuntime({
    api: {}, artifact, getConfig: () => host, getIdentity: (id) => id === "main" ? identity : undefined,
    socket: () => ({ state: "open", actAs: { did: actAs, state: "registered" } }),
    tools: () => AGENT_TOOL_NAMES.map((name) => ({ name })), router, catalog: async () => catalog, resolveSpeaker,
  });
  let modelSession = "";
  let wakeSession = "";
  let waits = 0;
  const invocation = "a".repeat(32);
  const restart = "Sun 2026-12-20 04:00:00 UTC";
  const fetcher: typeof fetch = (url, init) => {
    if (String(url) !== "http://127.0.0.1:18789/hooks/agent" || init?.method !== "POST") {
      throw new Error("Fixture refuses unexpected network request");
    }
    const body = JSON.parse(String(init.body));
    if (body.deliver !== false || body.agentId !== "main") throw new Error("Fixture requires nondelivering wake");
    wakeSession = body.sessionKey;
    return Promise.resolve(Response.json({ runId: "fixture-wake" }));
  };
  const command = async (file: string, argv: string[]) => {
    const json = (body: unknown) => ({ stdout: JSON.stringify(body), stderr: "" });
    if (file === "/usr/bin/systemctl") return {
      stdout: argv.includes("--value") ? invocation : `InvocationID=${invocation}\nActiveEnterTimestamp=${restart}\n`, stderr: "",
    };
    if (file === "/usr/bin/journalctl") {
      if (!argv.includes("--user-unit") || !argv.includes(`_SYSTEMD_INVOCATION_ID=${invocation}`) || argv.includes("--since")) {
        throw new Error("Fixture requires exact user-unit invocation selection");
      }
      return json({ PRIORITY: "6", MESSAGE: "gateway ready" });
    }
    if (file !== process.execPath) throw new Error("Unexpected fixture executable");
    const args = argv.slice(1);
    if (args[0] === "plugins") return json({ install: { source: "path", installPath: root } });
    if (args[1] === "status") return json({ service: { runtime: { status: "running" } }, rpc: { ok: true } });
    if (args[0] === "agent") {
      modelSession = args[args.indexOf("--session-key") + 1];
      if (args.includes("--deliver") || !modelSession.startsWith("agent:main:imajin-verify:")) {
        throw new Error("Fixture requires isolated nondelivering model turn");
      }
      return json({ status: "ok", result: { payloads: [{ text: "OK" }],
        meta: { agentMeta: { provider: "imajin", model: "fixture-model" } } } });
    }
    const params = JSON.parse(args[args.indexOf("--params") + 1]);
    switch (args[2]) {
      case "health": return json({ ok: true });
      case "imajin.verify": return json(await probe(params));
      case "tools.catalog": return json({ groups: [{ tools: AGENT_TOOL_NAMES.map((id) => ({ id })) }] });
      case "sessions.list": return json({ sessions: [
        { key: modelSession, contextTokens: 200_000 }, { key: wakeSession },
      ] });
      case "agent.wait": return json({ runId: "fixture-wake", status: waits++ === 0 ? "pending" : "ok" });
      default: throw new Error("Unexpected fixture RPC");
    }
  };
  return { deps: { ...createVerifyDeps(command), pause: async () => {} }, fetcher, host, identity };
}
