import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { GatewayUsageRow } from "./gateway-usage-mapper.js";
import { saveJson } from "./horizon/cursor.js";

/** Private atomic outbox: acknowledgements retain history; no rows are deleted. */
export function createGatewayUsageOutbox(options: {
  path: string; scope: string; send: (row: GatewayUsageRow) => Promise<boolean>;
  signal?: AbortSignal;
}) {
  const rows = new Map<string, GatewayUsageRow>();
  const acknowledged = new Set<string>();
  let chain = Promise.resolve();
  let ready = false;
  async function save() {
    await mkdir(dirname(options.path), { recursive: true, mode: 0o700 });
    await saveJson(options.path, { scope: options.scope, rows: [...rows.values()], acknowledged: [...acknowledged] });
  }
  async function load() {
    if (ready) return;
    let text = "";
    try { text = await readFile(options.path, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (text) {
      const entry = JSON.parse(text);
      if (entry.scope !== options.scope || !Array.isArray(entry.rows) || !Array.isArray(entry.acknowledged)) {
        throw new Error("Usage outbox identity mismatch");
      }
      for (const row of entry.rows) rows.set(row.external_id, row);
      for (const id of entry.acknowledged) acknowledged.add(id);
    }
    ready = true;
  }
  async function drain(durable: ReadonlySet<string>) {
    const deliver = async ([id, row]: [string, GatewayUsageRow]) => {
      if (options.signal?.aborted) return;
      if (acknowledged.has(id) || !durable.has(id)) return;
      if (!await options.send(row)) return;
      acknowledged.add(id);
      try { await save(); }
      catch (error) { acknowledged.delete(id); throw error; }
    };
    // Preserve serial delivery and atomic acknowledgements, without concurrent writers.
    await [...rows].reduce(async (prior, entry) => { await prior; await deliver(entry); }, Promise.resolve());
  }
  function schedule(): Promise<void> {
    chain = chain.then(async () => {
      await load();
      if (rows.size === 0) return;
      // Always durable before sending; a failed save leaves memory pending.
      const durable = new Set(rows.keys());
      await save();
      await drain(durable);
    }).catch(() => {
      // No payloads or transport/parser errors in logs. Retain pending rows for retry.
    });
    return chain;
  }
  const timer = setInterval(() => { void schedule(); }, 30_000);
  timer.unref();
  void schedule();
  return {
    enqueue(row: GatewayUsageRow): void {
      if (!rows.has(row.external_id)) rows.set(row.external_id, row);
      void schedule();
    },
    idle: () => chain,
    stop: async () => { clearInterval(timer); await chain; },
  };
}
