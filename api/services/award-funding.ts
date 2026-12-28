/** TheDAO funds each initiative its closed vote chose up to its goal: it pays the goal less
 * the donations and pledges, never below $0. The vote's own awards stay as they settled
 * (vote-final-awards.ts); this is what the site shows and what TheDAO pays.
 *
 * Three things can't be worked out from the money itself, so they are kept (AWARD_STATE_KEY):
 * - a pledge cancelled or reduced after the vote leaves a gap TheDAO doesn't fill;
 * - once TheDAO has paid, what others gave is frozen, so prices no longer move it;
 * - what a Safe sent back to TheDAO. */
import type { Tier } from "../../shared/vote/ballot.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { addrEq, addressTopic } from "../chain/address.ts";
import { SAFE_RECEIVED_TOPIC, TRANSFER_TOPIC } from "../chain/verify.ts";
import { DAO_PAYER, MIN_CONFIRMATIONS } from "../config.ts";
import type { Db } from "../db/mod.ts";
import type { Initiative, Pledge } from "../db/types.ts";
import type { DaoPayment } from "../lib/dao-payment.ts";
import type { Deps } from "../middleware/context.ts";
import type { FundingSummary } from "./funding.ts";
import { roundGoalUsd } from "./goal-requests.ts";
import { currentVote } from "./vote-active.ts";
import { type FinalAwards, readFinalAwards } from "./vote-final-awards.ts";

export const AWARD_STATE_KEY = "award_funding";
/** Paid: its payments cover this much of the amount (ETH moves between signing and sending). */
export const PAID_SHARE = 0.99;

/** A gap: `usd` missing when the others' money (ledger donations plus open pledges) was `money`. */
export type Gap = { usd: number; money: number };
/** What others had donated when TheDAO finished paying, and their ledger total then. */
export type Paid = { donated: number; ledger: number; at: number };
export type Return = { id: string; safe: string; usd: number };
export type AwardState = {
  gaps?: Record<string, Gap>;
  paid?: Record<string, Paid>;
  returns?: { cursor: number; rows: Return[] };
};

export type ToGoalInput = {
  goal: number;
  /** Open pledges. */
  pledged: number;
  /** Donated as the site reads it, TheDAO's payments included: the Safe's balance and what
   * it paid out, or (`live` false) the ledger. */
  donated: number;
  live: boolean;
  /** The ledger's donations, TheDAO's payments included. */
  ledger: number;
  payments: DaoPayment[];
  returned?: number;
  gap?: Gap;
  paid?: Paid;
};
export type ToGoal = {
  /** What TheDAO pays. */
  amount: number;
  /** What a cancelled pledge left missing. */
  missing: number;
  /** Donations and pledges toward the goal: never above it. */
  raised: number;
  /** Donated by others than TheDAO. */
  donated: number;
  paid: boolean;
  /** In the Safe above the goal: it belongs to TheDAO. */
  extra: number;
  /** TheDAO's payments cover the amount, read from a balance that holds them all. */
  settles: boolean;
};

const cents = (n: number) => Math.round(n * 100) / 100;
const sum = (xs: DaoPayment[]) => xs.reduce((n, x) => n + x.usd, 0);

/** What is left of a gap: money that came since fills it first. */
export const gapLeft = (gap: Gap | undefined, money: number): number =>
  gap ? cents(Math.max(0, gap.usd - Math.max(0, money - gap.money))) : 0;

