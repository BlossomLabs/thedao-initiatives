import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLockIn } from "./use-lock-in";
import {
  type LockInReply,
  type LockInRequest,
  type LockInUsd,
  runLockIn,
} from "../lib/lock-in-work";
import { liveInputsJson } from "../../shared/vote/live-inputs";
import { inputs } from "../../scripts/threat-formula/fixtures";

vi.mock("../lib/lock-in-work", () => ({ runLockIn: vi.fn() }));
const FIGURES = liveInputsJson(inputs([30n, 50n], [40n], [[1, 255]], 200n), 0);
const VERIFIED: LockInUsd = { kind: "tier", usd: 20 };
type Call = {
  c: number;
  signal?: AbortSignal;
  finish: (value?: LockInUsd) => void;
  fail: () => void;
};
let calls: Call[];
let hidden = false;
let cores = 2; // one proof at a time unless a test says otherwise
Object.defineProperty(navigator, "hardwareConcurrency", { configurable: true, get: () => cores });
Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
beforeEach(() => {
  calls = [];
  vi.stubGlobal("Worker", undefined);
  vi.mocked(runLockIn).mockReset().mockImplementation((_inputs, c, signal) =>
    new Promise((resolve, reject) =>
      calls.push({ c, signal, finish: resolve, fail: () => reject(new Error("failed")) })
    )
  );
});
afterEach(() => {
  hidden = false;
  cores = 2;
  vi.unstubAllGlobals();
});
const flush = () =>
  act(async () => {
    await Promise.resolve();
  });

