/** Request-driven donation discovery. Snapshots only read KV; explicit refresh
 * requests claim a shared lease and await persisted results before responding. */
import { retryDonationMatches } from "./donation-matching.ts";
import { type DonationScanState, SCAN_STATE_KEY, scanDonations } from "./donation-scan.ts";
import { addrEq } from "../chain/address.ts";
import { K } from "../db/keys.ts";
import type { Initiative, SafeSyncState } from "../db/types.ts";
import {
  DEFAULT_BUDGET_MS,
  lazyBlockNumber,
  PENDING_BUDGET_MS,
  reverifyPending,
  type SafeApiDeps,
  type SafeRow,
  syncSafe,
} from "./safe-api.ts";

export const LEDGER_RETRY_SECS = 60;
export const LEDGER_LEASE_SECS = 120;
/** The longest a failing ledger, or a rate-limited Safe API, waits between tries. */
export const LEDGER_MAX_BACKOFF_SECS = 30 * 60;
/** Under meta: while the Safe API answers 429, no Safe's ledger is tried or reported due. */
export const SAFE_API_PAUSE_KEY = "safe_api_pause";

/** 60 s after the first failure, doubling with each one in a row, at most 30 minutes. */
export const ledgerBackoff = (failures: number): number =>
  Math.min(LEDGER_RETRY_SECS * 2 ** Math.max(0, failures - 1), LEDGER_MAX_BACKOFF_SECS);

interface SafeApiPause {
  until: number;
  /** 429 pauses in a row; the next pause doubles. */
  strikes: number;
}

const rateLimited = (state: SafeSyncState | null) =>
  Boolean(state?.error && /HTTP 429/.test(state.error));

/** When the shared Safe API pause ends (0 when there is none). */
export async function safeApiPausedUntil(deps: SafeApiDeps): Promise<number> {
  // Logs mode: visitor refreshes never call the Safe API, so its 429s pause nothing.
  if (deps.config.donationDiscovery === "logs") return 0;
  return (await deps.db.meta.getPublic<SafeApiPause>(SAFE_API_PAUSE_KEY))?.until ?? 0;
}

/** After a 429: pause every ledger, twice as long as the last pause if that one
 * ended less than an hour ago. After a success: forget an ended pause, so the
 * next 429 starts from one minute again. Parallel lanes share one strike: a
 * 429 while a pause is active keeps it, and a success never lifts it. */
async function recordSafeApi(deps: SafeApiDeps, limited: boolean): Promise<void> {
  const prev = await deps.db.meta.get<SafeApiPause>(SAFE_API_PAUSE_KEY);
  const active = Boolean(prev && prev.until > deps.now());
  if (!limited) {
    if (prev && !active) await deps.db.kv.delete(K.meta(SAFE_API_PAUSE_KEY));
    return;
  }
  if (active) return;
  const strikes = prev && deps.now() - prev.until < 3600 ? prev.strikes + 1 : 1;
  await deps.db.meta.set(
    SAFE_API_PAUSE_KEY,
    {
      until: deps.now() + ledgerBackoff(strikes),
      strikes,
    } satisfies SafeApiPause,
  );
}

const refreshAfter = (deps: SafeApiDeps, state: SafeSyncState | null): number =>
  state?.refreshAfter ??
    (state ? state.at + (state.ok ? deps.config.safeSyncTtlSecs : LEDGER_RETRY_SECS) : 0);

/** In logs mode every Safe is checked by the one shared scan: its state, once for a whole board. */
export const scanState = (deps: SafeApiDeps) => deps.db.meta.get<DonationScanState>(SCAN_STATE_KEY);

/** A Safe's ledger in logs mode: the shared scan's. */
export function logsLedger(safeAddress: string, scan: DonationScanState | null) {
  const safe = safeAddress.toLowerCase();
  // A Safe still being backfilled has not had its history read yet.
  const covered = Boolean(scan?.known.includes(safe) && !scan.backfills[safe]);
  return {
    checkedAt: covered ? scan!.at : null,
    ok: scan?.ok ?? true,
    intervalMinutes: 0,
    refreshDue: false,
    updating: false,
  };
}

/** `pausedUntil` (safeApiPausedUntil): while the Safe API is paused, nothing is due.
 * In logs mode the shared scan checks every Safe: its state is the ledger's (`scan`,
 * where the caller just read it), and a visitor has nothing to refresh. */
export async function ledgerStatus(
  deps: SafeApiDeps,
  initiative: SafeRow,
  pausedUntil = 0,
  /** Its sync state, where the caller just read it. */
  known?: SafeSyncState,
  scan?: DonationScanState | null,
) {
  if (!initiative.safeAddress) return null;
  if (deps.config.donationDiscovery === "logs") {
    return logsLedger(initiative.safeAddress, scan === undefined ? await scanState(deps) : scan);
  }
  const state = known ?? await deps.db.meta.safeSync(initiative.id);
  const due = refreshAfter(deps, state) <= deps.now() && pausedUntil <= deps.now();
  return {
    checkedAt: state?.at || null,
    ok: state?.ok ?? true,
    intervalMinutes: deps.config.safeSyncTtlSecs / 60,
    refreshDue: due,
    updating: Boolean(state?.updating && !due),
  };
}