export function fundToGoal(x: ToGoalInput): ToGoal {
  const given = sum(x.payments);
  const returned = x.returned ?? 0;
  const ledger = x.ledger - given;
  // A balance read before a payment was recorded isn't sure to hold it.
  const held = x.live ? x.payments.filter((p) => p.held !== false) : x.payments;
  const donated = cents(
    Math.max(
      0,
      x.paid
        ? x.paid.donated + ledger - x.paid.ledger
        : x.donated - sum(held) + (x.live ? returned : 0),
    ),
  );
  const total = donated + x.pledged;
  const gap = gapLeft(x.gap, ledger + x.pledged);
  const amount = cents(Math.max(0, x.goal - total - gap));
  const missing = cents(Math.max(0, x.goal - total - amount));
  const net = given - returned;
  const covers = net > 0 && net >= amount * PAID_SHARE;
  const over = Math.min(donated, Math.max(0, total - x.goal)) + Math.max(0, given - amount);
  return {
    amount,
    missing,
    raised: cents(Math.min(total, x.goal)),
    donated,
    paid: Boolean(x.paid) && covers,
    extra: cents(Math.max(0, over - returned)),
    settles: covers && held.length === x.payments.length,
  };
}

/** `voteAward` as the site serves it: `micro` is what TheDAO pays. */
export type VoteAward = {
  tier: Tier;
  micro: string;
  /** Dollars a cancelled pledge left missing: it is not funded until they come. */
  missing?: number;
  /** TheDAO has paid it. */
  paid?: true;
};

/** What an awarded initiative's goal and kept state are: read once per request. */
export type AwardContext = { manifest: VoteManifest; final: FinalAwards; state: AwardState };

export async function awardContext(
  deps: Pick<Deps, "db">,
  manifest: VoteManifest | null | undefined,
  final?: FinalAwards | null,
): Promise<AwardContext | null> {
  if (manifest?.kind !== "real") return null;
  const awards = final === undefined
    ? await readFinalAwards(deps.db.kv, manifest).catch(() => null)
    : final;
  if (!awards) return null;
  // Unread, the awards still show: only a gap or a finished payment is missing from them.
  const state = await deps.db.meta.getPublic<AwardState>(AWARD_STATE_KEY).catch(() => null) ?? {};
  return { manifest, final: awards, state };
}

type Row = Pick<Initiative, "id" | "slug" | "type" | "goalUsd" | "safeAddress">;

/** What the closed vote gave a row. A raise was never in one, even at an address that was. */
const awardOf = (final: FinalAwards | null, row: Row) =>
  row.type === "raise" ? undefined : final?.[row.slug];

/** The goal the vote used; the initiative's own when the round has none for it. */
const voteGoal = (m: VoteManifest, row: Row): number => {
  const slot = m.slugs.indexOf(row.slug);
  return (slot >= 0 && m.projects[slot] ? roundGoalUsd(m, slot) : 0) || row.goalUsd;
};

export const toGoal = (
  ctx: AwardContext | null,
  row: Row,
  summary: FundingSummary,
): ToGoal | null =>
  ctx && awardOf(ctx.final, row)
    ? fundToGoal({
      goal: voteGoal(ctx.manifest, row),
      pledged: summary.pledged,
      donated: summary.donated,
      live: summary.live,
      ledger: summary.ledger,
      payments: summary.dao?.payments ?? [],
      returned: ctx.state.returns?.rows.reduce(
        (n, r) => r.safe === row.safeAddress.toLowerCase() ? n + r.usd : n,
        0,
      ),
      gap: ctx.state.gaps?.[row.id],
      paid: ctx.state.paid?.[row.id],
    })
    : null;

/** A summary as it is served: TheDAO's payments are this module's own detail. */
export const servedSummary = ({ dao: _, ...rest }: FundingSummary): FundingSummary => rest;

/** An awarded initiative's summary and `voteAward`, as every page and feed shows them; null
 * for one the vote gave nothing. `extra` is for admins only. */
export function applyAward(ctx: AwardContext | null, row: Row, summary: FundingSummary) {
  const x = toGoal(ctx, row, summary);
  if (!x) return null;
  const { dao, ...rest } = summary;
  const voteAward: VoteAward = {
    tier: ctx!.final[row.slug].tier,
    micro: String(BigInt(Math.round(x.amount * 100)) * 10_000n),
    ...(x.missing > 0 ? { missing: x.missing } : {}),
    ...(x.paid ? { paid: true as const } : {}),
  };
  return {
    summary: {
      ...rest,
      donated: x.donated,
      total: x.raised,
      ledger: cents(summary.ledger - sum(dao?.payments ?? [])),
    } as FundingSummary,
    voteAward,
    extra: x.extra,
    payments: dao?.payments.length ?? 0,
  };
}

