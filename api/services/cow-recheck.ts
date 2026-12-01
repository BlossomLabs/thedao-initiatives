/**
 * Once per dataset: donations credited to CoW's settlement contract before the site told an
 * initiative's own swaps apart (Dec 2026) are verified again, and the swaps become swaps.
 * A donor's own CoW order that paid the Safe stays a donation. Runs until every row is
 * settled, then never again; delete this file once production's log says it is done.
 */
import { COW_SETTLEMENT } from "../config.ts";
import { lazyBlockNumber, type SafeApiDeps } from "./safe-api.ts";

const DONE_KEY = "cow_donations_rechecked";

/** What one run did, or null when it was already done. */
export async function recheckCowDonations(
  deps: SafeApiDeps,
): Promise<{ swaps: number; kept: number; waiting: number } | null> {
  if (await deps.db.meta.get(DONE_KEY)) return null;
  const rows = [...(await deps.db.donations.byDonors([COW_SETTLEMENT])).values()].flat();
  const getBlockNumber = lazyBlockNumber(deps);
  const out = { swaps: 0, kept: 0, waiting: 0 };
  for (const d of rows) {
    try {
      const initiative = await deps.db.initiatives.get(d.rfpId);
      const v = initiative?.safeAddress
        ? await deps.chain.verifyDonation(d.txHash, initiative.safeAddress, { getBlockNumber })
        : null;
      if (v && (!v.found || v.pending)) out.waiting++;
      else if (v?.swap) {
        await deps.db.donations.record(d.rfpId, d.txHash, v, d.source);
        out.swaps++;
      } else out.kept++;
    } catch {
      out.waiting++; // An RPC that did not answer: the next run tries again.
    }
  }
  if (!out.waiting) await deps.db.meta.set(DONE_KEY, deps.now());
  deps.log?.(
    `CoW donations rechecked: ${out.swaps} now swaps, ${out.kept} kept, ${out.waiting} to retry`,
  );
  return out;
}
