/**
 * The two decisions about a raise's money that nothing on the site undoes: confirming that it
 * reached its minimum, which makes its pledges due, and closing it, which withdraws them when
 * it didn't. Each acts on a total counted now, with the Safe read from the chain, and only
 * when that is what the admin saw, with anything in it that may count twice. A refusal says
 * the current ones.
 */
import type { Deps } from "../middleware/context.ts";
import type { Donation, Initiative, Pledge } from "../db/types.ts";
import type { Holding } from "./funding.ts";
import { TOKENS } from "../config.ts";
import type { RaiseChange, RaiseRow } from "../db/initiatives.ts";
import { HttpError } from "../lib/errors.ts";
import { minimumOf, raiseState, reachedMark } from "../../shared/raise.ts";

/** Money in the total that may be there twice: as a pledge still open, and as its payment. */
export interface PossibleDouble {
  /** Everything that is shown of it: an admin has seen it when they send this back. */
  id: string;
  /** A recorded donation about as large as an open pledge, one still being checked, or what
   * the Safe has more than the recorded donations explain. */
  kind: "donation" | "pending" | "unexplained";
  txHash?: string;
  /** Of an unexplained amount, in the token. */
  symbol?: string;
  amount?: number;
  /** 0 while unknown (a pending donation). */
  amountUsd: number;
  /** Whose open pledges it is about as large as (within 1%). */
  companies: string[];
}

const cents = (n: number) => Math.round(n * 100);
/** Unexplained money worth less is dust, not a pledge. */
const DUST_USD = 1;

const symbolOf = (address: string): string | undefined =>
  address.toLowerCase() === "native"
    ? "ETH"
    : Object.keys(TOKENS).find((s) => TOKENS[s][0].toLowerCase() === address.toLowerCase());

/** What the Safe should have of each token by its recorded donations and its own swaps. */
function recorded(donations: Donation[]): Map<string, number> {
  const out = new Map<string, number>();
  const add = (symbol: string | undefined, raw: string, sign: 1 | -1) => {
    const decimals = symbol === "ETH" ? 18 : TOKENS[symbol ?? ""]?.[1];
    if (!symbol || decimals === undefined || !raw) return;
    out.set(symbol, (out.get(symbol) ?? 0) + sign * Number(raw) / 10 ** decimals);
  };
  for (const d of donations) {
    if (d.status === "confirmed" || d.status === "swap") add(d.tokenSymbol, d.amountRaw, 1);
    if (d.status === "swap" && d.swap) add(symbolOf(d.swap.soldToken), d.swap.soldRaw, -1);
  }
  return out;
}

/**
 * What to look at before the total is relied on. The balance is compared with the records per
 * token, in the token: a moving ETH price is no payment. `holdings`: what the Safe has, when
 * the total counts its balance.
 */
export function possibleDoubles(
  pledges: Pick<Pledge, "company" | "amountUsd" | "status">[],
  donations: Donation[],
  holdings: Holding[] = [],
): PossibleDouble[] {
  const open = pledges.filter((p) => p.status === "pledged");
  const out: PossibleDouble[] = [];
  for (const d of donations) {
    // A hash no node has seen is in no balance, and anyone can send one.
    if (d.status !== "confirmed" && !(d.status === "pending" && d.seenOnChain)) continue;
    const kind = d.status === "pending" ? "pending" : "donation";
    const { txHash, amountUsd } = d;
    const companies = [
      ...new Set(
        open.filter((p) =>
          Math.abs(cents(amountUsd) - cents(p.amountUsd)) * 100 <= cents(p.amountUsd)
        ).map((p) => p.company),
      ),
    ].sort();
    if (kind === "donation" && !companies.length) continue;
    const id = [kind, txHash, d.tokenAddress, cents(amountUsd), ...companies].join(":");
    out.push({ id, kind, txHash, amountUsd, companies });
  }
  const known = recorded(donations);
  for (const { symbol, amount: all, usd } of holdings) {
    const amount = Number((all - (known.get(symbol) ?? 0)).toFixed(6));
    const amountUsd = cents(usd * amount / all) / 100;
    if (amountUsd < DUST_USD) continue;
    const id = ["unexplained", symbol, amount].join(":");
    out.push({ id, kind: "unexplained", symbol, amount, amountUsd, companies: [] });
  }
  return out;
}

