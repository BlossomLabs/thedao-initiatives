/** One run of the change log's job (./vote-changes-job.ts), step by step. */
import { type ChainBlock, finalizedBlock } from "../../shared/vote/chain-states.ts";
import { changesSince, tellsFunded } from "../../shared/vote/changes.ts";
import {
  type Checkpoint,
  checkpointKey,
  ResumeError,
  sameCheckpoint,
} from "../../shared/vote/checkpoint.ts";
import { voteEnvironment } from "../../shared/vote/environment.ts";
import { roundDeployed, type VoteManifest } from "../../shared/vote/manifest.ts";
import { type Fold, genesis } from "../../shared/vote/quiet-ending.ts";
import {
  checkpointAt,
  ReplayError,
  replayRound,
  type Round,
  tallyTimes,
} from "../../shared/vote/replay-round.ts";
import type { Deps } from "../middleware/context.ts";
import { changeLog, type Entry, HeadMoved, type LogHead, type Token } from "./vote-change-log.ts";
import { memoStateCache, type StateMemo, type VoteRound } from "./vote-chain.ts";
import {
  advanced,
  checkIsDue,
  firstGone,
  firstUnlike,
  type JobSource,
  overNothing,
  type Pinned,
  wholeSource,
} from "./vote-changes-checks.ts";
import { entryWriter } from "./vote-changes-entry.ts";
import { changesLine } from "./vote-changes-line.ts";
import {
  checkpointPointer,
  dropCheckpoint,
  loadCheckpoint,
  roundPrefix,
  saveCheckpoint,
} from "./vote-checkpoint.ts";

/** The change log job's block states per database, by dataset, round and block hash
 * (memoStateCache). */
const jobStates = new WeakMap<Deno.Kv, StateMemo>();
const statesOf = (kv: Deno.Kv) => {
  let memo = jobStates.get(kv);
  if (!memo) jobStates.set(kv, memo = new Map());
  return memo;
};

export type JobDeps = Pick<Deps, "db" | "now" | "log"> & Partial<Pick<Deps, "maintenance">>;

type Head = LogHead & { token: Token };
export type Run = {
  deps: JobDeps;
  d: VoteRound;
  m: VoteManifest;
  src: JobSource;
  log: ReturnType<typeof changeLog>;
  /** The pinned head and the finalized block, as read at the start. */
  head: Pinned;
  final: Pinned;
  /** The log's head as this run knows it, and the checkpoint it goes on from. */
  at: Head;
  from: Checkpoint | null;
  /** The entries not final yet. */
  open: Entry[];
  key: string;
  now: number;
};

const say = (r: Run, e: unknown) => r.deps.log(changesLine(voteEnvironment(r.m), e));
const moved = () => new HeadMoved("change log: another run wrote to it");

/** Nothing is replayed or written once maintenance is on. */
const live = async ({ maintenance }: JobDeps) => {
  if (await maintenance?.on()) throw new Error("maintenance is on");
};
/** The log's head after a write of this run's: another run's is never taken over. */
const reread = async (r: Run, token: Token) => {
  const now = await r.log.head();
  if (now.token !== token) throw moved();
  r.at = now;
};
/** The pinned head is still canonical, so are the blocks read by number since. */
const confirm = async ({ src, head }: Run) => {
  const b = await src.confirmHead();
  if (b.block !== head.block || b.hash !== head.hash) throw new Error("the head changed");
};
const drop = async (r: Run) => {
  await live(r.deps);
  await dropCheckpoint(r.deps.db.kv, r.m);
};
/** Takes out the entries from `moment` on; a checkpoint that would then be past the log goes
 * in the same write. Entries that are final go only for a repair. */
