/** Whether a raise still takes money: asked by everything that starts a pledge or a donation. */
import type { Deps } from "../middleware/context.ts";
import type { Initiative } from "../db/types.ts";
import { HttpError } from "../lib/errors.ts";
import { raiseState, takesMoney } from "../../shared/raise.ts";

/**
 * Refuses new money for a raise that is full, past its closing time or closed (409). Answers
 * its total as its page shows it; null for another type, or when it can't be read: then only
 * the clock and the final result can refuse.
 */
export async function assertTakesMoney(
  deps: Pick<Deps, "funding" | "now" | "log">,
  r: Initiative,
): Promise<number | null> {
  if (!r.raise) return null;
  let totalUsd: number | null = null;
  try {
    totalUsd = (await deps.funding.summary(r)).total;
  } catch (e) {
    deps.log(`total of raise ${r.slug}: ${String(e)}`);
  }
  if (!takesMoney(raiseState(r.raise, totalUsd ?? 0, deps.now()))) {
    throw new HttpError(409, "This raise is closed.");
  }
  return totalUsd;
}
