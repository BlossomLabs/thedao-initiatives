/** What the change log's job (./vote-changes-job.ts) decides by: where a checkpoint may
 * move to, when a replay from the beginning has to agree with it, and which entries one
 * confirms. */
import type { ChainBlock, StateSource } from "../../shared/vote/chain-states.ts";
import { type Change, changesSince } from "../../shared/vote/changes.ts";
import { type Checkpoint, toText } from "../../shared/vote/checkpoint.ts";
import type { ChangeCause } from "../../shared/vote/last-change.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { advance, genesis } from "../../shared/vote/quiet-ending.ts";
import {
  checkpointAt,
  type Round,
  type RoundSource,
  tallyTimes,
} from "../../shared/vote/replay-round.ts";
import {
  type changeLog,
  type Entry,
  HeadMoved,
  type LogHead,
  type Token,
} from "./vote-change-log.ts";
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
      const { block, timestamp } = await blockAt((await source.blockBefore(time)).block);
      const { hash } = await blockAt(block);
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

/** The moment of the log's first entry that the changes of a replay from the beginning
 * don't confirm, or null: they all are. */
export async function unconfirmedFrom(
  log: ReturnType<typeof changeLog>,
  { moment, picture, token }: LogHead & { token: Token },
  full: Round,
): Promise<number | null> {
  if (!moment) return null;
  const { changes } = changesSince(genesis(), full.input, 0, new Map(), moment);
  let first: number | null = null;
  for (let after: number | null = 0, i = 0; after !== null;) {
    const page: Awaited<ReturnType<typeof log.page>> = await log.page(after, 500);
    if (page.head.token !== token) throw new HeadMoved("change log: another run wrote to it");
    for (const e of page.entries) {
      first ??= e.moment;
      const c = changes[i++];
      if (!c || !confirms(c, e)) return e.moment;
    }
    after = page.next;
  }
  // The same moves can end at other awards: no entry says which of them it was.
  const end = changes.at(-1)?.picture ?? new Map();
  return toText([...end]) === toText([...picture]) ? null : first;
}

/** Whether the entry says what the change does, in all that a replay alone can tell: what
 * its asks' causes were isn't. */
function confirms(c: Change, e: Entry): boolean {
  const { moment, at, moved, amounts } = c;
  if (
    toText({ moment, at, moved, amounts, block: c.block }) !== toText({
      ...{ moment: e.moment, at: e.at, moved: e.moved, amounts: e.amounts },
      block: e.block.block,
    })
  ) return false;
  // With as many causes as an entry lists, some may have been left out.
  if (Math.max(c.causes.length, e.causes.length) >= MAX_CAUSES) return true;
  const told = (causes: (ChangeCause | LoggedCause)[]) =>
    causes.filter((x) => TOLD.has(x.kind)).map(toText).sort().join();
  return told(c.causes) === told(e.causes);
}
/** The causes a replay tells as they are logged. */
const TOLD = new Set<LoggedCause["kind"]>(
  ["ballot", "revoked", "back", "withdrawn", "settled", "pool"],
);
