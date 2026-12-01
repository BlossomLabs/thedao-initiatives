/** The job that writes the change log (the spec's "The job"). Once a minute and for each
 * environment it decides whether anything happened, replays from the checkpoint, appends
 * what changed on TheDAO's ballot and moves the checkpoint on. What keeps it right:
 *
 * - A run reads one pinned head and one finalized block, at its start, and nothing it
 *   writes is based on another.
 * - The log is written from one head (its token) only: a run another one overtook is refused.
 * - The checkpoint holds finalized blocks only and never passes what the log was walked to.
 *   From S-Tier's first tally on, only one that equals a replay from the beginning is saved.
 * - A run with no checkpoint to go on from checks the log against its full replay: that is
 *   how the log is repaired after a checkpoint was dropped.
 * - Any failure stops the run where it is; every write leaves a state the next goes on from.
 *
 * The round's results (/api/vote/round) read neither yet. */
import { type ChainBlock, finalizedBlock } from "../../shared/vote/chain-states.ts";
import { changesSince } from "../../shared/vote/changes.ts";
import { type Checkpoint, checkpointKey, sameCheckpoint } from "../../shared/vote/checkpoint.ts";
import { type VoteEnvironment, voteEnvironment } from "../../shared/vote/environment.ts";
import { roundDeployed } from "../../shared/vote/manifest.ts";
import { genesis } from "../../shared/vote/quiet-ending.ts";
import {
  checkpointAt,
  errorText,
  replayRound,
  type Round,
  tallyTimes,
} from "../../shared/vote/replay-round.ts";
import { withDataset } from "../db/dataset.ts";
import { K } from "../db/keys.ts";
import type { Deps } from "../middleware/context.ts";
import { currentVote } from "./vote-active.ts";
import { changeLog, HeadMoved, type LogHead, type Token } from "./vote-change-log.ts";
import { kvStateCache, type VoteRound } from "./vote-chain.ts";
import {
  advanced,
  checkIsDue,
  firstGone,
  overNothing,
  type Pinned,
  unconfirmedFrom,
  wholeSource,
} from "./vote-changes-checks.ts";
import { entryWriter } from "./vote-changes-entry.ts";
import { dropCheckpoint, loadCheckpoint, saveCheckpoint } from "./vote-checkpoint.ts";

export type JobDeps = Pick<Deps, "db" | "now" | "log">;
export type JobResult = "locked" | "quiet" | "replayed" | "stopped";

/** A cold first fill takes a full replay of minutes. */
const LOCK_SECS = 300;
const BUDGET_MS = 25_000;

/** The cron job's work: each environment by itself. */
export async function logVoteChanges(
  deps: JobDeps & Pick<Deps, "maintenance" | "voteRound" | "testVoteRound">,
  timeline: string | undefined,
): Promise<void> {
  if (timeline !== "production") return;
  await withDataset(deps.db.kv, async () => {
    if (await deps.maintenance.on()) return;
    const one = async (voteEnvironment: VoteEnvironment, voteRound: Deps["voteRound"]) => {
      try {
        const d = voteRound && await currentVote({ voteRound, voteEnvironment });
        if (d) await runVoteChanges(deps, d);
      } catch (e) {
        deps.log(line(voteEnvironment, e));
      }
    };
    await Promise.all([
      one("production", deps.voteRound),
      one("test", deps.testVoteRound),
    ]);
  });
}

const line = (env: VoteEnvironment, e: unknown) =>
  `vote changes (${env}): ${errorText(e).replace(/\s+/g, " ")}`;

/** One run for one round. `budgetMs` bounds the walk over the changes, not the reads. */
export async function runVoteChanges(
  deps: JobDeps,
  d: VoteRound,
  opts: { budgetMs?: number } = {},
): Promise<JobResult> {
  const env = voteEnvironment(d.manifest);
  try {
    const unlock = await lock(deps, env);
    if (!unlock) return "locked";
    try {
      return await run(deps, d, opts.budgetMs ?? BUDGET_MS);
    } finally {
      // Left behind, it expires.
      await unlock().catch((e) => deps.log(line(env, e)));
    }
  } catch (e) {
    deps.log(line(env, e));
    return "stopped";
  }
}