const truncate = async (r: Run, moment: number, checkpoint: boolean, repair = false) => {
  await live(r.deps);
  const gone = checkpoint ? [checkpointPointer(r.m)] : [];
  // Nothing to take out from there: the next run looks at all of the log.
  if (checkpoint && moment > r.at.moment) await dropCheckpoint(r.deps.db.kv, r.m);
  await reread(r, await r.log.truncateFrom(moment, r.at.token, { repair, gone }));
  if (checkpoint) r.from = null;
};
/** What the log says up to a final block was compared with a replay: it stays. */
const markFinal = async (r: Run, { block, timestamp }: ChainBlock) => {
  await live(r.deps);
  await r.log.finalize(block, r.at.token, timestamp + 1);
};
const replay = async (r: Run, from: Checkpoint | null) => {
  await live(r.deps);
  // Final block states kept in the isolate too: a full replay reads one per ballot and
  // event block, every minute once S-Tier is tallied. The job's own memo, not the site's.
  const cache = memoStateCache(r.deps.db.kv, r.m, statesOf(r.deps.db.kv));
  return await replayRound(r.m, r.src, {
    now: r.now,
    cache: {
      get: cache.get,
      set: async (key, value) => {
        if (!await r.deps.maintenance?.on()) await cache.set(key, value);
      },
    },
    eventsFrom: r.m.opensAt,
    log: r.deps.log,
    ...(from ? { from } : {}),
  });
};
/** What is worked out from the checkpoint: one that can't be gone on from is dropped, and
 * the next run replays from the beginning. (The records and badge moves it was read against
 * may have been another node's: that costs a full replay. Nothing else read can.) */
const goingOn = async <T>(r: Run, work: () => T | Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (e) {
    const refused = e instanceof ResumeError || e instanceof ReplayError &&
        (e.code === "transcript_mismatch" || e.code === "burns_mismatch");
    if (r.from && refused) {
      say(r, `it can't be gone on from block ${r.from.block.block}: the checkpoint is dropped`);
      await drop(r);
    }
    throw e;
  }
};

/** The mark of a closed round whose log is whole and final: the checkpoint and the log's head
 * it was judged from, by their versions. */
type Over = { key: string; checkpoint: string | null; log: Token };
const overKey = (m: VoteManifest): Deno.KvKey => [...roundPrefix(m), "changes_over"];

/** Whether an earlier run found nothing left to do for the round, and neither its checkpoint
 * nor its log was written since (a dropped checkpoint still has the log checked again): a
 * run every minute then reads three keys, not the checkpoint. */
export async function isOver({ db: { kv } }: JobDeps, m: VoteManifest): Promise<boolean> {
  const mark = await kv.get<Over>(overKey(m));
  if (mark.value?.key !== checkpointKey(m)) return false;
  const [pointer, head] = await kv.getMany([checkpointPointer(m), changeLog(kv, m).at(null).key]);
  return pointer.versionstamp === mark.value.checkpoint && head.versionstamp === mark.value.log;
}

/** The log, the checkpoint and the blocks a run goes by, or null: there is nothing to do. */
export async function begin(deps: JobDeps, d: VoteRound): Promise<Run | null> {
  const { manifest: m } = d;
  const { kv } = deps.db;
  if (!roundDeployed(m)) return null;
  const { hash } = m.readAt ?? {};
  if (!m.readAt || !hash) throw new Error("the round isn't pinned to a head");
  const head: Pinned = { ...m.readAt, hash };
  if (head.timestamp < m.opensAt) return null;

  await live(deps);
  const log = changeLog(kv, m);
  await log.tidy();
  const at = await log.head();
  const pointer = await kv.get(checkpointPointer(m));
  const from = await loadCheckpoint(kv, m);
  const { entries: open, token } = await log.unfinal();
  if (token !== at.token) throw moved();
  const key = checkpointKey(m);
  const over = async () => {
    await kv.atomic().check(pointer, log.at(token))
      .set(overKey(m), { key, checkpoint: pointer.versionstamp, log: token } satisfies Over)
      .commit();
    return null;
  };
  // Closed, all of it final.
  if (from?.fold.settled.length === 3 && !open.length) return await over();
  // Closed without a pool, all of it final: a tier that settled would be in the log.
  const { checked } = at;
  if (!from && !at.moment && checked?.key === key && checked.ended) return await over();

  const src = wholeSource(d);
  const final = await finalizedBlock(src, head);
  if (!final?.hash) throw new Error("no finalized block");
  return {
    ...{ deps, d, m, src, log, head, at, from, open, key },
    final: { ...final, hash: final.hash },
    // The head's own time, whatever this clock says: the block is there.
    now: Math.max(deps.now(), head.timestamp + 1),
  };
}

/** How the log tells causes. 2: a price that moved asks is a `price` cause, no bare
 * `ask`s. 3: an event that changed money and moved nothing is an entry too (`quiet`). */
