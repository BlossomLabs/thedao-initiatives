/** Every change to TheDAO's ballot after a moment, in one forward pass over the replay's
 * fold (the spec's "The changes"): where ./last-change.ts replays backwards for the last
 * one. Each is compared with the ballot after the change before it, so the entries chain:
 * no move is recorded twice or lost. Pure: no chain, no KV. Browser and Deno. */
import { type Picture, ResumeError } from "./checkpoint.ts";
import { ballotOf, causesAt, type ChangeCause, diff, type LastChange } from "./last-change.ts";
import {
  advance,
  type Fold,
  type ReplayInput,
  type RoundState,
  view,
  windowEnds,
} from "./quiet-ending.ts";

/** One moment at which the ballot differs from the one before it, or a tier settles (or,
 * asked for, an event changed money and nothing moved: `moved` and `amounts` empty). */
export type Change = {
  /** The first second the ballot shows it: the one after a receipt's or a state's block,
   * or the cutoff a tier settled at. */
  moment: number;
  /** When it happened (unix seconds), as in `LastChange`. */
  at: number;
  /** The last block stamped before `moment`. */
  block: number;
  /** The block of the chain state its `ask` causes start from: the one sampled before
   * `block`. A price moves in no log, so what it did to the asks since then shows only
   * here. Absent when there is no `ask` cause. */
  since?: number;
  causes: ChangeCause[];
  moved: LastChange["moved"];
  amounts: number[];
  /** Those of `moved` that left the tiers because they ask $0: covered by donations, pledges
   * or a lower goal. Absent when there is none. */
  covered?: number[];
  /** The ballot after it. */
  picture: Picture;
};

/** The changes at the moments in (after, now], oldest first, and the last moment looked
 * at (`after` when there was none). `picture` is the ballot after the change before them.
 * A fold past a moment wanted is an error where the input shows it. With a tail of the
 * input (only what is stamped from `fold.time` on, after the state in force there,
 * `event: false`) it can't be seen: no moment wanted may then lie at or before
 * `fold.time`, or what was folded in is lost as a change without an error. `until` is
 * asked after each moment and stops the pass when true: go on from `reached`. */
export function changesSince(
  fold: Fold,
  input: ReplayInput,
  after: number,
  picture: Picture,
  now: number,
  opts: {
    until?: () => boolean;
    /** Told the fold each change was advanced from: what `tellsFunded` starts from. */
    from?: (moment: number, fold: Fold) => void;
    /** Also a change where an event changed an ask, the pool or a withdrawal and nothing
     * moved (a pledge to an initiative in no tier): the log keeps every money change. */
    quiet?: boolean;
  } = {},
): { changes: Change[]; reached: number } {
  const wanted = (t: number) => t > after && t <= now;
  // A receipt or state stamped t shows from t + 1, a settlement from its cutoff.
  const inputs = new Set(
    [...input.receipts, ...input.states.filter((x) => x.event)]
      .map((x) => x.timestamp + 1).filter(wanted),
  );
  const past = [...inputs, ...fold.settled.map((x) => x.at).filter(wanted)]
    .find((t) => t < fold.time);
  if (past !== undefined) {
    throw new ResumeError(`the replay is past ${past}, a moment wanted, at ${fold.time}`);
  }
  // Which cutoff a tier settles at is known only once there.
  const cutoffs = [0, 1, 2].flatMap((t) => windowEnds(input.schedule, t)).filter(wanted);
  // From the beginning, the replay has no ballot before the first chain state.
  const from = fold.time || (input.states.length ? input.states[0].timestamp + 1 : 0);

  const changes: Change[] = [];
  let [f, before, reached] = [fold, picture, after];
  for (const moment of [...new Set([...inputs, ...cutoffs])].sort((a, b) => a - b)) {
    if (moment < from) continue;
    const prior = f;
    f = advance(f, input, moment);
    const settles = f.settled.some((x) => x.at === moment);
    if (!settles && !inputs.has(moment)) continue;
    reached = moment;
    const st = view(f, input, moment);
    const current = ballotOf(st);
    const { moved, amounts } = diff(before, current);
    const changed = settles || moved.length > 0 || amounts.length > 0;
    // Only an event's moment can be a quiet one.
    const event = opts.quiet === true && !changed &&
      input.states.some((x) => x.event && x.timestamp === moment - 1);
    const told = changed || event ? causesAt(input, st, moment, f.firstBallots) : [];
    if (changed || event && told.some((x) => QUIET.has(x.kind))) {
      const free = coveredIn(st);
      const covered = moved.filter((x) => x.to === null && free.has(x.project))
        .map((x) => x.project);
      const causes = [
        ...told.filter((x) => x.kind !== "settled"),
        ...driftAt(input, moment, settles),
        ...told.filter((x) => x.kind === "settled"),
      ];
      const since = causes.some((x) => x.kind === "ask") ? sampledBefore(input, moment) : undefined;
      changes.push({
        moment,
        at: inputs.has(moment) ? moment - 1 : moment,
        block: blockBefore(input, moment),
        ...(since === undefined ? {} : { since }),
        causes,
        moved,
        amounts,
        ...(covered.length ? { covered } : {}),
        picture: current,
      });
      opts.from?.(moment, prior);
      before = current;
    }
    if (opts.until?.()) break;
  }
  return { changes, reached };
}