/** Forced admin refreshes still respect a lease held by another request. */
export async function refreshLedger(
  deps: SafeApiDeps,
  initiative: SafeRow,
  force = false,
  getBlockNumber = lazyBlockNumber(deps),
  soonSecs = 0,
): Promise<SafeSyncState | null> {
  if (!initiative.safeAddress) return null;
  const key = K.safeSync(initiative.id);
  const [previous, row] = await deps.db.kv.getMany<[SafeSyncState, Initiative]>([
    key,
    K.initiative(initiative.id),
  ]);
  // Another Safe since: this one's cursor says nothing about it.
  if (!addrEq(row.value?.safeAddress ?? "", initiative.safeAddress)) return previous.value;
  // A failure's wait and another worker's lease are kept to the second.
  const soon = previous.value?.ok && !previous.value.updating ? soonSecs : 0;
  if (
    refreshAfter(deps, previous.value) > deps.now() + soon && (!force || previous.value?.updating)
  ) {
    return previous.value;
  }
  // The Safe API is rate limiting us: only an admin's forced sync tries anyway.
  if (!force && await safeApiPausedUntil(deps) > deps.now()) return previous.value;
  const saved = previous.value ?? {
    at: 0,
    lastTxHash: "",
    ok: true,
    error: "",
    backfilled: false,
    resumeUrl: "",
  };
  const lease = await deps.db.kv.atomic().check(previous, row).set(key, {
    ...saved,
    updating: true,
    refreshAfter: deps.now() + LEDGER_LEASE_SECS,
  }).commit();
  if (!lease.ok) return await deps.db.meta.safeSync(initiative.id);

  let next: SafeSyncState;
  try {
    // Logs mode: the shared scan (lock-guarded, one run for every Safe) finds new
    // donations; only an admin's forced sync still asks the Safe API, as a backfill.
    const logs = deps.config.donationDiscovery === "logs";
    const scan = logs ? (await scanDonations(deps)).state : null;
    next = logs && !force
      ? { ...saved, ok: scan?.ok ?? true, error: scan?.error ?? "", resumeUrl: "" }
      : await syncSafe(deps, initiative, DEFAULT_BUDGET_MS, getBlockNumber, false);
    // Manual submissions may not be in the indexer's latest page. Only retry
    // this initiative's pending rows, reusing this request's confirmation head.
    await reverifyPending(deps, getBlockNumber, initiative, PENDING_BUDGET_MS, force);
    await retryDonationMatches(deps.db, deps.chain, initiative.id);
  } catch (e) {
    next = { ...saved, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  next.at = deps.now();
  next.updating = false;
  // A failure waits longer each time in a row; an incomplete backfill that is
  // making progress resumes after a minute.
  next.failures = next.ok ? 0 : (saved.failures ?? 0) + 1;
  next.refreshAfter = deps.now() +
    (!next.ok
      ? ledgerBackoff(next.failures)
      : next.backfilled && !next.resumeUrl
      ? deps.config.safeSyncTtlSecs
      : LEDGER_RETRY_SECS);
  // A worker whose lease expired cannot overwrite a newer result or cursor.
  await deps.db.kv.atomic().check({ key, versionstamp: lease.versionstamp }).set(key, next)
    .commit();
  await recordSafeApi(deps, rateLimited(next));
  return await deps.db.meta.safeSync(initiative.id);
}

/** Only the initiatives included in the visible page; bounded upstream concurrency.
 * `soonSecs` counts ledgers due within that time too; `states` collects each one's state. */
export async function refreshLedgers(
  deps: SafeApiDeps,
  initiatives: SafeRow[],
  force = false,
  o: { soonSecs?: number; states?: Map<string, SafeSyncState> } = {},
): Promise<number> {
  const getBlockNumber = lazyBlockNumber(deps);
  const queue = initiatives.filter((initiative) => initiative.safeAddress);
  if (!force && await safeApiPausedUntil(deps) > deps.now()) return 0;
  let checked = 0;
  let limited = false;
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
    while (queue.length && !limited) {
      const initiative = queue.shift()!;
      const state = await refreshLedger(deps, initiative, force, getBlockNumber, o.soonSecs);
      if (state) o.states?.set(initiative.id, state);
      if (rateLimited(state)) limited = true;
      else checked++;
    }
  }));
  return checked;
}

/** Pending rows and donor matches are retried this often in logs mode: the scan credits a
 * pending row once its block is confirmed, so this is only the backstop. */
export const PENDING_SWEEP_SECS = 3600;
/** Under meta: when the last sweep started (unix seconds). */
const PENDING_SWEEP_KEY = "pending_sweep";

/** True for the one caller that starts this hour's sweep. */
async function claimSweep(deps: SafeApiDeps): Promise<boolean> {
  const key = K.meta(PENDING_SWEEP_KEY);
  const last = await deps.db.kv.get<number>(key);
  if ((last.value ?? 0) + PENDING_SWEEP_SECS > deps.now()) return false;
  return (await deps.db.kv.atomic().check(last).set(key, deps.now()).commit()).ok;
}

/** Logs mode's ledger refresh for a whole board: one shared scan (it credits every Safe's
 * new donations), the donor matches of the initiatives it touched, and once an hour the
 * pending rows and matches of every initiative. Nothing is written per Safe. */
export async function refreshLedgersFromLogs(
  deps: SafeApiDeps,
  /** The approved initiatives, as the board listed them. */
  initiatives: (SafeRow & { createdAt?: number })[],
): Promise<{ scan: DonationScanState | null; touched: string[] }> {
  const { state, touched } = await scanDonations(deps, { rows: initiatives });
  for (const id of touched) await retryDonationMatches(deps.db, deps.chain, id);
  if (await claimSweep(deps)) {
    const getBlockNumber = lazyBlockNumber(deps);
    for (const initiative of initiatives) {
      if (!initiative.safeAddress) continue;
      try {
        await reverifyPending(deps, getBlockNumber, initiative, PENDING_BUDGET_MS);
        await retryDonationMatches(deps.db, deps.chain, initiative.id);
      } catch (e) {
        deps.log?.(`pending sweep ${initiative.id}: ${String(e)}`);
      }
    }
  }
  return { scan: state ?? await scanState(deps), touched };
}
