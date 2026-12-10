import { afterEach, describe, expect, it, vi } from "vitest";
import { IdentityRefresh } from "./identity-refresh.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture() {
  vi.useFakeTimers();
  let snapshot = {};
  let missing = new Set<string>();
  const refresh = vi.fn(async (_selected?: ReadonlySet<string>) => {});
  const loop = new IdentityRefresh({
    currentConfig: () => snapshot,
    unresolved: () => missing,
    refresh,
  });
  loop.start();
  return { loop, refresh, reload: () => { snapshot = {}; },
    unresolved: (...ids: string[]) => { missing = new Set(ids); } };
}

describe("identity refresh supervision", () => {
  it("retries only unresolved agents with bounded exponential delays and stops on recovery", async () => {
    const f = fixture();
    f.unresolved("artifact");
    const calls: number[] = [];
    f.refresh.mockImplementation(async () => { calls.push(Date.now()); });
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      const before = f.refresh.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1);
      expect(f.refresh).toHaveBeenCalledTimes(before + 1);
      expect(f.refresh).toHaveBeenLastCalledWith(new Set(["artifact"]));
    }
    expect(calls.slice(1).map((time, index) => time - calls[index])).toEqual([2_000, 4_000, 8_000, 16_000]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(calls.at(-1)! - calls.at(-2)!).toBe(30_000);
    expect(calls.slice(1).every((time, index) => time - calls[index] <= 30_000)).toBe(true);
    const beforeRecovery = f.refresh.mock.calls.length;
    f.unresolved();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(f.refresh).toHaveBeenCalledTimes(beforeRecovery);
    f.loop.stop();
  });

  it("observes a replacement snapshot and re-reads all identities", async () => {
    const f = fixture();
    f.unresolved("artifact");
    f.reload();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.refresh).toHaveBeenCalledTimes(1);
    expect(f.refresh).toHaveBeenLastCalledWith(undefined);
    f.loop.stop();
  });

  it("re-reads value-identical snapshots once per minute, not every observation", async () => {
    const f = fixture();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(f.refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.refresh).toHaveBeenCalledTimes(1);
    expect(f.refresh).toHaveBeenLastCalledWith(undefined);
    f.loop.stop();
  });

  it("serializes slow refreshes and never reschedules a stopped in-flight refresh", async () => {
    const f = fixture();
    let finish!: () => void;
    f.refresh.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    f.reload();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.refresh).toHaveBeenCalledOnce();
    f.loop.stop();
    finish();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.refresh).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs no exception values and continues supervision after a refresh failure", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = fixture();
    f.unresolved("artifact");
    f.refresh.mockRejectedValueOnce(new Error("protected provider diagnostics"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.refresh).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledWith("[imajin-plugin] identity refresh unavailable; retrying");
    f.loop.stop();
  });
});
