import { readFile } from "node:fs/promises";
import type { Socket } from "node:net";

function endpoint(address: string | undefined, port: number | undefined): string | undefined {
  if (!/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address ?? "") ||
      !Number.isInteger(port) || port! < 1 || port! > 65535) return undefined;
  const bytes = address!.split(".").map(Number);
  if (bytes.some(byte => byte > 255)) return undefined;
  bytes.reverse();
  return `${bytes.map(byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase()}:${port!.toString(16).padStart(4, "0").toUpperCase()}`;
}

/** Exact reverse established IPv4 loopback four-tuple from the kernel, never a claimed UID. */
export async function hasGithubPeerUid(socket: Socket, allowedUid: number): Promise<boolean> {
  try {
    if (process.platform !== "linux" || !Number.isSafeInteger(allowedUid) || allowedUid < 0) return false;
    const local = endpoint(socket.localAddress, socket.localPort);
    const remote = endpoint(socket.remoteAddress, socket.remotePort);
    if (!local || !remote) return false;
    const table = await readFile("/proc/net/tcp", "utf8");
    const matches = table.trim().split("\n").slice(1).map(line => line.trim().split(/\s+/))
      .filter(fields => fields[1] === remote && fields[2] === local && fields[3] === "01" &&
        /^\d+$/.test(fields[9] ?? "") && fields[9] !== "0");
    return matches.length === 1 && /^\d+$/.test(matches[0][7] ?? "") && Number(matches[0][7]) === allowedUid;
  } catch {
    return false;
  }
}
