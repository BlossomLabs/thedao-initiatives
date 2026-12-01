/** The board's data shared by every isolate, and whether the job that keeps it fresh runs
 * (services/board-job.ts). Without the job (local, previews, or down for a while) there is
 * no shared copy: each isolate builds its own and visitors ask for the refreshes. */
import type { Deps } from "../middleware/context.ts";
import type { BoardData } from "../routes/board.ts";
import { gunzip, gzip } from "../lib/gzip.ts";

const NAME = "board";
/** Under meta: when the job last finished (unix seconds). */
export const BOARD_JOB_KEY = "board_job";
/** The job runs every two minutes: this long without it, visitors refresh again. */
export const BOARD_JOB_STALE_SECS = 10 * 60;
/** Past the job's next run, so the copy is replaced before it expires. */
export const BOARD_SNAPSHOT_SECS = 150;
/** How long a copy is kept for the job to extend while nothing on the board moved. */
const BOARD_SNAPSHOT_KEEP_SECS = 3600;

type Needs = Pick<Deps, "db" | "now" | "log" | "config">;
/** BOARD_CACHE_SECS=0 turns off this copy too. */
const off = (deps: Needs) => deps.config.boardCacheSecs <= 0;

const jobRan = async (deps: Needs) => (await deps.db.meta.getPublic<number>(BOARD_JOB_KEY)) ?? 0;

export async function boardJobRuns(deps: Needs): Promise<boolean> {
  return !off(deps) && deps.now() - await jobRan(deps) < BOARD_JOB_STALE_SECS;
}

/** Read before building what `storeBoardData` is to store. */
export const boardEpoch = (deps: Needs) => deps.db.snapshots.epoch(NAME);

export async function storeBoardData(
  deps: Needs,
  data: BoardData,
  epoch: Deno.AtomicCheck,
): Promise<void> {
  if (off(deps)) return;
  try {
    const bytes = await gzip(new TextEncoder().encode(JSON.stringify(data)));
    await deps.db.snapshots.set(
      NAME,
      "",
      bytes,
      BOARD_SNAPSHOT_SECS,
      epoch,
      BOARD_SNAPSHOT_KEEP_SECS,
    );
  } catch (e) {
    deps.log(`board snapshot write failed: ${String(e)}`);
  }
}

/** The job's run when nothing on the board moved: the stored copy stays, fresh for longer.
 * False when it could not be (gone, dropped since `epoch`): store it again. */
export async function extendBoardData(deps: Needs, epoch: Deno.AtomicCheck): Promise<boolean> {
  if (off(deps)) return false;
  try {
    return await deps.db.snapshots.extend(NAME, "", BOARD_SNAPSHOT_SECS, epoch);
  } catch (e) {
    deps.log(`board snapshot extend failed: ${String(e)}`);
    return false;
  }
}

/** The stored copy, if fresh. Null when there is none, or it can't be read. */
export async function storedBoardData(deps: Needs): Promise<BoardData | null> {
  try {
    const s = await deps.db.snapshots.get(NAME, "");
    return s && JSON.parse(new TextDecoder().decode(await gunzip(s.bytes))) as BoardData;
  } catch (e) {
    deps.log(`board snapshot read failed: ${String(e)}`);
    return null;
  }
}

/** The shared copy while the job runs, else built here (and shared, if the job runs: a
 * write dropped the copy). `scheduled`: the job keeps it fresh. */
export async function loadBoardData(
  deps: Needs,
  build: () => Promise<BoardData>,
): Promise<{ data: BoardData; scheduled: boolean }> {
  if (!await boardJobRuns(deps)) return { data: await build(), scheduled: false };
  const stored = await storedBoardData(deps);
  if (stored) return { data: stored, scheduled: true };
  // Read before building, as storeBoardData needs: a drop since refuses this copy.
  const epoch = await boardEpoch(deps);
  const data = await build();
  await storeBoardData(deps, data, epoch);
  return { data, scheduled: true };
}

/** After anything a card may show changed. Never throws. */
export async function dropBoardData(deps: Needs): Promise<void> {
  if (off(deps)) return;
  try {
    await deps.db.snapshots.drop(NAME, "");
  } catch (e) {
    // The write it follows stands; the copy goes with the job's next run.
    deps.log(`board snapshot drop failed: ${String(e)}`);
  }
}
