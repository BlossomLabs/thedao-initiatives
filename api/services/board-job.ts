/** The job that keeps the board fresh: every two minutes it reads the Safes' balances in
 * one batched chain read, runs the ledgers that are due and stores the built board for
 * every isolate. Visitors only read; they refresh it themselves again when the job hasn't
 * run for a while (./board-snapshot.ts). */
import { withDataset } from "../db/dataset.ts";
import type { Deps } from "../middleware/context.ts";
import { buildBoardData } from "../routes/board.ts";
import { BOARD_JOB_KEY, boardEpoch, storeBoardData } from "./board-snapshot.ts";

/** A balance outlasts the two minutes between runs by one, and a run reads it again that
 * much early: none falls due between two, on an initiative's page either. */
const BALANCES = { soonSecs: 90, ttlSecs: 180 };
const LEDGERS_SOON_SECS = 120;

export async function refreshBoard(deps: Deps, timeline: string | undefined): Promise<void> {
  if (timeline !== "production" || deps.config.boardCacheSecs <= 0) return;
  await withDataset(deps.db.kv, async () => {
    if (await deps.maintenance.on()) return;
    const epoch = await boardEpoch(deps);
    const data = await buildBoardData(deps, true, {
      balances: BALANCES,
      ledgersSoon: LEDGERS_SOON_SECS,
    });
    // Paused meanwhile: nothing is written once the site is being moved.
    if (await deps.maintenance.on()) return;
    await storeBoardData(deps, data, epoch);
    await deps.db.meta.set(BOARD_JOB_KEY, deps.now());
  });
}
