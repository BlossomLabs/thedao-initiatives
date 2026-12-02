/** A certified donation that protects membership in the tier settling now against
 * any one further donation, at integer micro-USD precision, including full coverage.
 * Amount selection is heuristic; every reported tier guarantee is proved. */
import { type ChainInputs, chainTally } from "./chain.ts";
import { maxWinningAsk } from "./entry.ts";
import { drive, driveAsync, FINE, withGift } from "./next-tier.ts";
import { exactThreatSearch, stats } from "./threat-formula.ts";

export type LockStatus = "locked" | "vulnerable" | "unfunded" | "unknown";
export type LockIn = { kind: "tier" | "covered"; usd: bigint };
export type LockMeter = {
  checks: number;
  intervals: number;
  coverageChecks: number;
  probes: number;
};
export const lockMeter = (): LockMeter => ({
  checks: 0,
  intervals: 0,
  coverageChecks: 0,
  probes: 0,
});
type Certification = {
  maxIntervals?: number;
  meter?: LockMeter;
  /** Try each rival's entry donation before the exact search (default on). */
  probe?: boolean;
};
type SearchOptions = Certification & {
  /** Grid for the proposed self-donation only. Threats always use every micro-USD. */
  step?: bigint;
  /** Total interval budget across candidates. Exhaustion never certifies a tier. */
  totalIntervals?: number;
};
type AsyncOptions = { sliceMs?: number; signal?: AbortSignal };
const MAX_INTERVALS = 4096;
const TOTAL_INTERVALS = 24_576;
/** Intervals into a proof before the quick rival-entry try. */
const PROBE_AFTER = 200;

const funded = (inp: ChainInputs, first: number, x: number) =>
  chainTally(inp, first, first + 1)[0].order.includes(x);
const valid = (inp: ChainInputs, first: number, x: number) =>
  Number.isInteger(first) && first >= 0 && first < 3 && Number.isInteger(x) && x >= 0 &&
  x < inp.m &&
  !inp.done.has(x) && !inp.withdrawn.has(x);

/** Prove the current subject's membership against every other rival's positive ask
 * reductions AND its zero-ask endpoint. Donations above full coverage have that same
 * endpoint. Further donations to the subject preserve its entry while its ask stays
 * positive; full coverage funds it directly. No monotonicity of rival threats is used.
 * Unknown is a work limit, never a safety verdict. */
export function* lockStatusSearch(
  inp: ChainInputs,
  first: number,
  x: number,
  options: Certification = {},
): Generator<void, LockStatus> {
  if (!valid(inp, first, x) || inp.costs[x] <= 0n) return "unfunded";
  const meter = options.meter ?? lockMeter();
  meter.checks++;
  const order = chainTally(inp, first, first + 1)[0].order;
  yield;
  const at = order.indexOf(x);
  if (at < 0) return "unfunded";
  // A rival disappearing can change later selections too. Test this separately
  // from the positive-ask formulas, even when it has no positive entry window.
  // Only rivals picked before the subject need it: the tally never reads a candidate
  // that is never picked (room only shrinks, so one fitting alone funds nothing more),
  // and one picked after the subject leaves the selections up to it unchanged.
  for (const r of order.slice(0, at)) {
    if (inp.costs[r] <= 0n || inp.done.has(r) || inp.withdrawn.has(r)) continue;
    const stays = funded(withGift(inp, r, inp.costs[r]), first, x);
    meter.coverageChecks++;
    yield;
    if (!stays) return "vulnerable";
  }
  const limit = options.maxIntervals ?? MAX_INTERVALS;
  if (limit <= 0) return "unknown";
  const work = stats();
  let displaced = false;
  const it = exactThreatSearch(inp, first, {
    step: 1n,
    subject: x,
    stats: work,
    certificate: (_r, _lo, _hi, absent) => {
      if (absent.includes(x)) displaced = true;
    },
  });
  // Once the proof turns out long, a quick try: each rival given just enough to be
  // picked. Most displacements start there, and one tally each finds them long before
  // the exact search does (it stops only at its first displacing interval). Finding
  // none proves nothing: the exact search goes on.
  let probed = options.probe === false;
  const picked = new Set(order);
  try {
    for (;;) {
      const before = work.intervals;
      const part = it.next();
      meter.intervals += work.intervals - before;
      if (part.done) return part.value.get(x) === null ? "locked" : "vulnerable";
      if (displaced) return "vulnerable";
      if (work.intervals >= limit) return "unknown";
      yield;
      if (!probed && work.intervals >= PROBE_AFTER) {
        probed = true;
        for (let r = 0; r < inp.m; r++) {
          // Those already picked take no entry donation: the coverage checks had them.
          if (
            picked.has(r) || inp.costs[r] <= 0n || inp.done.has(r) || inp.withdrawn.has(r)
          ) continue;
          const ask = maxWinningAsk(inp, first, r, first + 1);
          meter.probes++;
          if (ask <= 0n || ask >= inp.costs[r]) continue;
          const stays = funded(withGift(inp, r, inp.costs[r] - ask), first, x);
          yield;
          if (!stays) return "vulnerable";
        }
      }
    }
  } finally {
    it.return(new Map());
  }
}

