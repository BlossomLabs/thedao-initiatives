import type { ChainInputs } from "../../shared/vote/chain.ts";
import { chainTally } from "../../shared/vote/chain.ts";
import { withGift } from "../../shared/vote/next-tier.ts";
import { effectiveRanks } from "../../vote/shared/ranks.ts";
import type roundFixture from "../../shared/vote/fixtures/test-round-2026-11-15.json";

export function inputs(
  costs: bigint[],
  weights: bigint[],
  ballots: number[][],
  pool: bigint,
): ChainInputs {
  return {
    m: costs.length,
    costs,
    weights,
    ballots,
    poolUsd: pool,
    spent: 0n,
    voters: weights.map((_, i) => String(i)),
    ranks: ballots.map((b) => effectiveRanks(b, costs.length)),
    done: new Set(),
    withdrawn: new Set(),
  };
}

export function seeded(seed: number, unit = 1n): ChainInputs {
  let a = seed >>> 0;
  const random = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
  const m = int(2, 8), n = int(1, 8);
  const costs = Array.from({ length: m }, () => BigInt(int(1, 40)) * unit);
  const weights = Array.from({ length: n }, () => BigInt(int(0, 25)) * unit);
  const ballots = Array.from({ length: n }, () => {
    const groups = Array.from({ length: m }, () => int(0, 4));
    return groups.map((t) =>
      t === 4 ? 255 : t === 0 ? 0 : 1 + groups.filter((u) => u > 0 && u < t).length
    );
  });
  const inp = inputs(costs, weights, ballots, BigInt(int(1, 100)) * unit);
  if (seed % 7 === 0) inp.withdrawn = new Set([int(0, m - 1)]);
  if (seed % 11 === 0) inp.done = new Set([int(0, m - 1)]);
  if (seed % 13 === 0) inp.costs[int(0, m - 1)] = 0n;
  inp.spent = BigInt(int(0, Number(inp.poolUsd / unit))) * unit;
  return inp;
}

export function testRound(round: typeof roundFixture, keep?: number): ChainInputs {
  const accepted = round.accepted as Record<string, string>;
  const voters = Object.keys(accepted).sort((a, b) => Number(a) - Number(b));
  let ballots = voters.map((v) => {
    const h = accepted[v];
    return Array.from(
      { length: (h.length - 2) / 2 },
      (_, i) => parseInt(h.slice(2 + 2 * i, 4 + 2 * i), 16),
    );
  });
  let costs = round.asks.map((a) => BigInt(a));
  if (keep) {
    const placed = costs.map((_, c) => ballots.filter((b) => b[c] !== 0 && b[c] !== 255).length);
    const idx = [...costs.keys()].sort((a, b) => placed[b] - placed[a]).slice(0, keep).sort((
      a,
      b,
    ) => a - b);
    ballots = ballots.map((b) => idx.map((c) => b[c]));
    costs = idx.map((c) => costs[c]);
  }
  const inp = inputs(costs, voters.map(() => BigInt(round.share)), ballots, BigInt(round.poolUsd));
  inp.voters = voters;
  return inp;
}

/** Independent oracle: every permitted donation, full production tally each time. */
export function exhaustive(inp: ChainInputs, first: number, step: bigint) {
  const greens = chainTally(inp, first, first + 1)[0].order;
  const best = new Map<number, bigint | null>(greens.map((c) => [c, null]));
  for (let r = 0; r < inp.m; r++) {
    if (inp.done.has(r) || inp.withdrawn.has(r)) continue;
    for (let d = step; d < inp.costs[r]; d += step) {
      const after = chainTally(withGift(inp, r, d), first, first + 1)[0].order;
      for (const c of greens) {
        if (c === r || after.includes(c)) continue;
        const old = best.get(c)!;
        if (old === null || old > d) best.set(c, d);
      }
    }
  }
  return best;
}
