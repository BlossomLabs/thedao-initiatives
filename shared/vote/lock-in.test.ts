import { describe, expect, it } from "vitest";
import { type ChainInputs, chainTally } from "./chain.ts";
import { FINE, withGift } from "./next-tier.ts";
import { exactThreats } from "./threat-formula.ts";
import { lockIn, lockInAsync, lockMeter, lockStatus } from "./lock-in.ts";
import { inputs, seeded, testRound } from "../../scripts/threat-formula/fixtures.ts";
import round from "./fixtures/test-round-2026-11-15.json";

/** Independent oracle, including each zero-ask/full-coverage endpoint. */
function bruteLocked(inp: ChainInputs, first: number, x: number): boolean {
  const funded = (i: ChainInputs) => chainTally(i, first, first + 1)[0].order.includes(x);
  if (!funded(inp)) return false;
  for (let r = 0; r < inp.m; r++) {
    if (r === x || inp.done.has(r) || inp.withdrawn.has(r)) continue;
    for (let d = 1n; d <= inp.costs[r]; d++) {
      if (!funded(withGift(inp, r, d))) return false;
    }
  }
  return true;
}

describe("certified lock-in donations", () => {
  it("rejects a threat between $10 steps and certifies the proposed amount at micro-USD precision", () => {
    const usd = 1_000_000n;
    const inp = inputs([1900n * usd, 4700n * usd], [3795n * usd], [[1, 1]], 3795n * usd);
    expect(exactThreats(inp, 0).get(0)).toBeNull();
    expect(lockStatus(inp, 0, 0)).toBe("vulnerable");
    expect(lockIn(inp, 0, 0)).toEqual({ kind: "tier", usd: FINE });
    expect(lockStatus(withGift(inp, 0, FINE), 0, 0)).toBe("locked");
  });

  it("checks full rival coverage even when every positive-ask donation is harmless", () => {
    const inp = seeded(6218);
    expect(exactThreats(inp, 2, { step: 1n, subject: 2 }).get(2)).toBeNull();
    expect(chainTally(withGift(inp, 1, inp.costs[1]), 2, 3)[0].order).not.toContain(2);
    expect(lockStatus(inp, 2, 2)).toBe("vulnerable");
  });

  it("matches exhaustive single donations including full coverage in every settling tier", () => {
    for (let seed = 1; seed <= 1500; seed++) {
      const inp = seeded(seed), first = seed % 3;
      for (const x of chainTally(inp, first, first + 1)[0].order) {
        expect(lockStatus(inp, first, x), `seed ${seed}, subject ${x}`)
          .toBe(bruteLocked(inp, first, x) ? "locked" : "vulnerable");
      }
    }
  }, 120_000);

  it("certifies returned amounts for red and green proposals without promising a minimum", () => {
    let red = 0, green = 0, already = 0, covered = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const inp = seeded(seed), first = seed % 3;
      const initial = chainTally(inp, first, first + 1)[0].order;
      for (let x = 0; x < inp.m; x++) {
        const got = lockIn(inp, first, x, { step: 1n });
        if (inp.done.has(x) || inp.withdrawn.has(x)) {
          expect(got).toBeUndefined();
          continue;
        }
        expect(got).toBeDefined();
        if (got!.kind === "covered") {
          expect(got!.usd).toBe(inp.costs[x]);
          covered++;
        } else {
          expect(got!.usd >= 0n && got!.usd < inp.costs[x]).toBe(true);
          expect(bruteLocked(withGift(inp, x, got!.usd), first, x), `seed ${seed}, subject ${x}`)
            .toBe(true);
          if (got!.usd === 0n) already++;
          if (initial.includes(x)) green++;
          else red++;
        }
      }
    }
    expect([red, green, already, covered].every((n) => n > 0)).toBe(true);
  }, 120_000);

  it("keeps inconclusive work distinct from a certificate and full funding distinct from tier membership", () => {
    const inp = inputs([30n, 50n], [40n], [[1, 255]], 200n);
    expect(lockStatus(inp, 0, 0, { maxIntervals: 0 })).toBe("unknown");
    expect(lockIn(inp, 0, 0, { step: 1n, maxIntervals: 0 }))
      .toEqual({ kind: "covered", usd: 30n });
    expect(lockIn(inp, 0, 1, { step: 1n })).toEqual({ kind: "covered", usd: 50n });
    expect(lockIn(withGift(inp, 0, 30n), 0, 0)).toEqual({ kind: "covered", usd: 0n });
    expect(lockStatus(inp, 0, 1)).toBe("unfunded");
  });

  it("finds zero and partial certificates on the real fixture, within the work budget", () => {
    const inp = testRound(round, 96);
    expect(lockIn(inp, 0, 15)).toEqual({ kind: "tier", usd: 0n });
    const meter = lockMeter();
    const got = lockIn(inp, 0, 81, { meter });
    expect(got).toEqual({ kind: "tier", usd: 1_380_000_000n });
    expect(lockStatus(withGift(inp, 81, got!.usd), 0, 81)).toBe("locked");
    expect(meter.intervals).toBeLessThanOrEqual(24_576);
  }, 30_000);

  it("yields and cancels without returning a certificate for unfinished work", async () => {
    const inp = seeded(212);
    expect(await lockInAsync(inp, 2, 0, { step: 1n })).toEqual(lockIn(inp, 2, 0, { step: 1n }));
    const controller = new AbortController(), reason = new Error("changed inputs");
    const work = lockInAsync(testRound(round, 96), 0, 81, {
      sliceMs: 0,
      signal: controller.signal,
    });
    controller.abort(reason);
    await expect(work).rejects.toBe(reason);
    await expect(lockInAsync(inp, 2, 0, { signal: controller.signal })).rejects.toBe(reason);
  });
});