/** What an admin decided on: the total, and the ids of the possible doubles shown with it. */
export interface Seen {
  totalUsd: number;
  doubles: string[];
}

export function raiseMoney(deps: Pick<Deps, "db" | "funding" | "now">) {
  const { db } = deps;
  const now = () => Math.floor(deps.now());

  const CHANGED = "The total changed. Look at it, then try again.";
  const changed = (totalUsd: number, why = CHANGED) => new HttpError(409, why, { totalUsd });

  function assertSeen(doubles: PossibleDouble[], seen: Seen, totalUsd: number) {
    const ids = new Set(seen.doubles);
    if (ids.size === doubles.length && doubles.every((d) => ids.has(d.id))) return;
    throw new HttpError(
      409,
      doubles.length ? "Some of this money may be counted twice. Look at it first." : CHANGED,
      { totalUsd, possibleDoubles: doubles },
    );
  }

  function assertOpen(r: Initiative): asserts r is RaiseRow {
    if (r.type !== "raise" || !r.raise) throw new HttpError(400, "Not a raise.");
    if (r.status !== "approved") throw new HttpError(409, "This raise isn't on the site.");
    if (r.raise.final) throw new HttpError(409, "This raise is closed for good.");
  }

  /** Count the total, then decide on it, against the row the write is checked with. Counted
   * again when a pledge or a donation came in between. */
  async function decide(
    id: string,
    seen: Seen,
    change: (row: RaiseRow, totalUsd: number) => RaiseChange | null,
  ): Promise<Initiative> {
    for (let i = 0; i < 3; i++) {
      // Its version before the rows it stands for.
      const version = await db.cards.version(id);
      const row = await db.initiatives.get(id);
      if (!row) throw new HttpError(404, "not found");
      assertOpen(row);
      const summary = await deps.funding.summaryNow(row);
      if (!summary) {
        throw new HttpError(
          503,
          "Couldn't read the Safe's balance, so nothing changed. Try again.",
        );
      }
      const doubles = possibleDoubles(
        await db.pledges.list(id, false, true),
        await db.donations.list(id, false, true),
        summary.holdings,
      );
      const next = await db.initiatives.changeRaise(id, (current) => {
        assertOpen(current);
        const done = change(current, summary.total);
        if (done) assertSeen(doubles, seen, summary.total);
        return done;
      }, { version, row });
      if (next) return next;
    }
    throw new HttpError(409, "This raise is being changed. Try again.");
  }

  /** Once: a second call changes nothing. More than the admin saw is fine, under the minimum
   * is not. */
  async function confirmMinimum(row: Initiative, seen: Seen): Promise<Initiative> {
    assertOpen(row);
    if (row.raise.minimumReachedAt !== null) return row;
    return await decide(row.id, seen, ({ raise }, totalUsd) => {
      if (raise.minimumReachedAt !== null) return null;
      if (totalUsd < minimumOf(raise)) throw changed(totalUsd, "The total is under the minimum.");
      if (seen.totalUsd < minimumOf(raise)) throw changed(totalUsd);
      const confirmed = { ...raise, minimumReachedAt: now() };
      return { raise: { ...confirmed, topMark: reachedMark(confirmed, totalUsd) } };
    });
  }

  /** For good, at exactly the dollars the admin saw. Closing as reached confirms the minimum
   * too; under it, every open pledge is withdrawn in the same write. */
  async function close(row: Initiative, seen: Seen, reached: boolean): Promise<Initiative> {
    assertOpen(row);
    return await decide(row.id, seen, ({ raise }, totalUsd) => {
      const at = now();
      if (!["closing", "full"].includes(raiseState(raise, totalUsd, at))) {
        throw changed(totalUsd, "This raise is still open.");
      }
      if (Math.floor(seen.totalUsd) !== Math.floor(totalUsd)) throw changed(totalUsd);
      const did = raise.minimumReachedAt !== null || totalUsd >= minimumOf(raise);
      if (did !== reached) {
        throw changed(totalUsd, `This raise ${did ? "reached" : "didn't reach"} its minimum.`);
      }
      const final = { at, totalUsd, reached };
      if (!reached) return { raise: { ...raise, final }, withdrawPledges: true };
      const confirmed = { ...raise, minimumReachedAt: raise.minimumReachedAt ?? at };
      return { raise: { ...confirmed, topMark: reachedMark(confirmed, totalUsd), final } };
    });
  }

  return { confirmMinimum, close };
}
