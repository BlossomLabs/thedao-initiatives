/** Exact single-rival threats on an integer donation grid ($10 by default).
 * Algebraic entry windows share one baseline tally. Interval payment bounds and
 * exhaustive possible-winner branches certify membership; unresolved intervals split.
 * See scripts/threat-formula/README.md for the proof, validation and benchmarks. */
import { type ChainInputs, chainTally, stageLevel } from "./chain.ts";
import { cumulativeDeductions } from "./stage.ts";
import { drive, driveAsync, FINE } from "./next-tier.ts";

type Prefix = {
  weights: bigint[];
  remaining: number[];
  room: bigint;
  level: number;
};
type Window = { rival: number; lo: bigint; hi: bigint; prefix: Prefix };
type Payment = { candidate: number; level: number };
type Node = { lo: bigint; hi: bigint; path: Payment[]; level: number };
type Approvers = (level: number, candidate: number) => number[];

export type Stats = {
  windows: number;
  intervals: number;
  splits: number;
  singletons: number;
  payments: number;
  decisions: number;
  maxPending: number;
  branches: number;
  byRival: Record<number, { intervals: number; singletons: number }>;
};
export const stats = (): Stats => ({
  windows: 0,
  intervals: 0,
  splits: 0,
  singletons: 0,
  payments: 0,
  decisions: 0,
  maxPending: 0,
  branches: 0,
  byRival: {},
});

export type Options = {
  /** Positive integer micro-USD; defaults to $10. Full coverage is excluded. */
  step?: bigint;
  /** Omit to calculate every currently funded initiative. */
  subject?: number;
  stats?: Stats;
  /** Test/debug certificates, including the internal rival. Never expose in the UI. */
  certificate?: (
    rival: number,
    lo: bigint,
    hi: bigint,
    absent: number[],
    targets: number[],
  ) => void;
};

const min = (a: bigint, b: bigint) => a < b ? a : b;
const max = (a: bigint, b: bigint) => a > b ? a : b;
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** All first-selection windows share snapshots of ONE unchanged baseline tally.
 * Before r is selected, reducing its positive ask affects no other payment. At a
 * decision point its selection predicate is exactly d >= cost[r] - winningAsk.
 * Subtract the donations that would already have selected it at an earlier point.
 * Keep opening ranks even when no original ask fits (a reduced one might fit). */
function windows(inp: ChainInputs, first: number, step: bigint): Window[][] {
  const { costs, ranks, m } = inp;
  const out: Window[][] = Array.from({ length: m }, () => []);
  const lower = costs.map((c) => c > 0n ? ((c - 1n) / step + 1n) * step : step);
  let remaining = costs.map((_, c) => c).filter((c) =>
    costs[c] > 0n && !inp.done.has(c) && !inp.withdrawn.has(c)
  );
  const weights = [...inp.weights];
  let room = inp.poolUsd - inp.spent;
  let level = 1;
  const last = Math.min(m, stageLevel(inp, first));
  for (;;) {
    const support = Array<bigint>(m).fill(0n);
    for (const c of remaining) {
      for (let i = 0; i < weights.length; i++) {
        if (ranks[i][c] <= level) support[c] += weights[i];
      }
    }
    let best = -1;
    for (const c of remaining) {
      if (costs[c] > room || costs[c] > support[c]) continue;
      if (
        best < 0 || support[c] > support[best] ||
        (support[c] === support[best] && costs[c] < costs[best])
      ) best = c;
    }
    let prefix: Prefix | undefined;
    for (const r of remaining) {
      if (best >= 0 && support[r] < support[best]) continue;
      let ask = min(support[r], room);
      if (best >= 0 && best !== r && support[r] === support[best]) {
        ask = min(ask, costs[best] - (r < best ? 0n : 1n));
      }
      if (ask <= 0n) continue;
      const lo = max(step, ceil(max(0n, costs[r] - ask), step) * step);
      if (lo >= lower[r]) continue;
      prefix ??= { weights: [...weights], remaining, room, level };
      out[r].push({ rival: r, lo, hi: lower[r] - step, prefix });
      lower[r] = lo;
    }
    if (best < 0) {
      if (level >= last) break;
      level++;
    } else {
      const payers = weights.map((_, i) => i).filter((i) => ranks[i][best] <= level);
      const deductions = cumulativeDeductions(payers.map((i) => weights[i]), costs[best]);
      payers.forEach((i, k) => weights[i] -= deductions[k]);
      room -= costs[best];
      remaining = remaining.filter((c) => c !== best);
    }
  }
  // Later baseline points own the smallest donations; visit those first.
  return out.map((ws) => ws.reverse());
}