/** The causes an event tells that make a change of its own with `quiet`, though nothing
 * moved. */
const QUIET = new Set<ChangeCause["kind"]>(["ask", "pool", "withdrawn"]);

/** Asking $0: for good where a tier settled meanwhile, or now. */
const coveredIn = (st: RoundState): Set<number> =>
  new Set([
    ...st.live.covered,
    ...st.tiers.flatMap((t) => t.status === "settled" ? t.covered : []),
  ]);

/** The last block stamped before `moment`: the chain state in force, or a receipt's that
 * takes effect at it. (An earlier receipt's isn't read: a resumed run doesn't have it, and
 * the states hold the last block before every cutoff.) */
function blockBefore(input: ReplayInput, moment: number): number {
  return Math.max(
    ...input.states.filter((x) => x.timestamp < moment).map((x) => x.block),
    ...input.receipts.filter((x) => x.timestamp === moment - 1).map((x) => x.block),
  );
}

/** The index of the chain state a tally at `moment` reads: the last stamped before it. */
function readAt(input: ReplayInput, moment: number): number {
  let i = input.states.length - 1;
  while (i >= 0 && input.states[i].timestamp >= moment) i--;
  return i;
}

/** The block of the chain state before the one read at `moment`: what its ask causes
 * start from. */
function sampledBefore(input: ReplayInput, moment: number): number | undefined {
  const i = readAt(input, moment);
  return i > 0 ? input.states[i - 1].block : undefined;
}

/** The asks a price moved in a state no event's that a tally at `moment` reads first: a
 * ballot's block, or a cutoff's last block (`causesAt` tells an event's). Each against
 * the state before it. A resumed pass holds no state from before it but the checkpoint's
 * last (index 0: never told) and, where a later tally needs it, the checkpoint's block,
 * which no tally before it read: told as a replay from the beginning does. */
function driftAt(input: ReplayInput, moment: number, settles: boolean): ChangeCause[] {
  const { states } = input;
  const i = readAt(input, moment);
  if (i <= 0) return [];
  const [p, x] = [states[i - 1], states[i]];
  if (x.event) return [];
  // A ballot's block is read at its own moment; a cutoff's, unless a ballot's moment did.
  const first = x.timestamp === moment - 1 ||
    settles && !input.receipts.some((r) => r.timestamp === x.timestamp);
  if (!first) return [];
  const out: ChangeCause[] = [];
  for (let c = 0; c < Math.max(p.asks.length, x.asks.length); c++) {
    const [from, to] = [p.asks[c] ?? 0n, x.asks[c] ?? 0n];
    if (from !== to) out.push({ kind: "ask", project: c, from, to });
  }
  return out;
}

/** Whether the asks of the state the tally at `moment` reads would, as `asks` instead, give
 * another funded set to the tier settling there (or settling at `moment` itself): what can
 * extend its window. Asks other tiers' previews alone never are. `prior`: the fold the
 * change was advanced from (`changesSince`'s `from`). */
export function tellsFunded(
  prior: Fold,
  input: ReplayInput,
  moment: number,
  asks: Map<number, bigint>,
): boolean {
  const i = readAt(input, moment);
  if (i < 0) return false;
  const x = input.states[i];
  const other = {
    ...input,
    states: input.states.map((y, k) =>
      k === i ? { ...x, asks: x.asks.map((a, c) => asks.get(c) ?? a) } : y
    ),
  };
  const funded = (st: RoundState) =>
    st.tiers.flatMap((t) =>
      t.status === "settling" || (t.status === "settled" && t.at === moment)
        ? [`${t.tier}:${[...t.funded].sort((a, b) => a - b)}`]
        : []
    ).join(" ");
  return funded(view(prior, input, moment)) !== funded(view(prior, other, moment));
}