describe("useLockIn", () => {
  it("works through green rows in order and prioritizes an opened proposal", async () => {
    const { result, rerender } = renderHook(
      (p: { subject?: number }) => useLockIn({ inputs: FIGURES, subjects: [1, 0], ...p }),
      { initialProps: {} },
    );
    expect(calls.map((c) => c.c)).toEqual([1]);
    rerender({ subject: 0 });
    expect(calls[0].signal?.aborted).toBe(true);
    expect(calls.map((c) => c.c)).toEqual([1, 0]);
    calls[0].finish({ kind: "covered", usd: 50 });
    await flush();
    expect(result.current.values.size).toBe(0);
    calls[1].finish(VERIFIED);
    await flush();
    expect(result.current.values.get(0)).toEqual(VERIFIED);
    expect(calls.map((c) => c.c)).toEqual([1, 0, 1]);
    calls[2].finish({ kind: "covered", usd: 50 });
    await flush();
    expect(result.current.values.size).toBe(2);
    rerender({});
    expect(result.current.values.size).toBe(2);
    expect(calls).toHaveLength(3);
  });

  it("works only for an open proposal and reuses a certificate on identical inputs", async () => {
    const { result, rerender } = renderHook(
      (p: { subject?: number }) => useLockIn({ key: "a", inputs: FIGURES, ...p }),
      { initialProps: {} },
    );
    expect(result.current.status).toBe("idle");
    expect(calls).toHaveLength(0);
    rerender({ subject: 0 });
    expect(result.current.status).toBe("checking");
    calls[0].finish(VERIFIED);
    await flush();
    expect(result.current).toMatchObject({ status: "ready", value: VERIFIED });
    rerender({});
    expect(result.current.status).toBe("idle");
    rerender({ subject: 0 });
    expect(result.current).toMatchObject({ status: "ready", value: VERIFIED });
    expect(calls).toHaveLength(1);
  });

  it("invalidates a certificate when full inputs change even if the short key is identical", async () => {
    const { result, rerender } = renderHook(
      (p: { inputs: typeof FIGURES }) => useLockIn({ key: "same-short-hash", subject: 0, ...p }),
      { initialProps: { inputs: FIGURES } },
    );
    calls[0].finish(VERIFIED);
    await flush();
    rerender({ inputs: { ...FIGURES, poolUsd: "201" } });
    expect(result.current.status).toBe("checking");
    expect(calls).toHaveLength(2);
    calls[0].finish(VERIFIED);
    await flush();
    expect(result.current.status).toBe("checking");
    calls[1].finish({ kind: "covered", usd: 50 });
    await flush();
    expect(result.current).toMatchObject({ status: "ready", value: { kind: "covered", usd: 50 } });
  });

  it("rejects late replies from a closed proposal and suppresses stale figures immediately", async () => {
    const { result, rerender } = renderHook(
      (p: { subject: number; enabled: boolean }) => useLockIn({ key: "a", inputs: FIGURES, ...p }),
      { initialProps: { subject: 0, enabled: true } },
    );
    rerender({ subject: 1, enabled: true });
    expect(calls[0].signal?.aborted).toBe(true);
    calls[0].finish(VERIFIED);
    await flush();
    expect(result.current.status).toBe("checking");
    calls[1].finish(VERIFIED);
    await flush();
    rerender({ subject: 1, enabled: false });
    expect(result.current.status).toBe("idle");
  });

  it("cancels while hidden, restarts on return, and never turns an error into a guarantee", async () => {
    const { result, unmount } = renderHook(() =>
      useLockIn({ key: "a", inputs: FIGURES, subject: 0 })
    );
    act(() => {
      hidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(calls[0].signal?.aborted).toBe(true);
    calls[0].finish(VERIFIED);
    await flush();
    expect(result.current.status).toBe("checking");
    act(() => {
      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(calls).toHaveLength(2);
    calls[1].fail();
    await flush();
    expect(result.current.status).toBe("unavailable");
    unmount();
  });

  it("checks worker reply identity and falls back when a worker fails", async () => {
    const workers: FakeWorker[] = [];
    class FakeWorker {
      request!: LockInRequest;
      onmessage: ((ev: { data: LockInReply }) => void) | null = null;
      onerror: (() => void) | null = null;
      terminate = vi.fn();
      constructor() {
        workers.push(this);
      }
      postMessage(request: LockInRequest) {
        this.request = request;
      }
    }
    vi.stubGlobal("Worker", FakeWorker);
    const { result, rerender } = renderHook(
      (p: { subject: number }) => useLockIn({ key: "a", inputs: FIGURES, ...p }),
      { initialProps: { subject: 0 } },
    );
    expect(calls).toHaveLength(0);
    act(() => workers[0].onmessage?.({ data: { key: "wrong", c: 0, value: VERIFIED } }));
    expect(result.current.status).toBe("checking");
    act(() => workers[0].onmessage?.({ data: { ...workers[0].request, value: VERIFIED } }));
    expect(result.current.status).toBe("ready");
    // Kept for the next proof, not started again.
    expect(workers[0].terminate).not.toHaveBeenCalled();
    rerender({ subject: 1 });
    expect(workers).toHaveLength(1);
    expect(workers[0].request.c).toBe(1);
    act(() => workers[0].onerror?.());
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0].finish({ kind: "covered", usd: 50 });
    await flush();
    expect(result.current).toMatchObject({ status: "ready", value: { kind: "covered", usd: 50 } });
  });

  it("works on several rows at once, leaving a core for the page", async () => {
    cores = 4;
    const { unmount } = renderHook(() => useLockIn({ inputs: FIGURES, subjects: [0, 1, 2, 3, 4] }));
    expect(calls.map((c) => c.c)).toEqual([0, 1, 2]);
    calls[1].finish(VERIFIED);
    await flush();
    expect(calls.map((c) => c.c)).toEqual([0, 1, 2, 3]);
    expect(calls.slice(0, 3).map((c) => c.signal?.aborted)).toEqual([false, false, false]);
    // Leaving the page stops what is still running.
    unmount();
    expect(calls.map((c) => c.signal?.aborted)).toEqual([true, false, true, true]);
  });

  it("shows a whole batch at once and keeps the last one while new inputs are worked out", async () => {
    const { result, rerender } = renderHook(
      (p: { inputs: typeof FIGURES; enabled?: boolean }) =>
        useLockIn({ key: "a", subjects: [0, 1], ...p }),
      { initialProps: { inputs: FIGURES } as { inputs: typeof FIGURES; enabled?: boolean } },
    );
    calls[0].finish(VERIFIED);
    await flush();
    // One row done: nothing shown yet, the rows change together.
    expect(result.current.values.get(0)).toEqual(VERIFIED);
    expect(result.current.shown.size).toBe(0);
    calls[1].finish({ kind: "covered", usd: 50 });
    await flush();
    expect([...result.current.shown]).toEqual([[0, VERIFIED], [1, { kind: "covered", usd: 50 }]]);
    const first = result.current.shown;
    // New inputs: the current certificates go at once, the shown batch stays.
    rerender({ inputs: { ...FIGURES, poolUsd: "201" } });
    expect(result.current.values.size).toBe(0);
    expect(result.current.shown).toBe(first);
    // And while the server's figures are stale.
    rerender({ inputs: { ...FIGURES, poolUsd: "201" }, enabled: false });
    expect(result.current.shown).toBe(first);
    rerender({ inputs: { ...FIGURES, poolUsd: "201" } });
    calls.at(-1)!.finish({ kind: "tier", usd: 7 });
    await flush();
    expect(result.current.shown).toBe(first);
    calls.at(-1)!.finish({ kind: "tier", usd: 9 });
    await flush();
    expect([...result.current.shown]).toEqual([[0, { kind: "tier", usd: 7 }], [1, {
      kind: "tier",
      usd: 9,
    }]]);
  });

  it("takes the server's figures for these inputs at once, working out only the rest", async () => {
    const seed = new Map<number, LockInUsd | undefined>([[0, VERIFIED], [1, undefined]]);
    const { result } = renderHook(() =>
      useLockIn({ key: "a", inputs: FIGURES, subjects: [0, 1, 2], seed })
    );
    // Shown from the first render once the last row is in; only that row is worked out.
    expect(calls.map((c) => c.c)).toEqual([2]);
    expect(result.current.values.get(0)).toEqual(VERIFIED);
    calls[0].finish({ kind: "tier", usd: 3 });
    await flush();
    expect([...result.current.shown]).toEqual([[0, VERIFIED], [1, undefined], [2, {
      kind: "tier",
      usd: 3,
    }]]);
  });

  it("a seed arriving later stops the work it covers", () => {
    const { rerender } = renderHook(
      (p: { seed?: Map<number, LockInUsd | undefined> }) =>
        useLockIn({ key: "a", inputs: FIGURES, subjects: [0], ...p }),
      { initialProps: {} as { seed?: Map<number, LockInUsd | undefined> } },
    );
    expect(calls.map((c) => c.c)).toEqual([0]);
    rerender({ seed: new Map([[0, VERIFIED]]) });
    expect(calls[0].signal?.aborted).toBe(true);
    expect(calls).toHaveLength(1);
  });
});