const owed = (p: Pick<Pledge, "status" | "amountUsd">) => p.status === "pledged" ? p.amountUsd : 0;

/** What a pledge changes to; null: removed. */
type PledgeAfter = Partial<Pick<Pledge, "status" | "amountUsd">> | null;

/** Call before a pledge is changed (`after` null: removed). What an awarded initiative loses
 * becomes a gap. Kept first, with the money it will have: a change that then fails leaves
 * more money than that, so no gap; one applied again finds nothing left to lose. */
export async function recordPledgeChange(
  deps: Deps,
  rfpId: string,
  pid: string,
  after: PledgeAfter,
): Promise<void> {
  // Its slugs and its key are all this needs: never wait for the chain, nor fail with it.
  await recordGap(deps.db, (await currentVote(deps, { stale: true }))?.manifest, rfpId, pid, after);
}

/** The same, for a caller that has the round (the content sync). */
export async function recordGap(
  db: Db,
  manifest: VoteManifest | undefined,
  rfpId: string,
  pid: string,
  after: PledgeAfter,
): Promise<void> {
  if (manifest?.kind !== "real") return;
  const before = await db.pledges.get(rfpId, pid);
  if (!before) return;
  const next = after && {
    status: after.status ?? before.status,
    amountUsd: after.amountUsd ?? before.amountUsd,
  };
  const less = owed(before) - (next ? owed(next) : 0);
  if (less <= 0) return;
  const row = await db.initiatives.get(rfpId);
  // Unread, this fails and the pledge stays as it was: never a change without its gap.
  const final = await readFinalAwards(db.kv, manifest);
  if (!row || !awardOf(final, row)) return;
  const s = await db.cards.summary(rfpId);
  const money = s.donatedUsd - sum(s.dao ?? []) + s.pledges.reduce((n, p) => n + owed(p), 0);
  await db.meta.update<AwardState>(AWARD_STATE_KEY, (cur) => {
    const gap = cur?.gaps?.[rfpId];
    // Received: its donation counted already, so the same money counts once from here on.
    if (next?.status === "received") {
      return gap
        ? {
          ...cur,
          gaps: {
            ...cur!.gaps,
            [rfpId]: { ...gap, money: Math.min(gap.money, cents(money - less)) },
          },
        }
        : cur ?? {};
    }
    return {
      ...cur,
      gaps: {
        ...cur?.gaps,
        [rfpId]: { usd: cents(gapLeft(gap, money) + less), money: cents(money - less) },
      },
    };
  });
}

/** Blocks per eth_getLogs range of the returns scan, and ranges per run. */
const RETURN_SPAN = 9_000;
const RETURN_RANGES = 10;
type Log = {
  address: string;
  topics: string[];
  data: string;
  transactionHash: string;
  logIndex?: string;
  removed?: boolean;
};

/** After the board's job read the balances and the donations: freezes what TheDAO has paid
 * for, and looks for money sent back to it. Nothing to do until TheDAO pays. */
