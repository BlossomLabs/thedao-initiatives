/** The job that keeps the board fresh: every two minutes it reads the Safes' balances in
 * one batched chain read, runs the ledgers that are due and stores the built board for
 * every isolate. Visitors only read; they refresh it themselves again when the job hasn't
 * run for a while (./board-snapshot.ts). */
import { withDataset } from "../db/dataset.ts";
import type { Deps } from "../middleware/context.ts";
import { trackDaoPayments } from "./award-funding.ts";
import { trace } from "@opentelemetry/api";
import {
  type BoardData,
  boardDiff,
  buildBoardData,
  patchBoardData,
  sameBoard,
} from "../routes/board.ts";
import {
  BOARD_JOB_KEY,
  boardEpoch,
  extendBoardData,
  storeBoardData,
  storedBoardData,
} from "./board-snapshot.ts";

/** A balance outlasts the two minutes between runs by one, and a run reads it again that
 * much early: none falls due between two, on an initiative's page either. The job keeps them
 * all in one value, written only when one moved (funding.ts refreshView). */
const BALANCES = { soonSecs: 90, ttlSecs: 180, view: true };
const LEDGERS_SOON_SECS = 120;
/** A run patches the stored board's balances and ledgers while nothing dropped it; this
 * often it builds the cards from their rows anyway, in case a write forgot to drop it. */
export const BOARD_FULL_BUILD_SECS = 15 * 60;

/** Fresh totals are in: raise what each raise's row says it reached, and its card with it.
 * The row isn't read again while the stored board holds. */
async function keepTopMarks(deps: Deps, cards: BoardData["cards"]): Promise<BoardData["cards"]> {
  const out: BoardData["cards"] = [];
  for (const c of cards) {
    const { initiative, summary, raise } = c;
    const topMark = raise
      ? await deps.db.initiatives.raiseTopMark(initiative.id, summary.total).catch((e) => {
        deps.log(`raise goal ${initiative.slug}: ${String(e)}`);
        return null;
      })
      : null;
    out.push(raise && topMark !== null ? { ...c, raise: { ...raise, topMark } } : c);
  }
  return out;
}

export async function refreshBoard(deps: Deps, timeline: string | undefined): Promise<void> {
  if (timeline !== "production" || deps.config.boardCacheSecs <= 0) return;
  await withDataset(deps.db.kv, async () => {
    if (await deps.maintenance.on()) return;
    const [epoch, prev] = await Promise.all([boardEpoch(deps), storedBoardData(deps)]);
    // Patching takes logs mode: there one scan is every card's ledger.
    const patchable = prev && deps.config.donationDiscovery === "logs" &&
      typeof prev.builtAt === "number" && deps.now() - prev.builtAt < BOARD_FULL_BUILD_SECS;
    const patched = patchable ? await patchBoardData(deps, prev, { balances: BALANCES }) : null;
    const read = patched ??
      await buildBoardData(deps, true, { balances: BALANCES, ledgersSoon: LEDGERS_SOON_SECS });
    // Paused meanwhile: nothing is written once the site is being moved.
    if (await deps.maintenance.on()) return;
    // Its own failure leaves the board as it is: the next run looks again.
    await trackDaoPayments(deps, read.cards).catch((e) =>
      deps.log(`TheDAO's payments: ${String(e)}`)
    );
    // The goals a raise reached stay reached, whatever its total does later.
    const data = { ...read, cards: await keepTopMarks(deps, read.cards) };
    // Nothing moved: the stored board stays, fresh for another run.
    const same = Boolean(prev && sameBoard(prev, data));
    const kept = same && await extendBoardData(deps, epoch);
    if (!kept) await storeBoardData(deps, data, epoch);
    // Why a run wrote the whole board (Honeycomb: board.*).
    trace.getActiveSpan()?.setAttributes({
      "board.run": !prev ? "no-copy" : patchable ? (patched ? "patch" : "patch-refused") : "build",
      "board.write": kept ? "extend" : same ? "store-extend-failed" : "store",
      ...(prev && !same ? { "board.changed": boardDiff(prev, data) ?? "?" } : {}),
    });
    await deps.db.meta.set(BOARD_JOB_KEY, deps.now());
  });
}