/** Find a certified amount, not necessarily the smallest. A zero amount means the
 * subject is already protected. Covered is a full-funding fallback, not a claim that
 * no smaller donation can lock the tier. All tier amounts are verified exactly as
 * returned; rounding a verified amount afterwards would invalidate its certificate. */
export function* lockInSearch(
  inp: ChainInputs,
  first: number,
  x: number,
  options: SearchOptions = {},
): Generator<void, LockIn | undefined> {
  if (!valid(inp, first, x)) return undefined;
  const cost = inp.costs[x];
  if (cost <= 0n) return { kind: "covered", usd: 0n };
  const step = options.step ?? FINE;
  if (step <= 0n) throw new Error("The self-donation step must be positive");
  const meter = options.meter ?? lockMeter();
  const initialIntervals = meter.intervals;
  const total = options.totalIntervals ?? TOTAL_INTERVALS;
  const checked = new Map<bigint, LockStatus>();
  function* check(amount: bigint): Generator<void, LockStatus> {
    if (!checked.has(amount)) {
      const left = Math.max(0, total - (meter.intervals - initialIntervals));
      checked.set(
        amount,
        yield* lockStatusSearch(withGift(inp, x, amount), first, x, {
          meter,
          probe: options.probe,
          maxIntervals: Math.min(options.maxIntervals ?? MAX_INTERVALS, left),
        }),
      );
    }
    return checked.get(amount)!;
  }
  if ((yield* check(0n)) === "locked") return { kind: "tier", usd: 0n };
  const fallback: LockIn = { kind: "covered", usd: cost };
  const ask = maxWinningAsk(inp, first, x, first + 1);
  yield;
  if (ask <= 0n) return fallback;
  const short = cost > ask ? cost - ask : 0n;
  const start = short > step ? (short + step - 1n) / step : 1n;
  const top = (cost - 1n) / step;
  if (start > top) return fallback;

  // Try the entry amount, then find a certified upper candidate. If the almost-full
  // amount fails, try interior points too: protection is not assumed monotone.
  let best: bigint | undefined;
  for (
    const k of new Set([
      start,
      top,
      (start + top) / 2n,
      (3n * start + top) / 4n,
      (start + 3n * top) / 4n,
    ])
  ) {
    if (meter.intervals - initialIntervals >= total) break;
    if ((yield* check(k * step)) === "locked") {
      best = k;
      break;
    }
  }
  if (best === undefined) return fallback;
  // Binary probing is only a way to choose a smaller candidate. Unknown/false does
  // not exclude earlier safe intervals, so this never promises a minimum.
  let lo = start, hi = best;
  while (lo < hi && meter.intervals - initialIntervals < total) {
    const mid = (lo + hi) / 2n;
    if ((yield* check(mid * step)) === "locked") hi = mid;
    else lo = mid + 1n;
  }
  return { kind: "tier", usd: hi * step };
}

export const lockStatus = (
  inp: ChainInputs,
  first: number,
  x: number,
  options: Certification = {},
) => drive(lockStatusSearch(inp, first, x, options));
export const lockIn = (inp: ChainInputs, first: number, x: number, options: SearchOptions = {}) =>
  drive(lockInSearch(inp, first, x, options));
export function lockInAsync(
  inp: ChainInputs,
  first: number,
  x: number,
  options: SearchOptions & AsyncOptions = {},
): Promise<LockIn | undefined> {
  if (options.signal?.aborted) return Promise.reject(options.signal.reason);
  return driveAsync(lockInSearch(inp, first, x, options), options.sliceMs ?? 8, options.signal);
}

/** A lock-in in whole dollars, as pages show it: a tier amount exactly (none when it is
 * not whole dollars: rounding would break its certificate), full coverage rounded up
 * (still funds it). */
export type LockInUsd = { kind: "tier" | "covered"; usd: number };
export function lockInUsd(result: LockIn | undefined): LockInUsd | undefined {
  if (!result) return undefined;
  if (result.kind === "tier" && result.usd % 1_000_000n !== 0n) return undefined;
  const units = result.kind === "covered" ? result.usd + 999_999n : result.usd;
  const usd = Number(units / 1_000_000n);
  return Number.isSafeInteger(usd) ? { kind: result.kind, usd } : undefined;
}

/** Every initiative the live tally funds in the tier settling now, its lock-in in whole
 * dollars (null when none could be certified), one after another, yielding. */
export async function lockInsAsync(
  inp: ChainInputs,
  first: number,
  options: AsyncOptions = {},
): Promise<Map<number, LockInUsd | null>> {
  const out = new Map<number, LockInUsd | null>();
  for (const c of chainTally(inp, first, first + 1)[0].order) {
    out.set(c, lockInUsd(await lockInAsync(inp, first, c, options)) ?? null);
  }
  return out;
}
