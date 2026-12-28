/**
 * Donation discovery through the Safe Transaction Service.
 *
 * Snapshot reads never call this. Stale refreshes and the admin button do, one
 * authenticated request per Safe, stopping at the first tx hash already
 * recorded. Each new hash is re-verified over RPC (amounts come from the
 * chain); only ETH sends the RPC path cannot see are credited from the
 * indexer's value.
 */
import { MIN_CONFIRMATIONS, MIN_ETH_DONATION, SAFE_TX_SERVICE_BASE, TOKENS } from "../config.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/mod.ts";
import type { Chain } from "../chain/mod.ts";
import type { Initiative, SafeSyncState } from "../db/types.ts";
import type { Verification } from "../chain/verify.ts";
import { toChecksum } from "../chain/address.ts";
import { PRICE_UNAVAILABLE_DETAIL } from "../lib/donation-detail.ts";
import { K } from "../db/keys.ts";
import { safeApiKey } from "./safe-api-key.ts";

/** What a Safe sync reads from an initiative: a board card row carries these. */
export type SafeRow = Pick<Initiative, "id" | "safeAddress" | "slug">;

export interface SafeTransfer {
  type: "ERC20_TRANSFER" | "ETHER_TRANSFER" | "ERC721_TRANSFER" | string;
  executionDate: string;
  blockNumber: number;
  transactionHash: string;
  to: string;
  from: string;
  value: string | null;
  tokenAddress: string | null;
  transferId: string;
  tokenInfo?: { symbol?: string; decimals?: number } | null;
}

interface Page {
  count: number;
  next: string | null;
  results: SafeTransfer[];
}

export interface SafeApiDeps {
  db: Db;
  chain: Chain;
  config: Config;
  fetch: typeof fetch;
  now: () => number;
  log?: (msg: string) => void;
}

export const PAGE_LIMIT = 20;
/** Safe API requests per Safe per run: bounds quota use and wall-clock. */
export const MAX_PAGES_PER_RUN = 10;
/** Wall-clock budget per Safe per run; the next run picks up where this stopped. */
export const DEFAULT_BUDGET_MS = 20_000;

/** Nothing calls RPC until needed; reuse successes and failures for this run. */
export function lazyBlockNumber(deps: SafeApiDeps): () => Promise<number> {
  let head: Promise<number> | undefined;
  return () => head ??= Promise.resolve().then(() => deps.chain.blockNumber());
}

export class SafeApiError extends Error {
  constructor(public status: number, msg: string) {
    super(msg);
  }
}

/** A provider's pagination link must not choose a new destination for our bearer. */
export function safePageUrl(input: unknown, firstUrl: string): string {
  try {
    if (typeof input !== "string" || !input) throw new Error();
    const first = new URL(firstUrl);
    const next = new URL(input, first);
    if (
      next.origin !== first.origin || next.pathname !== first.pathname ||
      next.username || next.password || next.hash
    ) throw new Error();
    return next.href;
  } catch {
    throw new SafeApiError(502, "Safe API returned an invalid pagination destination");
  }
}

async function fetchPage(deps: SafeApiDeps, url: string): Promise<Page> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "thedao-initiatives/2.0",
  };
  const key = await safeApiKey(deps);
  if (key) headers.Authorization = "Bearer " + key;
  const res = await deps.fetch(url, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const remaining = res.headers.get("x-ratelimit-remaining");
  if (remaining !== null) {
    await deps.db.meta.set("safe_api_quota", {
      remaining: Number(remaining),
      at: deps.now(),
    });
  }
  if (!res.ok) throw new SafeApiError(res.status, `Safe API HTTP ${res.status}`);
  return await res.json() as Page;
}

