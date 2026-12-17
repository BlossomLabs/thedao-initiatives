/** The job that writes the change log (the spec's "The job"). Once a minute and for each
 * environment it decides whether anything happened, replays from the checkpoint, appends
 * what changed on TheDAO's ballot and moves the checkpoint on. What keeps it right:
 *
 * - A run reads one pinned head and one finalized block, at its start, and nothing it
 *   writes is based on another.
 * - The log is written from one head (its token) only: a run another one overtook is refused.
 * - The checkpoint holds finalized blocks only and never passes what the log was walked to:
 *   it is saved only while the log is at the run's token, and entries from before it are
 *   taken out only together with it. From S-Tier's first tally on, only one that equals a
 *   replay from the beginning is saved.
 * - What the log says of a block is compared with a replay again once the block is final.
 *   Only then is an entry marked final, and only a repair takes it out again: the log's head
 *   counts those.
 * - A run with no checkpoint to go on from checks the log against its full replay: that is
 *   how the log is repaired after a checkpoint was dropped.
 * - Any failure stops the run where it is; every write leaves a state the next goes on from.
 *
 * The round's results (/api/vote/round) read neither yet. */
import { type VoteEnvironment, voteEnvironment } from "../../shared/vote/environment.ts";
import { withDataset } from "../db/dataset.ts";
import { K } from "../db/keys.ts";
import type { Deps } from "../middleware/context.ts";
import { currentVote, roundOf, type VoteRoundSetting, voteSettingKey } from "./vote-active.ts";
import type { VoteRound } from "./vote-chain.ts";
import { changesLine } from "./vote-changes-line.ts";
import {
  advance,
  begin,
  isOver,
  type JobDeps,
  quiet,
  replayHead,
  settleOpen,
  upgradeCauses,
  walk,
} from "./vote-changes-run.ts";

export type { JobDeps };
export type JobResult = "locked" | "quiet" | "replayed" | "stopped";

/** A cold first fill takes a full replay of minutes. */
const LOCK_SECS = 300;
const BUDGET_MS = 25_000;

/** One environment's cron job. */
export async function logVoteChanges(
  deps: JobDeps & Pick<Deps, "maintenance" | "changesRounds"> & Partial<Pick<Deps, "config">>,
  timeline: string | undefined,
  env: VoteEnvironment,
): Promise<void> {
  if (timeline !== "production" || deps.config?.voteChangesJob === false) return;
  await withDataset(deps.db.kv, async () => {
    try {
      if (await deps.maintenance.on()) return;
      const voteRound = deps.changesRounds?.[env];
      // The round as stored, before the chain is asked for it: one that is over has nothing
      // to log, until admins set the next one (or a visit finds this one corrected).
      const set = roundOf(await deps.db.meta.get<VoteRoundSetting>(voteSettingKey(env)));
      if (set && await isOver(deps, set.manifest)) return;
      const d = voteRound && await currentVote({ voteRound, voteEnvironment: env });
      if (d) await runVoteChanges(deps, d);
    } catch (e) {
      deps.log(changesLine(env, e));
    }
  });
}

/** One run for one round. `budgetMs` bounds the walk over the changes, not the reads. */
export async function runVoteChanges(
  deps: JobDeps,
  d: VoteRound,
  opts: { budgetMs?: number } = {},
): Promise<JobResult> {
  const env = voteEnvironment(d.manifest);
  try {
    if (await isOver(deps, d.manifest)) return "quiet";
    const unlock = await lock(deps, env);
    if (!unlock) return "locked";
    try {
      return await run(deps, d, opts.budgetMs ?? BUDGET_MS);
    } finally {
      // Left behind, it expires.
      await unlock().catch((e) => deps.log(changesLine(env, e)));
    }
  } catch (e) {
    deps.log(changesLine(env, e));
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
  const r = await begin(deps, d);
  if (!r) return "quiet";
  if (await upgradeCauses(r)) return "stopped";
  await settleOpen(r);
  if (await quiet(r)) return "quiet";
  const round = await replayHead(r);
  const walked = await walk(r, round, budgetMs);
  return await advance(r, round, walked) ? "replayed" : "stopped";
}
