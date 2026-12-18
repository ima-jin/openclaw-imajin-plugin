import { createServer, type ServerResponse } from "node:http";
import { AgentGithubAuth, type GithubTokenRequest } from "./github-auth.js";
import { hasGithubPeerUid } from "./github-local-peer.js";

export interface GithubLocalChannelConfig {
  port: number;
  passthroughUid: number;
  agentId: string;
  github: GithubTokenRequest;
}

function channelConfig(config: GithubLocalChannelConfig): GithubLocalChannelConfig {
  if (!config || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
      !Number.isSafeInteger(config.passthroughUid) || config.passthroughUid < 0 ||
      typeof config.agentId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(config.agentId) ||
      !config.github || !["github:read", "github:write"].includes(config.github.scope) ||
      ![config.github.grantId, config.github.ownerDid, config.github.audienceDid]
        .every(value => typeof value === "string" && value.length > 0 && value.length <= 256)) {
    throw new Error("Invalid GitHub local channel configuration");
  }
  return { port: config.port, passthroughUid: config.passthroughUid, agentId: config.agentId, github: { ...config.github } };
}

function refuse(res: ServerResponse, status: number): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error: "github_plugin_token_unavailable" }));
}

/** Not a tool or RPC: only the configured local passthrough UID can request this agent's cached token. */
export function createGithubChannel(input: GithubLocalChannelConfig, auth: AgentGithubAuth) {
  const config = channelConfig(input);
  let active = true;
  const server = createServer((req, res) => {
    void (async () => {
      if (!active || !await hasGithubPeerUid(req.socket, config.passthroughUid)) {
        req.resume(); refuse(res, 403); return;
      }
      // No caller-supplied identity, selectors, body, credential or mint parameters.
      if (req.method !== "POST" || req.url !== "/github-credential" ||
          req.headers.authorization !== undefined || req.headers["transfer-encoding"] !== undefined ||
          req.headers["content-length"] !== "0") {
        req.resume(); refuse(res, 400); return;
      }
      req.resume();
      const credential = await auth.credential(config.agentId, config.github);
      if (!active || res.destroyed || credential.expiresAt <= Date.now()) { refuse(res, 401); return; }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(credential));
    })().catch(() => {
      if (!res.headersSent && !res.destroyed) refuse(res, 401);
      else res.destroy();
    });
  });
  server.requestTimeout = 25_000;
  server.headersTimeout = 10_000;
  return {
    server,
    start: () => new Promise<void>((resolve, reject) => {
      server.once("error", () => reject(new Error("GitHub local channel unavailable")));
      server.listen(config.port, "127.0.0.1", resolve);
    }),
    stop: () => {
      active = false;
      server.closeAllConnections();
      return new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