/** Credit one tx hash to an initiative: RPC verification first, indexer fallback for ETH. */
async function creditTx(
  deps: SafeApiDeps,
  initiative: SafeRow,
  txHash: string,
  rows: SafeTransfer[],
  getBlockNumber: () => Promise<number>,
): Promise<void> {
  const existing = await deps.db.donations.get(initiative.id, txHash);
  if (existing?.status === "confirmed" || existing?.status === "swap") return;
  let v: Verification = await deps.chain.verifyDonation(txHash, initiative.safeAddress, {
    getBlockNumber,
  });
  if (v.ok || (v.found && v.pending)) {
    await deps.db.donations.record(initiative.id, txHash, v, "tx", initiative.safeAddress);
    return;
  }
  if (!v.allowIndexerEth) {
    if (v.found) {
      await deps.db.donations.record(initiative.id, txHash, v, "tx", initiative.safeAddress);
    }
    return;
  }
  // Only an explicitly eligible confirmed transaction may use internal ETH
  // from the indexer. A revert or minimum rejection must remain rejected.
  const eth = rows.filter((r) =>
    r.type === "ETHER_TRANSFER" && r.to.toLowerCase() === initiative.safeAddress.toLowerCase()
  );
  if (eth.length) {
    const wei = eth.reduce((s, r) => s + BigInt(r.value ?? "0"), 0n);
    const amount = Number(wei) / 1e18;
    if (amount > 0 && amount < MIN_ETH_DONATION) {
      await deps.db.donations.record(
        initiative.id,
        txHash,
        {
          ...v,
          detail: `ETH amount below the minimum donation of ${MIN_ETH_DONATION} ETH`,
        },
        "safe-api",
        initiative.safeAddress,
      );
      return;
    }
    if (amount > 0) {
      try {
        const rate = await deps.chain.usdRate("ETH");
        const senders = [...new Set(eth.map((r) => r.from.toLowerCase()))];
        v = {
          found: true,
          pending: false,
          ok: true,
          tokenSymbol: "ETH",
          tokenAddress: "",
          amountRaw: wei.toString(),
          amount,
          amountUsd: Math.round(amount * rate * 100) / 100,
          donor: senders.length === 1 ? safeChecksum(senders[0]) : "",
          detail: `credited from Safe indexer: ${amount} ETH received (internal transfer)` +
            (senders.length > 1 ? " (multiple senders; donor credit is unattributed)" : ""),
        };
        await deps.db.donations.record(
          initiative.id,
          txHash,
          v,
          "safe-api",
          initiative.safeAddress,
        );
        return;
      } catch {
        v = {
          ...v,
          found: true,
          pending: true,
          detail: PRICE_UNAVAILABLE_DETAIL,
        };
        await deps.db.donations.record(
          initiative.id,
          txHash,
          v,
          "safe-api",
          initiative.safeAddress,
        );
        return;
      }
    }
  }
  if (v.found) {
    await deps.db.donations.record(initiative.id, txHash, v, "tx", initiative.safeAddress);
  }
}

function safeChecksum(a: string): string {
  try {
    return toChecksum(a);
  } catch {
    return a;
  }
}

const ACCEPTED = new Set(Object.values(TOKENS).map(([a]) => a.toLowerCase()));

/**
 * One sync pass for one Safe, page by page under a time budget. Each page's
 * new tx hashes are credited before the next page is fetched, so progress
 * persists even when the budget or the page cap cuts the run short; the
 * state then carries `resumeUrl` and the next run continues from there.
 * `backfilled` becomes true once a walk reaches the end of the history; from
 * then on a walk stops at the stored cursor or at a page of known hashes.
 */
