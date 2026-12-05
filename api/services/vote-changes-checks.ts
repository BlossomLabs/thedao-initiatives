/** What the change log's job (./vote-changes-job.ts) decides by: where a checkpoint may
 * move to, when a replay from the beginning has to agree with it, and which entries one
 * confirms. */
import type { ChainBlock, StateSource } from "../../shared/vote/chain-states.ts";
import type { Change } from "../../shared/vote/changes.ts";
import { type Checkpoint, type Picture, toText } from "../../shared/vote/checkpoint.ts";
import type { ChangeCause } from "../../shared/vote/last-change.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { advance } from "../../shared/vote/quiet-ending.ts";
import {
  checkpointAt,
  type Round,
  type RoundSource,
  tallyTimes,
} from "../../shared/vote/replay-round.ts";
import { type changeLog, type Entry, HeadMoved, type Token } from "./vote-change-log.ts";
import type { LoggedCause } from "./vote-changes.ts";
import type { VoteRound } from "./vote-chain.ts";

/** A block known by its hash. */
export type Pinned = Required<ChainBlock>;
/** The most causes one entry lists. */
export const MAX_CAUSES = 100;

export type JobSource =
  & RoundSource
  & Required<
    Pick<StateSource, "finalized" | "blockAt" | "confirmHead" | "activity" | "ethBalances">
  >
  & { finalUpTo(final: Pinned, time: number): Promise<Pinned> };

/** Everything a run reads, with one finalized block however often it is asked for. */
export function wholeSource({ source, chain }: VoteRound): JobSource {
  if (!source) throw new Error("no chain state source");
  const { finalized, blockAt, activity, ethBalances } = source;
  if (!finalized || !blockAt || !activity || !ethBalances) {
    throw new Error("the chain state source lacks what the change log needs");
  }
  let final: Promise<ChainBlock> | undefined;
  return {
    ...source,
    blockAt,
    activity,
    ethBalances,
    finalized: () => final ??= finalized(),
    confirmHead: source.confirmHead ?? source.head,
    ballots: (after, exactFrom) => chain.ballots(after, exactFrom),
    committed: (block, tokenIds) => chain.committed(block, tokenIds),
    rulesHistory: (after) => chain.rulesHistory(after),
    /** The newest block at or before `final` whose own moment is at or before `time`. */
    async finalUpTo(final, time) {
      if (final.timestamp + 1 <= time) return final;
      const { block, timestamp, hash } = await blockAt((await source.blockBefore(time)).block);
      if (!hash || timestamp >= time || block > final.block) {
        throw new Error(`no final block before ${time}`);
      }
      return { block, timestamp, hash };
    },
  };
}

/** The first of the entries (not final ones, oldest first) whose block is gone, as the node
 * says up to `head`: the caller confirms that the head is still canonical. */
export async function firstGone(src: JobSource, open: Entry[], head: Pinned) {
  const numbers = new Set(open.flatMap(({ block: { block } }) => [block, block + 1]));
  const now = new Map(
    await Promise.all(
      [...numbers].filter((n) => n <= head.block)
        .map(async (n) => [n, await src.blockAt(n)] as const),
    ),
  );
  return open.find(({ block: { block, hash }, moment }) => {
    // Past the head, its block would be later than the head: not the one the entry is of.
    if (block > head.block) return moment <= head.timestamp + 1;
    const [same, next] = [now.get(block), now.get(block + 1)];
    // A settlement also falls with a block that came before its cutoff after all.
    return same && same.hash !== hash || next && next.timestamp < moment;
  });
}

/** The checkpoint `round` gives at a final block, or null while there is none yet: no pool
 * known from before the block. */
export function advanced(round: Round, target: Pinned): Checkpoint | null {
  if (!round.basis.from) {
    const last = round.input.states
      .filter((x) => x.block < target.block || x.block === target.block && x.event).at(-1);
    if (!last?.poolInitialized) return null;
  }
  return checkpointAt(round, target);
}

