/** The SDK has no public secrets-reloaded event. Observe snapshot replacement,
 * and re-read healthy secrets at most once a minute for value-identical reloads.
 * No provider values, paths or raw exceptions are retained by this supervisor.
 */
export class IdentityRefresh {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private snapshot: unknown;
  private nextRefresh = 0;
  private nextRetry = 0;
  private backoff = 1_000;

  constructor(private readonly options: {
    currentConfig: () => unknown;
    unresolved: () => ReadonlySet<string>;
    refresh: (selected?: ReadonlySet<string>) => Promise<void>;
  }) {}

  start(): void {
    if (this.timer || this.stopped) return;
    this.snapshot = this.options.currentConfig();
    this.nextRefresh = Date.now() + 60_000;
    this.nextRetry = Date.now() + this.backoff;
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => { void this.tick(); }, 1_000);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    try {
      const snapshot = this.options.currentConfig();
      const changed = snapshot !== this.snapshot;
      const all = changed || Date.now() >= this.nextRefresh;
      const missing = this.options.unresolved();
      if (!all && (!missing.size || Date.now() < this.nextRetry)) return;
      this.snapshot = snapshot;
      if (changed) this.backoff = 1_000;
      await this.options.refresh(all ? undefined : missing);
      if (all) this.nextRefresh = Date.now() + 60_000;
      this.backoff = this.options.unresolved().size ? Math.min(this.backoff * 2, 30_000) : 1_000;
      this.nextRetry = Date.now() + this.backoff;
    } catch {
      // Provider/config exceptions may include protected values.
      console.warn("[imajin-plugin] identity refresh unavailable; retrying");
    } finally {
      this.schedule();
    }
  }
}