export async function syncSafe(
  deps: SafeApiDeps,
  initiative: SafeRow,
  budgetMs = DEFAULT_BUDGET_MS,
  getBlockNumber = lazyBlockNumber(deps),
  persist = true,
): Promise<SafeSyncState> {
  const prev = await deps.db.meta.safeSync(initiative.id);
  const started = Date.now();
  const overBudget = () => Date.now() - started > budgetMs;
  const state: SafeSyncState = {
    at: deps.now(),
    lastTxHash: prev?.lastTxHash ?? "",
    ok: false,
    error: "",
    backfilled: prev?.backfilled ?? false,
    resumeUrl: prev?.resumeUrl ?? "",
  };
  const firstUrl =
    `${SAFE_TX_SERVICE_BASE}/safes/${initiative.safeAddress}/incoming-transfers/?limit=${PAGE_LIMIT}`;
  const resumed = Boolean(state.resumeUrl);
  let credited = 0;
  let requests = 0;
  try {
    let url: string | null = state.resumeUrl || firstUrl;
    let newest = "";
    let complete = false;
    for (let page = 0; url && page < MAX_PAGES_PER_RUN; page++) {
      if (overBudget()) break;
      url = safePageUrl(url, firstUrl);
      const data = await fetchPage(deps, url);
      requests++;
      const byTx = new Map<string, SafeTransfer[]>();
      let allKnown = data.results.length > 0;
      let hitCursor = false;
      for (const row of data.results) {
        const tx = row.transactionHash.toLowerCase();
        if (
          row.type !== "ETHER_TRANSFER" &&
          !(row.tokenAddress && ACCEPTED.has(row.tokenAddress.toLowerCase()))
        ) {
          continue; // not an accepted token: skip, but it does not end the walk
        }
        if (state.backfilled && state.lastTxHash && tx === state.lastTxHash) {
          if (!newest) newest = tx;
          hitCursor = true;
          break;
        }
        // Pending rows wait on confirmations or a price; failed rows may be a
        // donor's manual paste of an internal ETH send the RPC path cannot
        // see, which the indexer fallback in creditTx can still credit.
        const known = await deps.db.donations.get(initiative.id, tx);
        if (known?.status !== "confirmed" && known?.status !== "swap") {
          allKnown = false;
          // Only unknown/pending accepted transfers need a confirmation check.
          // Too-shallow transfers must not advance the cursor. A failed head
          // lookup aborts this Safe's pass without crediting or advancing it.
          const safeHead = await getBlockNumber() - (MIN_CONFIRMATIONS - 1);
          if (row.blockNumber > safeHead) continue;
          const list = byTx.get(tx) ?? [];
          list.push(row);
          byTx.set(tx, list);
        }
        if (!newest) newest = tx;
      }
      let pageCredited = 0;
      for (const [tx, rows] of byTx) {
        if (overBudget()) break;
        await creditTx(deps, initiative, tx, rows, getBlockNumber);
        credited++;
        pageCredited++;
      }
      if (pageCredited < byTx.size) {
        state.resumeUrl = url; // budget cut this page short: redo it next run
        break;
      }
      // Incremental: once backfilled, a page of only known hashes means
      // everything older is known too.
      if (hitCursor || (state.backfilled && allKnown) || !data.next) {
        complete = true;
        break;
      }
      state.resumeUrl = safePageUrl(data.next, firstUrl);
      url = state.resumeUrl;
    }
    state.ok = true;
    if (complete) {
      state.backfilled = true;
      state.resumeUrl = "";
      // A resumed walk started deep in the history; the cursor is only
      // trustworthy when the walk began at the newest page.
      if (!resumed && newest) state.lastTxHash = newest;
    }
    deps.log?.(
      `safe sync ${initiative.slug}: ${requests} request(s), ${credited} tx credited${
        complete ? "" : ", continuing next run"
      }`,
    );
  } catch (e) {
    state.error = e instanceof Error ? e.message : String(e);
    deps.log?.(`safe sync ${initiative.slug}: ${state.error}`);
  }
  if (persist) await deps.db.meta.setSafeSync(initiative.id, state);
  return state;
}

export const PENDING_SCAN_LIMIT = 100;
export const PENDING_VERIFY_LIMIT = 20;
export const PENDING_BUDGET_MS = 20_000;

/** A bounded, resumable scan. The existing ledger lease serializes callers.
 * Stop starting checks at the deadline; an in-flight RPC retains its own timeout. */
export async function reverifyPending(
  deps: SafeApiDeps,
  getBlockNumber: () => Promise<number>,
  initiative: SafeRow,
  budgetMs = PENDING_BUDGET_MS,
  force = false,
): Promise<{ checked: number; scanned: number; more: boolean }> {
  const deadline = Date.now() + budgetMs;
  const key = K.donationRetry(initiative.id);
  const previous = await deps.db.kv.get<string>(key);
  let after = previous.value ?? "";
  const rows = await deps.db.donations.scan(initiative.id, after, PENDING_SCAN_LIMIT);
  let checked = 0;
  let scanned = 0;
  for (const d of rows) {
    if (Date.now() >= deadline || checked >= PENDING_VERIFY_LIMIT) break;
    scanned++;
    after = d.txHash;
    if (d.status !== "pending" || (!force && (d.retryAfter ?? 0) > deps.now())) continue;
    checked++;
    try {
      const v = await deps.chain.verifyDonation(d.txHash, initiative.safeAddress, {
        getBlockNumber,
      });
      await deps.db.donations.record(initiative.id, d.txHash, v, d.source, initiative.safeAddress);
    } catch {
      await deps.db.donations.defer(initiative.id, d.txHash);
    }
  }
  // Wrap at the end so new rows before the cursor and delayed transactions get
  // their turn. A partial batch resumes after the last row actually inspected.
  if (scanned === rows.length && rows.length < PENDING_SCAN_LIMIT) after = "";
  // A cursor that did not move is not written again: a sweep of quiet ledgers writes nothing.
  if (after !== (previous.value ?? "")) {
    await deps.db.kv.atomic().check(previous).set(key, after).commit();
  }
  return { checked, scanned, more: Boolean(after) };
}