/** The checkpoint at a later block, nothing having happened in between. */
export function overNothing(m: VoteManifest, from: Checkpoint, block: Pinned): Checkpoint {
  const states = [{ ...from.lastState, event: false }];
  const input = { schedule: m.schedule, m: m.slugs.length, states, receipts: [] };
  return { ...from, block, fold: advance(from.fold, input, block.timestamp + 1) };
}

/** Whether the blocks after `from` up to `target` hold anything that could change the vote,
 * a tally or an event, from S-Tier's first tally on. */
export function checkIsDue(
  m: VoteManifest,
  { input }: Round,
  from: ChainBlock,
  target: ChainBlock,
): boolean {
  const [a, b] = [from.timestamp + 1, target.timestamp + 1];
  if (b < m.schedule.firstTallyAt[0]) return false;
  const within = (x: { block: number }) => x.block > from.block && x.block <= target.block;
  return tallyTimes(m.schedule).some((p) => p > a && p <= b) || input.receipts.some(within) ||
    input.states.some((x) => x.event && within(x));
}

/** The first moment after `after`, up to `upTo`, at which the log isn't what `changes` (all
 * of a replay's in there) say: an entry that differs, is missing or is one too many. Null:
 * it is. `before` is the ballot at `after`. */
export async function firstUnlike(
  log: ReturnType<typeof changeLog>,
  token: Token,
  changes: Change[],
  span: { after: number; upTo: number; before: Picture },
): Promise<number | null> {
  const same = (read: Token) => {
    if (read !== token) throw new HeadMoved("change log: another run wrote to it");
  };
  const entries: Entry[] = [];
  for (let after: number | null = span.after; after !== null;) {
    const page: Awaited<ReturnType<typeof log.page>> = await log.page(after, 500);
    same(page.head.token);
    entries.push(...page.entries.filter((e) => e.moment <= span.upTo));
    after = (page.entries.at(-1)?.moment ?? Infinity) < span.upTo ? page.next : null;
  }
  for (let i = 0; i < Math.max(changes.length, entries.length); i++) {
    const [c, e] = [changes[i], entries[i]];
    if (!c || !e || !confirms(c, e)) {
      return Math.min(c?.moment ?? Infinity, e?.moment ?? Infinity);
    }
  }
  // The same moves can end at other awards: no entry says which of them it was.
  const end = await log.pictureAt(span.upTo);
  same(end.token);
  const picture = changes.at(-1)?.picture ?? span.before;
  return toText([...picture]) === toText([...end.picture]) ? null : entries[0]?.moment ?? null;
}

/** Whether the entry says what the change does, in all that a replay alone can tell: of an
 * ask, only whose it is. */
export function confirms(c: Change, e: Entry): boolean {
  const { moment, at, moved, amounts, covered = [] } = c;
  if (
    toText({ moment, at, moved, amounts, covered, block: c.block }) !== toText({
      ...{ moment: e.moment, at: e.at, moved: e.moved, amounts: e.amounts },
      ...{ covered: e.covered ?? [], block: e.block.block },
    })
  ) return false;
  // An ask no log explains is logged as the replay tells it.
  const asks = new Set(c.causes.map(toText));
  if (e.causes.some((x) => x.kind === "ask" && !asks.has(toText(x)))) return false;
  // And a price's asks start where the replay's do: from the same state sampled before.
  const starts = new Map(c.causes.flatMap((x) => x.kind === "ask" ? [[x.project, x.from]] : []));
  if (
    e.causes.some((x) => x.kind === "price" && x.asks.some((a) => starts.get(a.project) !== a.from))
  ) return false;
  const [told, logged] = [tellable(c.causes), tellable(e.causes)];
  // An entry that couldn't hold them all tells some of them.
  return [...logged].every((x) => told.has(x)) && (Boolean(e.left) || told.size === logged.size);
}
/** Causes as a replay and the log tell them alike: every ask's cause names its project (a
 * price, each ask it moved). */
const tellable = (causes: (ChangeCause | LoggedCause)[]) =>
  new Set(
    causes.flatMap((x) =>
      x.kind === "price"
        ? x.asks.map((a) => `ask ${a.project}`)
        : "project" in x && x.kind !== "withdrawn"
        ? [`ask ${x.project}`]
        : [toText(x)]
    ),
  );