export const CAUSES_FORMAT = 3;
const formatKey = (m: VoteManifest): Deno.KvKey => [...roundPrefix(m), "causes_format"];

/** A log told in an older format is written again, all of it (a repair: readers see
 * `rewrites` go up once), from the beginning, with no checkpoint: a price may be told at
 * any entry. True: something was taken out, and the run stops there. */
export async function upgradeCauses(r: Run): Promise<boolean> {
  const { kv } = r.deps.db;
  if ((await kv.get<number>(formatKey(r.m))).value === CAUSES_FORMAT) return false;
  const page = await r.log.page(0, 1);
  if (page.head.token !== r.at.token) throw moved();
  const first = page.entries[0]?.moment ?? null;
  if (first !== null) {
    say(r, `entries from ${first} on are written again: causes format ${CAUSES_FORMAT}`);
    await truncate(r, first, true, true);
  }
  await live(r.deps);
  await kv.set(formatKey(r.m), CAUSES_FORMAT);
  return first !== null;
}

const canonical = async ({ src }: Run, b: Pick<ChainBlock, "block" | "hash">) =>
  (await src.blockAt(b.block)).hash === b.hash;

/** Takes out the entries whose block is gone, and marks those up to the checkpoint final (a
 * run cut short after it saved the checkpoint left them). The rest are marked once this run
 * has compared them. */
export async function settleOpen(r: Run): Promise<void> {
  const gone = await firstGone(r.src, r.open, r.head);
  if (gone) {
    await confirm(r);
    await truncate(r, gone.moment, r.from !== null && gone.moment <= r.from.fold.time);
    r.open = r.open.filter((e) => e.moment < gone.moment);
  }
  const { head, from, at, open } = r;
  if (
    at.moment > head.timestamp + 1 || (at.checked?.block ?? 0) > head.block ||
    (from?.block.block ?? 0) > head.block
  ) throw new Error("the head is behind what the log was checked at");
  if (from && !await canonical(r, from.block)) {
    say(r, `the checkpoint's block ${from.block.block} isn't canonical: replaying it all`);
    r.from = null;
  }
  if (r.from && open.some((e) => e.moment <= r.from!.fold.time)) await markFinal(r, r.from.block);
}

/** The log was walked up to the head. */
async function setChecked(r: Run, eth: string): Promise<void> {
  await confirm(r);
  await live(r.deps);
  const { block, timestamp: time, hash } = r.head;
  const ended = r.final.timestamp + 1 >= Math.max(...tallyTimes(r.m.schedule));
  const checked = { block, hash, time, eth, key: r.key, ...(ended ? { ended } : {}) };
  await reread(r, await r.log.setChecked(checked, r.at.token));
}

/** Saved only while the log is as this run left it: a checkpoint never ends up past it. */
async function save(r: Run, c: Checkpoint): Promise<boolean> {
  await live(r.deps);
  try {
    await saveCheckpoint(r.deps.db.kv, r.m, c, r.log.at(r.at.token));
    return true;
  } catch (e) {
    say(r, e); // The one before stands.
    return false;
  }
}

/** Whether nothing happened, since the last check and in the blocks that became final. Then
 * the checked block is the head, and the checkpoint goes over the blocks that hold nothing,
 * nor an entry (it would be past one that was never compared).
 * (The opening is no tally: before it, nothing is checked.) */
export async function quiet(r: Run): Promise<boolean> {
  const { m, src, head, final, from, at: { checked } } = r;
  const nothing = async (a: ChainBlock, b: ChainBlock) =>
    !tallyTimes(m.schedule).some((p) => p > a.timestamp + 1 && p <= b.timestamp + 1) &&
    (a.block === b.block || !await src.activity(a.block + 1, b.block));
  if (!from || !checked || checked.key !== r.key) return false;
  const eth = await src.ethBalances(head.block);
  if (
    checked.eth !== eth || !await canonical(r, checked) ||
    !await nothing({ ...checked, timestamp: checked.time }, head)
  ) return false;
  const further = final.block > from.block.block;
  const passed = r.open.some((e) => e.moment > from.fold.time && e.moment <= final.timestamp + 1);
  if (
    further && (passed || !await nothing(from.block, final) ||
      await src.ethBalances(final.block) !== await src.ethBalances(from.block.block))
  ) return false;
  if (checked.hash === head.hash) await confirm(r);
  else await setChecked(r, eth);
  if (further) await save(r, await goingOn(r, () => overNothing(m, from, final)));
  return true;
}

