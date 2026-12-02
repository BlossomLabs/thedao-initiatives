import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { IDLE_MS, isActive, watchActivity } from "./activity";

describe("activity", () => {
  it("a visible tab is active while focused, or for a while after its last input", () => {
    const doc = (visibilityState: DocumentVisibilityState, focus: boolean) => ({
      visibilityState,
      hasFocus: () => focus,
    });
    expect(isActive(doc("visible", true), 0, IDLE_MS * 10)).toBe(true);
    expect(isActive(doc("visible", false), 0, IDLE_MS - 1)).toBe(true);
    expect(isActive(doc("visible", false), 0, IDLE_MS)).toBe(false);
    expect(isActive(doc("hidden", true), 0, 0)).toBe(false);
  });

  describe("polling", () => {
    let focused = false;
    let stop: () => void;
    beforeEach(() => {
      vi.useFakeTimers();
      focused = false;
      vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    });
    afterEach(() => {
      stop?.();
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it("stops in a tab nobody touched for a while, and starts again on input", async () => {
      const qc = new QueryClient();
      stop = watchActivity(qc, globalThis as unknown as Window, () => Date.now());
      let calls = 0;
      const observer = new QueryObserver(qc, {
        queryKey: ["poll"],
        queryFn: () => ++calls,
        refetchInterval: 15_000,
      });
      const unsubscribe = observer.subscribe(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      const whileActive = calls;
      expect(whileActive).toBeGreaterThan(10);
      // Past the idle window (the check runs every 30 s): no more polls.
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      const idle = calls;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(calls).toBe(idle);
      // Any input: refetched at once, then polling again.
      globalThis.dispatchEvent(new Event("pointermove"));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(idle + 1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toBeGreaterThan(idle + 3);
      unsubscribe();
    });

    it("keeps polling in a focused window nobody touches (a projected page)", async () => {
      focused = true;
      const qc = new QueryClient();
      stop = watchActivity(qc, globalThis as unknown as Window, () => Date.now());
      let calls = 0;
      const observer = new QueryObserver(qc, {
        queryKey: ["projected"],
        queryFn: () => ++calls,
        refetchInterval: 15_000,
      });
      const unsubscribe = observer.subscribe(() => {});
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(calls).toBeGreaterThan(70);
      unsubscribe();
    });
  });
});
