import { datasetGeneration } from "../db/dataset.ts";
/**
 * Live funding from Safe balances (docs/balance-funding-design-2026-09-12.md).
 *
 * The headline "raised" is what the Safe holds right now, priced with the
 * same Chainlink feeds the verifier uses, plus what the admin has recorded as
 * paid out. Page reads return the last saved balances immediately. A separate
 * request refreshes stale data while those values remain on screen. KV shares
 * both the snapshot and refresh lease across instances; no timer is needed.
 * The donation ledger is the fallback before the first successful read.
 */
import { type Address, hexToBigInt } from "viem";
import { balanceCall, multicall } from "../chain/multicall.ts";
import type { Chain } from "../chain/mod.ts";
import type { Db } from "../db/mod.ts";
import type { Donation, Initiative, Pledge } from "../db/types.ts";
import { K } from "../db/keys.ts";
import { type DaoPayment, daoPayments } from "../lib/dao-payment.ts";

/** How long one Safe's balance read is reused before the chain is asked again. */
export const BALANCE_TTL_SECS = 120;
export const BALANCE_RETRY_SECS = 60;
/** A crashed worker cannot hold the refresh lease indefinitely. */
export const BALANCE_LEASE_SECS = 120;

export interface Holding {
  symbol: string;
  amount: number;
  usd: number;
}

export interface SafeBalances {
  usd: number;
  holdings: Holding[];
  at: number;
}

export interface CachedBalances {
  value: SafeBalances | null;
  /** Freshness deadline, retry cooldown, or an in-progress refresh's lease. */
  refreshAfter: number;
  /** When it was last read, if later than `value.at`: an unchanged balance keeps its value. */
  readAt?: number;
}

export interface FundingSummary {
  /** Open pledges only: not withdrawn, and not received. */
  pledged: number;
  /** Pledges the admin marked received. Their money arrived as a donation, so
   * it is inside `donated` and stays out of `total`. */
  received: number;
  /** Balance value + paid out when live; the ledger's confirmed total otherwise. */
  donated: number;
  total: number;
  /** True when `donated` comes from a saved chain balance, which may be stale. */
  live: boolean;
  /** A background client request may refresh this Safe (the server rechecks). */
  refreshDue: boolean;
  /** The ledger's confirmed total, for reconciliation. */
  ledger: number;
  paidOut: number;
  /** TheDAO's own payments, inside `donated` and `ledger`.
   * Only with one; never served (award-funding.ts takes it out). */
  dao?: { payments: DaoPayment[] };
}

/** Every Safe's last read balances, by lowercase address (K.safeBalancesView). */
export type BalanceView = Record<string, SafeBalances>;
/** When the job last read every Safe of the view, and how long that is fresh. */
export interface BalanceViewChecked {
  at: number;
  ttlSecs: number;
  /** The view's versionstamp: an isolate holding a copy of the same one needs no read. */
  version?: string | null;
}
/** Under Deno KV's 64 KiB value cap; past it the job keeps each Safe's own key instead. */
const VIEW_MAX_CHARS = 60_000;

const sameBalances = (a: SafeBalances | undefined, b: SafeBalances) =>
  a !== undefined && a.usd === b.usd && a.holdings.length === b.holdings.length &&
  a.holdings.every((h, i) =>
    h.symbol === b.holdings[i].symbol && h.amount === b.holdings[i].amount &&
    h.usd === b.holdings[i].usd
  );

/** A Safe's snapshot from its own key and the job's view: the newer read wins, and it is
 * fresh while either says so (on a tie, its own key). The job writes the view only when a balance moved, so an
 * older read in it can still be today's value; the checked stamp says how fresh it is. */
export function mergeBalances(
  own: CachedBalances | null,
  view: SafeBalances | undefined,
  checked: BalanceViewChecked | null,
): CachedBalances | null {
  if (!view || !checked) return own;
  const fromView = {
    value: view,
    refreshAfter: checked.at + checked.ttlSecs,
    readAt: checked.at,
  };
  if (!own) return fromView;
  const mine = Boolean(own.value && own.value.at >= view.at);
  return {
    // In the same second, the Safe's own key wins: only a donation writes it then.
    value: mine ? own.value : view,
    readAt: mine ? own.value!.at : checked.at,
    refreshAfter: Math.max(own.refreshAfter, fromView.refreshAfter),
  };
}

export interface FundingDeps {
  db: Db;
  chain: Chain;
  now: () => number;
  log?: (msg: string) => void;
}

const cents = (n: number) => Math.round(n * 100) / 100;