/** Replays to the head, from the checkpoint if there is one. Without one, the log is checked
 * against the replay: how it is repaired after a checkpoint was dropped. */
export async function replayHead(r: Run): Promise<Round> {
  const round = await goingOn(r, () => replay(r, r.from));
  if (round.head.block !== r.head.block) throw new Error("the replay is of another head");
  if (!r.from) {
    await keepConfirmed(r, round);
    await markFinal(r, r.final);
  }
  return round;
}

/** Takes out the entries a replay from the beginning doesn't confirm. */
async function keepConfirmed(r: Run, full: Round): Promise<void> {
  const { moment: upTo, token } = r.at;
  if (!upTo) return;
  const { changes } = changesSince(genesis(), full.input, 0, new Map(), upTo, {
    quiet: true,
  });
  const first = await firstUnlike(r.log, token, changes, { after: 0, upTo, before: new Map() });
  if (first !== null) await rewrite(r, first);
}
async function rewrite(r: Run, first: number): Promise<void> {
  say(r, `entries from ${first} on aren't the replay's: they are written again`);
  await truncate(r, first, true, true);
}

/** Appends what changed since the log's head, within the budget but one entry at least.
 * Returns the time the log was walked to: the head's, if nothing is left. */
export async function walk(r: Run, round: Round, budgetMs: number): Promise<number> {
  const judged = r.head.timestamp + 1;
  const ends = Date.now() + budgetMs;
  let cut = false;
  const { moment, picture } = r.at;
  const priors = new Map<number, Fold>();
  const { changes, reached } = await goingOn(
    r,
    () =>
      changesSince(r.from?.fold ?? genesis(), round.input, moment, picture, judged, {
        until: () => cut = Date.now() >= ends,
        from: (m, f) => priors.set(m, f),
        quiet: true,
      }),
  );
  const write = entryWriter(r.deps, r.d, r.src, {
    final: r.final,
    marks: !r.from,
    confirm: () => confirm(r),
    say: (e) => say(r, e),
    tellsFunded: (c, asks) => tellsFunded(priors.get(c.moment)!, round.input, c.moment, asks),
  });
  let written = 0;
  for (const c of changes) {
    if (written && Date.now() >= ends) return r.at.moment;
    const entry = await write(c);
    await live(r.deps);
    const token = await r.log.append(entry, c.picture, r.at.token);
    r.at = { ...r.at, moment: c.moment, picture: c.picture, token };
    written++;
  }
  if (cut) return reached;
  await setChecked(r, await r.src.ethBalances(r.head.block));
  return judged;
}

/** Moves the checkpoint to the newest final block the log was walked to: one that a replay
 * from the beginning gives too, where that is due, and whose blocks the log tells as they
 * are now that they are final: its entries up to there are marked. False: it was dropped
 * instead. */
export async function advance(r: Run, round: Round, walked: number): Promise<boolean> {
  const { m, from } = r;
  const target = await r.src.finalUpTo(r.final, walked);
  if (from && target.block <= from.block.block) return true;
  const next = await goingOn(r, () => advanced(round, target));
  if (!next) return true;
  if (from && checkIsDue(m, round, from.block, target)) {
    const full = await replay(r, null);
    if (!sameCheckpoint(next, checkpointAt(full, target))) {
      say(
        r,
        `ERROR: the checkpoint at block ${target.block} differs from the full replay: dropped`,
      );
      await drop(r);
      await keepConfirmed(r, full);
      return false;
    }
  }
  if (from) {
    // At the head a lagging node may have hidden a log.
    const [after, upTo] = [from.fold.time, target.timestamp + 1];
    const { picture: before } = await r.log.pictureAt(after);
    const { changes } = await goingOn(
      r,
      () => changesSince(from.fold, round.input, after, before, upTo, { quiet: true }),
    );
    const first = await firstUnlike(r.log, r.at.token, changes, { after, upTo, before });
    if (first !== null) {
      await rewrite(r, first);
      return false;
    }
  }
  if (await save(r, next) && from) await markFinal(r, target);
  return true;
}