/** The lock, let go of only by the run that took it (one that outlasts it must not let go
 * of the next one's). */
async function lock({ db: { kv }, now }: JobDeps, env: VoteEnvironment) {
  const key = K.lock(`vote_changes:${env}`);
  const held = await kv.get<number>(key);
  if (held.value !== null && now() - held.value < LOCK_SECS) return null;
  const took = await kv.atomic().check(held)
    .set(key, now(), { expireIn: LOCK_SECS * 1000 }).commit();
  if (!took.ok) return null;
  const { versionstamp } = took;
  return () => kv.atomic().check({ key, versionstamp }).delete(key).commit();
}

async function run(deps: JobDeps, d: VoteRound, budgetMs: number): Promise<JobResult> {
  const { manifest: m } = d;
  const { kv } = deps.db;
  const say = (e: unknown) => deps.log(line(voteEnvironment(m), e));
  if (!roundDeployed(m)) return "quiet";
  const { hash } = m.readAt ?? {};
  if (!m.readAt || !hash) throw new Error("the round isn't pinned to a head");
  const head: Pinned = { ...m.readAt, hash };
  if (head.timestamp < m.opensAt) return "quiet";
  // The head's own time, whatever this clock says: the block is there.
  const now = Math.max(deps.now(), head.timestamp + 1);

  const log = changeLog(kv, m);
  await log.tidy();
  let at = await log.head();
  /** The log's head after a write of this run's: another run's head is never taken over. */
  const reread = async (token: Token): Promise<LogHead & { token: Token }> => {
    const now = await log.head();
    if (now.token !== token) throw new HeadMoved("change log: another run wrote to it");
    return now;
  };
  let from = await loadCheckpoint(kv, m);
  let { entries: open, token: read } = await log.unfinal();
  if (read !== at.token) throw new HeadMoved("change log: another run wrote to it");
  if (from?.fold.settled.length === 3 && !open.length) return "quiet"; // Closed, all final.

  const src = wholeSource(d);
  const final = await finalizedBlock(src, head);
  if (!final?.hash) throw new Error("no finalized block");
  const f: Pinned = { ...final, hash: final.hash };
  /** The pinned head is still canonical, so are the blocks read by number since. */
  const confirm = async () => {
    const b = await src.confirmHead();
    if (b.block !== head.block || b.hash !== head.hash) throw new Error("the head changed");
  };
  const canonical = async (b: Pick<ChainBlock, "block" | "hash">) =>
    (await src.blockAt(b.block)).hash === b.hash;

  // The entries whose block is gone, and those whose block is final now.
  const gone = await firstGone(src, open, head);
  if (gone) {
    await confirm();
    at = await reread(await log.truncateFrom(gone.moment, at.token));
    open = open.filter((e) => e.moment < gone.moment);
  }
  if (
    at.moment > head.timestamp + 1 || (at.checked?.block ?? 0) > head.block ||
    (from?.block.block ?? 0) > head.block
  ) throw new Error("the head is behind what the log was checked at");
  if (from && !await canonical(from.block)) {
    say(`the checkpoint's block ${from.block.block} isn't canonical: replaying it all`);
    from = null;
  }
  const late = open.find((e) => e.moment > f.timestamp + 1);
  const upTo = Math.min(f.block, late ? late.block.block - 1 : Infinity);
  if (open.some((e) => e.block.block <= upTo)) await log.finalize(upTo, at.token);

  // Whether anything happened: since the last check, and in the blocks that became final.
  const key = checkpointKey(m);
  const nothing = async (a: ChainBlock, b: ChainBlock) =>
    !tallyTimes(m.schedule).some((p) => p > a.timestamp + 1 && p <= b.timestamp + 1) &&
    (a.block === b.block || !await src.activity(a.block + 1, b.block));
  // (The opening is none of them: before it, nothing is checked.)
  const { checked } = at;
  const eth = await src.ethBalances(head.block);
  const still = checked !== null && checked.key === key && checked.eth === eth &&
    await canonical(checked) && await nothing({ ...checked, timestamp: checked.time }, head);
  const idle = still && from !== null && (f.block <= from.block.block ||
    await nothing(from.block, f) &&
      await src.ethBalances(f.block) === await src.ethBalances(from.block.block));
  /** The log was walked up to the head. */
  const setChecked = async (token: Token): Promise<Token> => {
    await confirm();
    const { block, timestamp: time, hash } = head;
    return await log.setChecked({ block, hash, time, eth, key }, token);
  };
  /** A checkpoint is saved from the log as this run left it: one that another run took
   * back meanwhile must not end up before it. */
  const save = async (c: Checkpoint, token: Token) => {
    try {
      await saveCheckpoint(kv, m, c);
    } catch (e) {
      say(e); // The one before stands.
    }
    if ((await log.head()).token === token) return;
    await dropCheckpoint(kv, m);
    throw new HeadMoved("change log: another run wrote to it");
  };
  if (idle && from) {
    if (checked?.hash === head.hash) await confirm();
    else at = await reread(await setChecked(at.token));
    if (f.block > from.block.block) await save(overNothing(m, from, f), at.token);
    return "quiet";
  }

  const replay = (from: Checkpoint | null) =>
    replayRound(m, src, {
      now,
      cache: kvStateCache(kv, m),
      eventsFrom: m.opensAt,
      log: deps.log,
      ...(from ? { from } : {}),
    });
  const round = await replay(from);
  if (round.head.block !== head.block) throw new Error("the replay is of another head");
  const judged = head.timestamp + 1;
  /** Takes out the entries a full replay doesn't confirm, and a stored checkpoint that
   * would then be past the log. It is dropped first: cut short here, the next run finds
   * none and looks at the log again. And after: another run may have saved one meanwhile. */
  const keepConfirmed = async (full: Round) => {
    const first = await unconfirmedFrom(log, at, full);
    if (first === null) return;
    say(`entries from ${first} on aren't the full replay's: they are written again`);
    await dropCheckpoint(kv, m);
    at = await reread(await log.truncateFrom(first, at.token));
    await dropCheckpoint(kv, m);
  };
  if (!from) await keepConfirmed(round);

  const ends = Date.now() + budgetMs;
  let cut = false;
  const { changes, reached } = changesSince(
    from?.fold ?? genesis(),
    round.input,
    at.moment,
    at.picture,
    judged,
    { until: () => cut = Date.now() >= ends },
  );
  const write = entryWriter(deps, d, src, { final: f, confirm, say });
  let written = 0;
  for (const c of changes) {
    if (written && Date.now() >= ends) break;
    const entry = await write(c);
    const token = await log.append(entry, c.picture, at.token);
    at = { ...at, moment: c.moment, picture: c.picture, token };
    written++;
  }
  const all = written === changes.length;
  if (all && !cut) at = await reread(await setChecked(at.token));

  // The newest final block the log was walked to.
  const walked = !all ? at.moment : cut ? reached : judged;
  const target = await src.finalUpTo(f, walked);
  if (from && target.block <= from.block.block) return "replayed";
  const next = advanced(round, target);
  if (!next) return "replayed";
  if (from && checkIsDue(m, round, from.block, target)) {
    const full = await replay(null);
    if (!sameCheckpoint(next, checkpointAt(full, target))) {
      say(`ERROR: the checkpoint at block ${target.block} differs from the full replay: dropped`);
      await dropCheckpoint(kv, m);
      await keepConfirmed(full);
      return "stopped";
    }
  }
  await save(next, at.token);
  return "replayed";
}
