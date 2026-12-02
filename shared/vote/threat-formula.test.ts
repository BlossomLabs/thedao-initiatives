import { describe, expect, it } from "vitest";
import { chainTally } from "./chain.ts";
import { FINE, STEP, withGift } from "./next-tier.ts";
import { exactThreats, exactThreatsAsync, stats } from "./threat-formula.ts";
import { exhaustive, inputs, seeded, testRound } from "../../scripts/threat-formula/fixtures.ts";
import round from "./fixtures/test-round-2026-11-15.json";
import realExpected from "../../scripts/threat-formula/exhaustive.json";
import {
  jumps,
  jumpsAsync,
  sampledThreats,
  threatOf,
  threatOfAsync,
  threats,
  threatsAsync,
} from "./threat.ts";

describe("exact donation formulas", () => {
  it("finds the narrow danger interval and excludes its recovery boundary", () => {
    const inp = inputs([1900n, 4700n], [3700n], [[1, 1]], 3700n);
    const meter = stats();
    expect(exactThreats(inp, 0, { step: 10n, stats: meter }).get(0)).toBe(2810n);
    expect(exactThreats(inp, 0, { step: 1n }).get(0)).toBe(2801n);
    expect(chainTally(withGift(inp, 1, 2900n), 0, 1)[0].order).toEqual([1, 0]);
    expect(meter.singletons).toBeLessThan(3);
  });

  it("keeps strict manifest ties exact above JavaScript's safe integer range", () => {
    const unit = 10n ** 20n;
    const inp = inputs([1900n * unit, 4700n * unit], [3700n * unit], [[1, 1]], 3700n * unit);
    expect(exactThreats(inp, 0).get(0)).toBe(2800n * unit + FINE);
    const reversed = inputs([4700n * unit, 1900n * unit], [3700n * unit], [[1, 1]], 3700n * unit);
    expect(exactThreats(reversed, 0).get(1)).toBe(2800n * unit);
  });

  it("finds a later narrow threat from an already-funded rival that the scan misses", async () => {
    const inp = seeded(119, FINE);
    expect(chainTally(inp, 2, 3)[0].order).toEqual([2, 6]);
    expect(sampledThreats(inp, 2).get(6)).toBeNull();
    expect(exactThreats(inp, 2).get(6)).toBe(130_000_000n);
    expect(threats(inp, 2)).toEqual(exhaustive(inp, 2, FINE));
    expect(await threatsAsync(inp, 2)).toEqual(threats(inp, 2));
    expect(threatOf(inp, 2, 6)).toBe(130_000_000n);
    expect(await threatOfAsync(inp, 2, 6)).toBe(130_000_000n);
    for (const dollars of [120n, 140n]) {
      expect(chainTally(withGift(inp, 2, dollars * 1_000_000n), 2, 3)[0].order).toContain(6);
    }
  });

  it("compares rivals across separated danger ranges rather than narrowing one coarse hit", () => {
    const inp = seeded(80, FINE);
    expect(sampledThreats(inp, 2).get(1)).toBe(210_000_000n);
    expect(exactThreats(inp, 2).get(1)).toBe(190_000_000n);
    expect(exactThreats(inp, 2)).toEqual(exhaustive(inp, 2, FINE));
    const kept = (d: bigint) =>
      chainTally(withGift(inp, 2, d * 1_000_000n), 2, 3)[0].order.includes(1);
    expect([190n, 230n, 240n, 250n, 290n, 300n].map(kept)).toEqual([
      false,
      false,
      true,
      false,
      false,
      true,
    ]);
  });

  it("matches exhaustive micro-USD donations, including all settling tiers and rounding", () => {
    for (let seed = 1; seed <= 5000; seed++) {
      const inp = seeded(seed);
      const first = seed % 3;
      expect(exactThreats(inp, first, { step: 1n }), `seed ${seed}, stage ${first}`)
        .toEqual(exhaustive(inp, first, 1n));
    }
  }, 120_000);

  it("matches exhaustive $10 donations with non-grid asks and weights", () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const inp = seeded(seed, FINE);
      inp.costs = inp.costs.map((c, i) => c > 0n ? c + BigInt((seed + i) % 17) : c);
      inp.weights = inp.weights.map((w, i) => w + BigInt((seed * i) % 13));
      const first = seed % 3;
      expect(exactThreats(inp, first), `seed ${seed}, stage ${first}`)
        .toEqual(exhaustive(inp, first, FINE));
    }
  }, 120_000);

  it("certifies both presence and absence at every donation in skipped intervals", () => {
    let checked = 0;
    for (let seed = 1; seed <= 1000; seed++) {
      const inp = seeded(seed);
      const first = seed % 3;
      exactThreats(inp, first, {
        step: 1n,
        certificate(r, lo, hi, absent, targets) {
          for (let d = lo; d <= hi; d++) {
            const after = chainTally(withGift(inp, r, d), first, first + 1)[0].order;
            expect(
              targets.filter((c) => !after.includes(c)),
              `seed ${seed}, rival ${r}, donation ${d}`,
            )
              .toEqual(absent);
            checked++;
          }
        },
      });
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("distinguishes no threat from a subject that is not currently funded", () => {
    const inp = inputs([30n, 50n, 0n], [40n], [[1, 0, 1]], 200n);
    expect(exactThreats(inp, 0, { step: 1n })).toEqual(new Map([[0, null]]));
    expect(exactThreats(inp, 0, { step: 1n, subject: 1 }).size).toBe(0);
    expect(() => exactThreats(inp, 0, { step: 0n })).toThrow(/positive/);
  });

  it("agrees with exhaustive checks after exact off-grid self-donations", () => {
    for (let seed = 1; seed <= 250; seed++) {
      const inp = seeded(seed, FINE), first = seed % 3;
      for (const c of chainTally(inp, first, first + 1)[0].order) {
        const given = withGift(inp, c, 10_000_001n);
        expect(exactThreats(given, first, { subject: c }).get(c), `seed ${seed}, subject ${c}`)
          .toBe(exhaustive(given, first, FINE).get(c));
      }
    }
  });

  it("uses exact candidate checks to retain suggestions the coarse checks missed", async () => {
    const cases = [
      { seed: 119, subject: 6, wanted: [{ usd: 2n * STEP, threat: null }] },
      {
        seed: 212,
        subject: 0,
        wanted: [{ usd: 2n * STEP, threat: 6n * STEP }, { usd: 5n * STEP, threat: null }],
      },
    ];
    for (const { seed, subject, wanted } of cases) {
      const inp = seeded(seed, STEP), first = seed % 3;
      const now = exhaustive(inp, first, FINE).get(subject)!;
      expect(now).not.toBeNull();
      expect(jumps(inp, first, subject)).toEqual(wanted);
      expect(await jumpsAsync(inp, first, subject)).toEqual(wanted);
      for (const suggestion of wanted) {
        const after = exhaustive(withGift(inp, subject, suggestion.usd), first, FINE).get(subject);
        expect(after).toBe(suggestion.threat);
        expect(after === null || (after !== undefined && after > now!)).toBe(true);
      }
    }
  });

  it("matches the exhaustive 60- and 96-initiative fixtures without enumerating their grid", () => {
    for (const keep of [60, 96] as const) {
      const inp = testRound(round, keep), meter = stats();
      const expected = new Map(
        Object.entries(realExpected[keep]).map((
          [c, d],
        ) => [Number(c), d === null ? null : BigInt(d)]),
      );
      expect(exactThreats(inp, 0, { stats: meter })).toEqual(expected);
      // Membership branching should avoid the former 15,000+ singleton fallbacks.
      expect(meter.singletons).toBeLessThan(100);
      const subject = keep === 60 ? 13 : 81;
      expect(exactThreats(inp, 0, { subject }).get(subject)).toBe(expected.get(subject));
    }
  });

  it("keeps one-row results identical and yields cancellable asynchronous work", async () => {
    const inp = seeded(17, FINE);
    const all = exactThreats(inp, 0);
    for (const [c, d] of all) expect(exactThreats(inp, 0, { subject: c }).get(c)).toBe(d);
    expect(await exactThreatsAsync(inp, 0)).toEqual(all);
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const work = exactThreatsAsync(testRound(round, 60), 0, {
      sliceMs: 0,
      signal: controller.signal,
    });
    controller.abort(reason);
    await expect(work).rejects.toBe(reason);
    await expect(exactThreatsAsync(inp, 0, { signal: controller.signal })).rejects.toBe(reason);
  });
});