/** Enclose the EXACT remaining integer weights after a proportional payment.
 * A cumulative-floor deduction differs from w*q/S by less than one micro-USD.
 * Thus remaining weight lies between floor(w*(S-q)/S) and ceil of the same.
 * This expression increases with w and the OTHER payers' sum, and decreases with q
 * wherever payment is affordable. Clamp the lower bound to zero outside that region.
 * Singletons use the actual cumulative deductions, preserving every rounding tie. */
function pay(
  low: bigint[],
  high: bigint[],
  payers: number[],
  qlo: bigint,
  qhi: bigint,
  exact: boolean,
): void {
  if (exact) {
    const deductions = cumulativeDeductions(payers.map((i) => low[i]), qlo);
    payers.forEach((i, k) => low[i] = high[i] = low[i] - deductions[k]);
    return;
  }
  let slo = 0n, shi = 0n;
  for (const i of payers) {
    slo += low[i];
    shi += high[i];
  }
  for (const i of payers) {
    low[i] = slo > qhi ? low[i] * (slo - qhi) / slo : 0n;
    high[i] = shi > qlo ? ceil(high[i] * (shi - qlo), shi) : 0n;
  }
}

type Verdict =
  | { absent: number[] }
  | { path: Payment[]; level: number; boundary?: bigint };

/** Prove a common selection path over the entire interval, or return the already
 * proved prefix for both children. Replaying only its payments avoids repeating
 * candidate comparisons when a later decision needs a smaller interval. */
function certify(
  inp: ChainInputs,
  window: Window,
  node: Node,
  targets: number[],
  last: number,
  meter: Stats,
  approvers: Approvers,
  branchDepth = 0,
): Verdict {
  const { costs } = inp;
  const { rival, prefix } = window;
  const { lo, hi } = node;
  const exact = lo === hi;
  const low = [...prefix.weights], high = [...prefix.weights];
  const picked = new Set([rival]);
  let roomLo = prefix.room - costs[rival] + lo;
  let roomHi = prefix.room - costs[rival] + hi;
  pay(low, high, approvers(prefix.level, rival), costs[rival] - hi, costs[rival] - lo, exact);
  meter.payments++;
  for (const { candidate: c, level } of node.path) {
    pay(low, high, approvers(level, c), costs[c], costs[c], exact);
    picked.add(c);
    roomLo -= costs[c];
    roomHi -= costs[c];
    meter.payments++;
  }
  const path = [...node.path];
  let remaining = prefix.remaining.filter((c) => !picked.has(c));
  let level = node.level;
  for (;;) {
    if (targets.every((c) => picked.has(c))) return { absent: [] };
    meter.decisions++;
    const sl = Array<bigint>(inp.m).fill(0n), sh = Array<bigint>(inp.m).fill(0n);
    const possible: number[] = [];
    for (const c of remaining) {
      if (costs[c] > roomHi) continue;
      for (const i of approvers(level, c)) {
        sl[c] += low[i];
        sh[c] += high[i];
      }
      if (sh[c] >= costs[c]) possible.push(c);
    }
    if (!possible.length) {
      if (level >= last) return { absent: targets.filter((c) => !picked.has(c)) };
      level++;
      continue;
    }
    // Try the greatest lower support first. This is only an ordering heuristic;
    // every possible competitor must be excluded by an exact interval bound.
    possible.sort((a, b) =>
      sl[a] > sl[b]
        ? -1
        : sl[a] < sl[b]
        ? 1
        : costs[a] < costs[b]
        ? -1
        : costs[a] > costs[b]
        ? 1
        : a - b
    );
    const beats = (b: number, c: number) => {
      let diff = sl[b] - sh[c];
      if (diff < 0n) {
        // Common supporters cancel exactly, even when their weights vary.
        diff = 0n;
        for (let i = 0; i < low.length; i++) {
          const backsB = inp.ranks[i][b] <= level, backsC = inp.ranks[i][c] <= level;
          if (backsB && !backsC) diff += low[i];
          else if (backsC && !backsB) diff -= high[i];
        }
      }
      return diff > 0n || (diff === 0n &&
        (costs[b] < costs[c] || (costs[b] === costs[c] && b < c)));
    };
    const eligible = possible.filter((c) => costs[c] <= roomLo && sl[c] >= costs[c]);
    let best = -1;
    for (const b of eligible) {
      if (possible.every((c) => c === b || beats(b, c))) {
        best = b;
        break;
      }
    }
    if (best < 0) {
      if (exact) throw new Error("Unresolved singleton: interval arithmetic disagrees with tally");
      // Some candidate is certainly eligible, so a pick must happen. Explore every
      // candidate that could win if there are just two. An identical result on all
      // branches proves membership without resolving microscopic payment ties.
      // These speculative paths are never reused after an unsuccessful proof.
      if (eligible.length && branchDepth < 2) {
        const contenders = possible.filter((c) => !eligible.some((b) => b !== c && beats(b, c)));
        if (contenders.length === 2) {
          let absent: number[] | undefined;
          let agrees = true;
          for (const c of contenders) {
            meter.branches++;
            const result = certify(
              inp,
              window,
              {
                lo,
                hi,
                level,
                path: [...path, { candidate: c, level }],
              },
              targets,
              last,
              meter,
              approvers,
              branchDepth + 1,
            );
            if (
              !("absent" in result) || (absent !== undefined &&
                (absent.length !== result.absent.length ||
                  absent.some((x, i) => x !== result.absent[i])))
            ) {
              agrees = false;
              break;
            }
            absent = result.absent;
          }
          if (agrees && absent !== undefined) return { absent };
        }
      }
      // Pool affordability is affine in d, so split at its exact boundary when
      // available. Support/payment ambiguities fall back to interval subdivision.
      const c = possible.find((c) => costs[c] > roomLo && costs[c] <= roomHi);
      return { path, level, boundary: c === undefined ? undefined : lo + costs[c] - roomLo };
    }
    pay(low, high, approvers(level, best), costs[best], costs[best], exact);
    path.push({ candidate: best, level });
    meter.payments++;
    picked.add(best);
    remaining = remaining.filter((c) => c !== best);
    roomLo -= costs[best];
    roomHi -= costs[best];
  }
}