export async function trackDaoPayments(
  deps: Deps,
  cards: { initiative: Row; summary: FundingSummary }[],
): Promise<boolean> {
  const paying = cards.filter((c) => c.summary.dao?.payments.length);
  if (!paying.length) return false;
  const seen = await awardContext(deps, (await currentVote(deps))?.manifest);
  if (!seen) return false;
  // Read again, strongly: what is written builds on it, so unread it ends the run here.
  const ctx = { ...seen, state: await deps.db.meta.get<AwardState>(AWARD_STATE_KEY) ?? {} };
  const awarded = paying.filter((c) => awardOf(ctx.final, c.initiative));
  if (!awarded.length) return false;
  const paid: Record<string, Paid> = {};
  for (const c of awarded) {
    if (ctx.state.paid?.[c.initiative.id]) continue;
    const x = toGoal(ctx, c.initiative, c.summary)!;
    if (!x.settles || !c.summary.live) continue;
    paid[c.initiative.id] = {
      donated: x.donated,
      ledger: cents(c.summary.ledger - sum(c.summary.dao!.payments)),
      at: deps.now(),
    };
  }
  const returns = await scanReturns(deps, awarded.map((c) => c.initiative.safeAddress), ctx.state)
    .catch((e) => {
      deps.log(`returns to TheDAO: ${String(e)}`);
      return null;
    });
  if (!Object.keys(paid).length && !returns) return false;
  await deps.db.meta.update<AwardState>(AWARD_STATE_KEY, (cur) => ({
    ...cur,
    paid: { ...paid, ...cur?.paid },
    ...(returns ? { returns: joinReturns(cur?.returns, returns) } : {}),
  }));
  return true;
}

/** With what another run stored meanwhile: never loses a return it found. */
const joinReturns = (
  cur: AwardState["returns"],
  next: NonNullable<AwardState["returns"]>,
): AwardState["returns"] =>
  cur
    ? {
      cursor: Math.max(cur.cursor, next.cursor),
      rows: [...new Map([...cur.rows, ...next.rows].map((r) => [r.id, r])).values()],
    }
    : next;

/** Tokens and ETH the paid Safes sent to TheDAO's, worth what they were when found. The
 * first run starts at the head: nothing can come back before TheDAO paid. */
async function scanReturns(
  deps: Deps,
  safes: string[],
  state: AwardState,
): Promise<AwardState["returns"] | null> {
  const head = await deps.chain.blockNumber() - (MIN_CONFIRMATIONS - 1);
  const prev = state.returns;
  if (!prev) return { cursor: head, rows: [] };
  if (prev.cursor >= head) return null;
  const tokens = new Map(
    Object.entries(await deps.chain.countedTokens()).filter(([s]) => s !== "ETH").map((
      [symbol, [address, decimals]],
    ) => [address.toLowerCase(), { symbol, decimals }]),
  );
  const from = safes.map(addressTopic);
  const rows = new Map(prev.rows.map((r) => [r.id, r]));
  let cursor = prev.cursor;
  for (let i = 0; i < RETURN_RANGES && cursor < head; i++) {
    const to = Math.min(cursor + RETURN_SPAN, head);
    const range = { fromBlock: hex(cursor + 1), toBlock: hex(to) };
    const found = await Promise.all([
      deps.chain.rpc("eth_getLogs", [{
        ...range,
        address: [...tokens.keys()],
        topics: [TRANSFER_TOPIC, from, addressTopic(DAO_PAYER)],
      }]),
      deps.chain.rpc("eth_getLogs", [{
        ...range,
        address: DAO_PAYER,
        topics: [SAFE_RECEIVED_TOPIC, from],
      }]),
    ]) as Log[][];
    for (const log of found.flat()) {
      if (log.removed) continue;
      const eth = addrEq(log.address, DAO_PAYER);
      const token = eth ? { symbol: "ETH", decimals: 18 } : tokens.get(log.address.toLowerCase());
      if (!token) continue;
      const id = `${log.transactionHash}:${log.logIndex ?? log.address}`.toLowerCase();
      if (rows.has(id)) continue;
      const amount = Number(BigInt(log.data)) / 10 ** token.decimals;
      rows.set(id, {
        id,
        safe: "0x" + log.topics[1].slice(-40).toLowerCase(),
        usd: cents(amount * await deps.chain.usdRate(token.symbol)),
      });
    }
    cursor = to;
  }
  return { cursor, rows: [...rows.values()] };
}
const hex = (n: number) => "0x" + n.toString(16);
