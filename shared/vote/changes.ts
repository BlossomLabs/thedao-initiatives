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

/** One moment at which the ballot differs from the one before it, or a tier settles. */
export type Change = {
  /** The first second the ballot shows it: the one after a receipt's or a state's block,
   * or the cutoff a tier settled at. */
  moment: number;
  /** When it happened (unix seconds), as in `LastChange`. */
  at: number;
  /** The last block stamped before `moment`. */
  block: number;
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
  opts: { until?: () => boolean } = {},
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
    f = advance(f, input, moment);
    const settles = f.settled.some((x) => x.at === moment);
    if (!settles && !inputs.has(moment)) continue;
    reached = moment;
    const st = view(f, input, moment);
    const current = ballotOf(st);
    const { moved, amounts } = diff(before, current);
    if (settles || moved.length || amounts.length) {
      const free = coveredIn(st);
      const covered = moved.filter((x) => x.to === null && free.has(x.project))
        .map((x) => x.project);
      changes.push({
        moment,
        at: inputs.has(moment) ? moment - 1 : moment,
        block: blockBefore(input, moment),
        causes: causesAt(input, st, moment, f.firstBallots),
        moved,
        amounts,
        ...(covered.length ? { covered } : {}),
        picture: current,
      });
      before = current;
    }
    if (opts.until?.()) break;
  }
  return { changes, reached };
}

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