export function* exactThreatSearch(
  inp: ChainInputs,
  first: number,
  options: Options = {},
): Generator<void, Map<number, bigint | null>> {
  const step = options.step ?? FINE;
  if (step <= 0n) throw new Error("The donation step must be positive");
  const meter = options.stats ?? stats();
  const greens = chainTally(inp, first, first + 1)[0].order.filter((c) =>
    options.subject === undefined || c === options.subject
  );
  const best = new Map<number, bigint | null>(greens.map((c) => [c, null]));
  yield;
  if (!greens.length) return best;
  const all = windows(inp, first, step);
  yield;
  const last = Math.min(inp.m, stageLevel(inp, first));
  // Keep only the most recently used level per candidate. Precomputing every
  // level would require O(m² × voters) storage when B-Tier opens all ranks.
  const cached: ({ level: number; voters: number[] } | undefined)[] = [];
  const approvers: Approvers = (level, c) => {
    if (cached[c]?.level !== level) {
      const voters: number[] = [];
      for (let i = 0; i < inp.weights.length; i++) {
        if (inp.ranks[i][c] <= level) voters.push(i);
      }
      cached[c] = { level, voters };
    }
    return cached[c]!.voters;
  };
  for (const ws of all) {
    for (const window of ws) {
      meter.windows++;
      const pending: Node[] = [{
        lo: window.lo,
        hi: window.hi,
        path: [],
        level: window.prefix.level,
      }];
      while (pending.length) {
        meter.maxPending = Math.max(meter.maxPending, pending.length);
        const node = pending.pop()!;
        // Already selected in the unchanged prefix => cannot be displaced here.
        const targets = greens.filter((c) =>
          c !== window.rival &&
          window.prefix.remaining.includes(c) && (best.get(c) === null || best.get(c)! > node.lo)
        );
        if (!targets.length) continue;
        let limit = node.lo;
        for (const c of targets) limit = max(limit, best.get(c) ?? (node.hi + step));
        node.hi = min(node.hi, limit - step);
        meter.intervals++;
        const rm = meter.byRival[window.rival] ??= { intervals: 0, singletons: 0 };
        rm.intervals++;
        if (node.lo === node.hi) {
          meter.singletons++;
          rm.singletons++;
        }
        const result = certify(inp, window, node, targets, last, meter, approvers);
        if ("absent" in result) {
          for (const c of result.absent) best.set(c, node.lo);
          options.certificate?.(window.rival, node.lo, node.hi, result.absent, targets);
        } else {
          meter.splits++;
          const middle = result.boundary === undefined
            ? ((node.lo / step + node.hi / step) / 2n + 1n) * step
            : ceil(result.boundary, step) * step;
          if (middle <= node.lo || middle > node.hi) throw new Error("Invalid interval split");
          // Stack order visits donations from smallest to largest within a rival.
          pending.push({ lo: middle, hi: node.hi, path: result.path, level: result.level });
          pending.push({ lo: node.lo, hi: middle - step, path: result.path, level: result.level });
        }
        yield;
      }
    }
  }
  return best;
}

export function exactThreats(inp: ChainInputs, first: number, options: Options = {}) {
  return drive(exactThreatSearch(inp, first, options));
}

export function exactThreatsAsync(
  inp: ChainInputs,
  first: number,
  options: Options & { sliceMs?: number; signal?: AbortSignal } = {},
) {
  if (options.signal?.aborted) return Promise.reject(options.signal.reason);
  return driveAsync(exactThreatSearch(inp, first, options), options.sliceMs ?? 8, options.signal);
}