export function createFunding(deps: FundingDeps) {
  const inflight = new Map<string, Promise<CachedBalances | null>>();
  /** This isolate's copy of the job's balance view, by its versionstamp. */
  let viewCopy: { version: string; view: BalanceView } | null = null;
  const kv = deps.db.kv;

  /** Every Safe's balance of every counted token in one Multicall3 batch (chunked),
   * then one price per symbol held. A Safe with any failed read is an Error, so
   * its last good snapshot stays rather than dropping to a partial total. `fresh`: prices
   * read now too, not the cached ones. */
  async function readMany(safes: string[], fresh = false): Promise<(SafeBalances | Error)[]> {
    const tokens = Object.entries(await deps.chain.countedTokens());
    const calls = safes.flatMap((safe) =>
      tokens.map(([symbol, [address]]) =>
        balanceCall(symbol === "ETH" ? "native" : address as Address, safe as Address)
      )
    );
    const results = await multicall(deps.chain.rpc, calls);
    const amounts = safes.map((_, s) =>
      tokens.map(([symbol, [, decimals]], t) => {
        const r = results[s * tokens.length + t];
        // A token address without code answers "0x": zero, as a direct balanceOf did.
        const raw = r.data === "0x" ? 0n : hexToBigInt(r.data);
        return r.ok ? { symbol, amount: Number(raw) / 10 ** decimals } : null;
      })
    );
    const held = new Set(amounts.flat().filter((a) => a && a.amount > 0).map((a) => a!.symbol));
    const rates = new Map<string, number | Error>(
      await Promise.all(
        [...held].map(async (symbol): Promise<[string, number | Error]> => {
          try {
            return [symbol, await deps.chain.usdRate(symbol, fresh)];
          } catch (e) {
            return [symbol, e instanceof Error ? e : new Error(String(e))];
          }
        }),
      ),
    );
    return amounts.map((row, s) => {
      if (row.some((a) => a === null)) {
        return new Error(`balance read reverted for ${safes[s]}`);
      }
      const holdings: Holding[] = [];
      for (const { symbol, amount } of row as { symbol: string; amount: number }[]) {
        if (amount <= 0) continue;
        const rate = rates.get(symbol)!;
        if (rate instanceof Error) return rate;
        holdings.push({ symbol, amount, usd: cents(amount * rate) });
      }
      holdings.sort((a, b) => b.usd - a.usd);
      return { usd: cents(holdings.reduce((n, h) => n + h.usd, 0)), holdings, at: deps.now() };
    });
  }

  /** Refreshes every given Safe that is due and not leased elsewhere, with one
   * batched chain read for all of them. Each Safe keeps its own KV snapshot and lease.
   * `soonSecs` counts those due within that time too; `ttlSecs` is how long what it reads
   * is fresh. Returns the snapshots it read or wrote, by lowercase Safe. */
  async function refreshMany(
    safes: string[],
    { soonSecs = 0, ttlSecs = BALANCE_TTL_SECS, view = false } = {},
  ): Promise<Map<string, CachedBalances>> {
    if (view) {
      const out = await refreshView(safes, ttlSecs);
      if (out) return out;
    }
    const out = new Map<string, CachedBalances>();
    const leased = (await Promise.all(
      [...new Set(safes.map((s) => s.toLowerCase()))].map(async (safe) => {
        const key = K.safeBalances(safe);
        const previous = await kv.get<CachedBalances>(key);
        if (previous.value && previous.value.refreshAfter > deps.now() + soonSecs) {
          out.set(safe, previous.value);
          return null;
        }
        const value = previous.value?.value ?? null;
        const lease = await kv.atomic().check(previous)
          .set(key, { value, refreshAfter: deps.now() + BALANCE_LEASE_SECS })
          .commit();
        return lease.ok ? { safe, key, value, versionstamp: lease.versionstamp } : null;
      }),
    )).filter((x) => x !== null);
    if (!leased.length) return out;

    let read: (SafeBalances | Error)[];
    try {
      read = await readMany(leased.map((l) => l.safe));
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      read = leased.map(() => err);
    }
    await Promise.all(leased.map(async ({ safe, key, value, versionstamp }, i) => {
      const got = read[i];
      if (got instanceof Error) deps.log?.(`balances ${safe}: ${got.message}`);
      const next: CachedBalances = got instanceof Error
        ? { value, refreshAfter: deps.now() + BALANCE_RETRY_SECS }
        : { value: got, refreshAfter: deps.now() + ttlSecs };
      // A late worker must not overwrite a newer refresh or a donation invalidation.
      const done = await kv.atomic().check({ key, versionstamp }).set(key, next).commit();
      if (done.ok) out.set(safe, next);
    }));
    return out;
  }

  /** The board's job: every Safe read in one batch into one value, written only when a
   * balance moved, plus the small stamp saying when they were read. No lease: the job's
   * runs never overlap, and a Safe's own key, if newer, still wins (mergeBalances).
   * Null when the view outgrew one value: the caller refreshes each Safe's own key. */
  async function refreshView(
    safes: string[],
    ttlSecs: number,
  ): Promise<Map<string, CachedBalances> | null> {
    const all = [...new Set(safes.map((s) => s.toLowerCase()))];
    const entry = await kv.get<BalanceView>(K.safeBalancesView());
    const prev = entry.value ?? {};
    let read: (SafeBalances | Error)[];
    try {
      read = await readMany(all);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      read = all.map(() => err);
    }
    const next: BalanceView = {};
    const out = new Map<string, CachedBalances>();
    // Safes no longer asked for leave the view.
    let changed = Object.keys(prev).some((safe) => !all.includes(safe));
    all.forEach((safe, i) => {
      const got = read[i];
      if (got instanceof Error) {
        deps.log?.(`balances ${safe}: ${got.message}`);
        if (prev[safe]) next[safe] = prev[safe];
        out.set(safe, { value: prev[safe] ?? null, refreshAfter: deps.now() + BALANCE_RETRY_SECS });
        return;
      }
      if (sameBalances(prev[safe], got)) next[safe] = prev[safe];
      else {
        next[safe] = got;
        changed = true;
      }
      out.set(safe, {
        value: next[safe],
        refreshAfter: deps.now() + ttlSecs,
        readAt: deps.now(),
      });
    });
    let version = entry.versionstamp;
    if (changed) {
      if (JSON.stringify(next).length > VIEW_MAX_CHARS) {
        deps.log?.(`balance view too large for one value (${all.length} Safes)`);
        await kv.delete(K.safeBalancesView());
        return null;
      }
      // A concurrent writer's view is as new as this one: the next run writes again.
      const done = await kv.atomic().check(entry).set(K.safeBalancesView(), next).commit();
      // Unknown which view won: readers then fetch it again.
      version = done.ok ? done.versionstamp : null;
      if (done.ok) viewCopy = { version: done.versionstamp, view: next };
    }
    await kv.set(
      K.safeBalancesChecked(),
      { at: deps.now(), ttlSecs, version } satisfies BalanceViewChecked,
    );
    return out;
  }

  /** Each Safe's snapshot, its own key merged with the job's view, read once for all. The
   * view itself (every Safe, several units) is read only when its stamp says this isolate's
   * copy is not the latest. */
  async function snapshots(safes: string[]): Promise<Map<string, CachedBalances | null>> {
    const all = [...new Set(safes.map((s) => s.toLowerCase()))];
    const groups: string[][] = [];
    for (let i = 0; i < all.length; i += 10) groups.push(all.slice(i, i + 10));
    const [stamp, ...own] = await Promise.all([
      kv.get<BalanceViewChecked>(K.safeBalancesChecked(), deps.db.read),
      ...groups.map((g) =>
        kv.getMany<CachedBalances[]>(g.map((safe) => K.safeBalances(safe)), deps.db.read)
      ),
    ]);
    const checked = stamp.value;
    let view: BalanceView | null = null;
    if (checked?.version && viewCopy?.version === checked.version) view = viewCopy.view;
    else if (checked) {
      const e = await kv.get<BalanceView>(K.safeBalancesView(), deps.db.read);
      view = e.value;
      if (e.value && e.versionstamp) viewCopy = { version: e.versionstamp, view: e.value };
    }
    const entries = own.flat();
    return new Map(all.map((safe, i) => [
      safe,
      mergeBalances(entries[i].value, view?.[safe], checked),
    ]));
  }

  async function refresh(safe: string): Promise<CachedBalances | null> {
    await refreshMany([safe]);
    return (await snapshots([safe])).get(safe.toLowerCase()) ?? null;
  }

  async function cached(safe: string, revalidate: boolean): Promise<CachedBalances | null> {
    const key = safe.toLowerCase();
    const known = (await snapshots([key])).get(key) ?? null;
    // Fresh, from the job's view or its own key: nothing to read from the chain.
    if (!revalidate || (known && known.refreshAfter > deps.now())) return known;
    const flightKey = `${await datasetGeneration(kv)}:${key}`;
    let p = inflight.get(flightKey);
    if (!p) {
      p = refresh(key).finally(() => inflight.delete(flightKey));
      inflight.set(flightKey, p);
    }
    return await p;
  }

  /** Snapshot only by default; an explicit refresh still respects freshness and the lease. */
  async function balances(safe: string, revalidate = false): Promise<SafeBalances | null> {
    return (await cached(safe, revalidate))?.value ?? null;
  }

  /** Verified donations can make this Safe eligible for an earlier refresh. */
  async function invalidate(safe: string): Promise<void> {
    const key = K.safeBalances(safe);
    for (let i = 0; i < 8; i++) {
      const entry = await kv.get<CachedBalances>(key);
      if (!entry.value) return;
      if (
        (await kv.atomic().check(entry)
          .set(key, { value: entry.value.value, refreshAfter: 0 }).commit()).ok
      ) return;
    }
  }

  /** The summary from rows the caller already holds (active pledges and
   * confirmed donations, as the repos list them), so a page that shows the
   * rows too reads them once. Only the Safe balance snapshot is fetched here. */
  function summaryFrom(
    initiative: Initiative,
    pledges: Pledge[],
    donations: Donation[],
    revalidate = false,
    /** As in `summaryOf`. */
    known?: CachedBalances | null,
  ): Promise<FundingSummary> {
    const sumOf = (status: Pledge["status"]) =>
      pledges.filter((p) => p.status === status).reduce((s, p) => s + p.amountUsd, 0);
    const ledger = donations.filter((d) => d.status === "confirmed")
      .reduce((s, d) => s + d.amountUsd, 0);
    return summaryOf(
      initiative,
      {
        pledged: sumOf("pledged"),
        received: sumOf("received"),
        ledger,
        dao: daoPayments(donations),
      },
      revalidate,
      known,
    );
  }

  /** The summary from totals already summed (the board's card summary, db/cards.ts):
   * open pledges, received pledges and confirmed donation rows in USD. */
  async function summaryOf(
    initiative: Pick<Initiative, "safeAddress" | "paidOutUsd">,
    rows: { pledged: number; received: number; ledger: number; dao?: DaoPayment[] },
    revalidate = false,
    /** The Safe's snapshot, where the caller just read it (null: it has none). */
    known?: CachedBalances | null,
  ): Promise<FundingSummary> {
    const { pledged, received, ledger } = rows;
    const paidOut = initiative.paidOutUsd ?? 0;
    const snapshot = initiative.safeAddress
      ? known !== undefined ? known : await cached(initiative.safeAddress, revalidate)
      : null;
    const b = snapshot?.value;
    const donated = cents(b ? b.usd + paidOut : ledger);
    return {
      pledged: cents(pledged),
      received: cents(received),
      donated,
      total: cents(pledged + donated),
      live: Boolean(b),
      refreshDue: Boolean(
        initiative.safeAddress && (!snapshot || snapshot.refreshAfter <= deps.now()),
      ),
      ledger: cents(ledger),
      paidOut: cents(paidOut),
      ...(rows.dao?.length
        ? {
          dao: {
            payments: rows.dao.map(({ usd, at }) => ({
              usd,
              at,
              held: !b || at <= (snapshot!.readAt ?? b.at),
            })),
          },
        }
        : {}),
    };
  }

  async function summary(initiative: Initiative, revalidate = false): Promise<FundingSummary> {
    const [pledges, donations] = await Promise.all([
      deps.db.pledges.list(initiative.id),
      deps.db.donations.list(initiative.id),
    ]);
    return summaryFrom(initiative, pledges, donations, revalidate);
  }

  /** The summary as of this moment, for a decision that can't be undone: the Safe and
   * the prices read from the chain now, however fresh its snapshot, and kept as the new one.
   * With what the Safe has in it, by token. Null when that read
   * fails: an older balance is never used in its place. */
  async function summaryNow(
    initiative: Initiative,
  ): Promise<(FundingSummary & { holdings: Holding[] }) | null> {
    let known: CachedBalances | null = null;
    if (initiative.safeAddress) {
      let read: SafeBalances | Error;
      try {
        // A token that failed its check is left out of a balance: too little, then.
        [read] = await deps.chain.allTokensCounted()
          ? await readMany([initiative.safeAddress], true)
          : [new Error("not every token could be checked")];
      } catch (e) {
        read = e instanceof Error ? e : new Error(String(e));
      }
      if (read instanceof Error) {
        deps.log?.(`balances ${initiative.safeAddress}: ${read.message}`);
        return null;
      }
      known = { value: read, refreshAfter: deps.now() + BALANCE_TTL_SECS };
      await kv.set(K.safeBalances(initiative.safeAddress), known);
    }
    const [pledges, donations] = await Promise.all([
      deps.db.pledges.list(initiative.id, false, true),
      deps.db.donations.list(initiative.id, true, true),
    ]);
    const summary = await summaryFrom(initiative, pledges, donations, false, known);
    return { ...summary, holdings: known?.value?.holdings ?? [] };
  }

  return {
    balances,
    refreshMany,
    snapshots,
    summary,
    summaryNow,
    summaryFrom,
    summaryOf,
    invalidate,
  };
}

export type Funding = ReturnType<typeof createFunding>;
