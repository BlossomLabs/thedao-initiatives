import { datasetGeneration } from "../db/dataset.ts";
import { Hono } from "hono";
import type { Deps, Vars } from "../middleware/context.ts";
import { currentVote } from "../services/vote-active.ts";
import { onBallotSlugs, type VoteManifest } from "../../shared/vote/manifest.ts";
import { countedTotal, raiseState, takesMoney } from "../../shared/raise.ts";
import { cardInitiative, ipfsUrl, raiseJson } from "../lib/json.ts";
import type { Donation, Pledge, SafeSyncState } from "../db/types.ts";
import type { CardRow } from "../db/initiatives.ts";
import type { CardSummary } from "../db/cards.ts";
import type { CachedBalances, FundingSummary } from "../services/funding.ts";
import { chainStateFresh, tokensUsable } from "../chain/mod.ts";
import {
  ledgerStatus,
  logsLedger,
  refreshLedgers,
  refreshLedgersFromLogs,
  safeApiPausedUntil,
  scanState,
} from "../services/ledger.ts";
import type { DonationScanState } from "../services/donation-scan.ts";
import { sharedChainState } from "../services/chain-state.ts";
import { boardJobRuns, loadBoardData } from "../services/board-snapshot.ts";
import { createSnapshotCache, type SnapshotCache } from "../lib/snapshot-cache.ts";
import { ballotClosed, DEFAULT_VOTE, type VoteSettings, voteState } from "../../shared/vote.ts";
import { buildBriefs } from "../services/vote-briefs.ts";
import { type FinalAwards, readFinalAwards } from "../services/vote-final-awards.ts";
import {
  applyAward,
  awardContext,
  servedSummary,
  type VoteAward,
} from "../services/award-funding.ts";
import type { VoteBrief } from "../../shared/vote/brief.ts";
import { shownLogoCid } from "../../shared/pledge-logo.ts";

/** The vote-eligibility settings, the defaults until an admin saves them. */
export const voteSettings = async (deps: Pick<Deps, "db">): Promise<VoteSettings> => ({
  ...DEFAULT_VOTE,
  ...(await deps.db.meta.getPublic<VoteSettings>("vote_settings")),
});

export interface Card {
  initiative: ReturnType<typeof cardInitiative>;
  summary: FundingSummary;
  pct: number;
  /** Pledgers and donors together (backerCount). */
  backers: number;
  donations: number;
  ledger: Awaited<ReturnType<typeof ledgerStatus>>;
  /** The "Pledged by" strip, at most four: the pledgers with a logo, or, while none
   * has one, the pledgers themselves with an empty `logoUrl` (drawn as silhouettes). */
  logos: { company: string; logoUrl: string; url: string }[];
  funded: boolean;
  donationsEnabled: boolean;
  /** An admin opened its withdrawals (`withdrawalsOpen`): it takes no more money. */
  returning?: boolean;
  /** Where it stands for TheDAO's vote; only while the vote display is on. "closed": past
   * the deadline to qualify and not on the ballot, so Open for funding only. */
  vote?: ReturnType<typeof voteState>["kind"] | "ballot" | "closed";
  /** Once the real vote has closed: what TheDAO pays this initiative up to its goal
   * (none: the vote gave it nothing). */
  voteAward?: VoteAward;
  /** A raise's marks, closing time and state; only on one. */
  raise?: NonNullable<ReturnType<typeof raiseJson>>;
}

/** Raised its whole goal. Never said of a raise: at its maximum it is full. */
const isFunded = (r: Pick<CardRow, "type" | "goalUsd">, totalUsd: number): boolean =>
  r.type !== "raise" && Boolean(r.goalUsd && totalUsd >= r.goalUsd);

export const pctOf = (total: number, goal: number): number =>
  goal ? Math.min(100, Math.round((1000 * total) / goal) / 10) : 0;

/** Everyone behind an initiative: open pledges, plus each distinct address with a
 * confirmed donation. A received pledge was paid, so its backer is already among
 * the donors and is not counted a second time. */
export function backerCount(pledges: Pledge[], donations: Donation[]): number {
  const donors = new Set(donations.map((d) => d.donor.toLowerCase()).filter(Boolean));
  return pledges.filter((p) => p.status === "pledged").length + donors.size;
}

export interface Sponsor {
  company: string;
  logoUrl: string;
  url: string;
  totalUsd: number;
}

/** What a company has to pledge in total for a slot among the top sponsors. */
export const SPONSOR_MIN_USD = 10000;

/** The leaderboard of pledgers across the published initiatives: withdrawn pledges
 * do not count, and one company is one row whatever the casing or spacing of its
 * name. Only those at SPONSOR_MIN_USD or more, biggest total first, then by name.
 * The board scrolls through all of them; `limit` only keeps the response bounded. */
export function topSponsors(
  config: Deps["config"],
  rows: Pick<CardSummary, "pledges">[],
  limit = 50,
): Sponsor[] {
  const by = new Map<string, { pledges: CardSummary["pledges"]; total: number }>();
  for (const { pledges } of rows) {
    for (const p of pledges) {
      if (p.status === "withdrawn" || !(p.amountUsd > 0)) continue;
      const key = p.company.trim().replace(/\s+/g, " ").toLowerCase();
      if (!key) continue;
      const s = by.get(key) ?? { pledges: [] as CardSummary["pledges"], total: 0 };
      s.pledges.push(p);
      s.total += p.amountUsd;
      by.set(key, s);
    }
  }
  return [...by.values()]
    .filter((s) => s.total >= SPONSOR_MIN_USD)
    .map((s) => {
      const lead = [...s.pledges].sort((a, b) => b.amountUsd - a.amountUsd)[0];
      return {
        company: lead.company.trim(),
        logoUrl: ipfsUrl(config, s.pledges.map(shownLogoCid).find(Boolean) ?? ""),
        url: s.pledges.find((p) => p.url)?.url ?? "",
        totalUsd: s.total,
      };
    })
    .sort((a, b) => b.totalUsd - a.totalUsd || a.company.localeCompare(b.company))
    .slice(0, limit);
}

/** Board order: admin pins first (1 = top), then total raised (a closed raise by its final
 * total), newest on ties. */
export function orderCards<
  T extends {
    initiative: { sortRank: number | null; createdAt: number };
  } & Parameters<typeof countedTotal>[0],
>(cards: T[]): T[] {
  const key = (c: T) => {
    const rank = c.initiative.sortRank;
    const pinned = rank !== null && rank > 0;
    return [pinned ? 0 : 1, pinned ? rank : 0, -countedTotal(c), -c.initiative.createdAt];
  };
  return [...cards].sort((a, b) => {
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
    return 0;
  });
}

/** From the card row and its summary (#46, #47): one wave for the ledger status
 * and the Safe balance snapshot, no pledge or donation rows. */
export async function buildCard(
  deps: Deps,
  r: CardRow,
  s: CardSummary,
  tokensOk: boolean,
  safeApiPausedUntil = 0,
  known: {
    balances?: CachedBalances | null;
    sync?: SafeSyncState;
    scan?: DonationScanState | null;
  } = {},
): Promise<Card> {
  const sumOf = (status: Pledge["status"]) =>
    s.pledges.filter((p) => p.status === status).reduce((n, p) => n + p.amountUsd, 0);
  const [summary, ledger] = await Promise.all([
    deps.funding.summaryOf(
      r,
      { pledged: sumOf("pledged"), received: sumOf("received"), ledger: s.donatedUsd, dao: s.dao },
      false,
      known.balances,
    ),
    ledgerStatus(deps, r, safeApiPausedUntil, known.sync, known.scan),
  ]);
  const raise = raiseJson(r, summary.total, deps.now());
  const withLogo = s.pledges.filter((p) => shownLogoCid(p));
  return {
    initiative: cardInitiative(r),
    summary,
    pct: pctOf(summary.total, r.goalUsd),
    // The same rule as backerCount, from the summary's counts.
    backers: s.pledges.filter((p) => p.status === "pledged").length + s.donors,
    donations: s.donations,
    ledger,
    logos: (withLogo.length ? withLogo : s.pledges).slice(0, 4)
      .map((p) => ({
        company: p.company,
        logoUrl: ipfsUrl(deps.config, shownLogoCid(p)),
        url: p.url,
      })),
    funded: isFunded(r, summary.total),
    donationsEnabled: Boolean(
      tokensOk && r.safeAddress && r.status === "approved" && !r.withdrawalsOpen,
    ),
    ...(r.withdrawalsOpen ? { returning: true } : {}),
    ...(raise ? { raise } : {}),
  };
}

/** The card with every "refresh me" flag off, for a paused refresh. */
export function quietCard<T extends Card>(card: T): T {
  return {
    ...card,
    summary: { ...card.summary, refreshDue: false },
    ledger: card.ledger ? { ...card.ledger, refreshDue: false } : card.ledger,
  };
}

/** While the board's job runs, nobody is asked to refresh, nor to poll for one that was
 * running when the shared board was built. */
function scheduledCard<T extends Card>(card: T): T {
  const c = quietCard(card);
  return { ...c, ledger: c.ledger ? { ...c.ledger, updating: false } : c.ledger };
}

/** The board as built, before a maintenance pause quiets it. */
export type BoardCache = SnapshotCache<Awaited<ReturnType<typeof buildBoard>>>;

/** Each isolate serves its last built board for a few seconds: it is public, polled, and costs
 * a KV read wave per card. app.ts clears it after every write request. */
export const createBoardCache = (deps: Deps): BoardCache => {
  const generations = new Map<string, BoardCache>();
  const current = async () => {
    const key = await datasetGeneration(deps.db.kv);
    let cache = generations.get(key);
    if (!cache) {
      cache = createSnapshotCache(deps.now, deps.config.boardCacheSecs);
      generations.set(key, cache);
      if (generations.size > 4) generations.delete(generations.keys().next().value!);
    }
    return cache;
  };
  return {
    get: async (build) => (await current()).get(build),
    rebuild: async (build) => (await current()).rebuild(build),
    clear: () => {
      for (const cache of generations.values()) cache.clear();
    },
  };
};

/** What every card and total is made of: the costly half of the board, shared by every
 * isolate through KV while the board's job runs (services/board-snapshot.ts). What depends
 * on the clock or the vote's round is added on each isolate (`buildBoard`). */
export async function buildBoardData(
  deps: Deps,
  refresh: boolean,
  o: {
    balances?: { soonSecs: number; ttlSecs: number; view?: boolean };
    ledgersSoon?: number;
  } = {},
) {
  const { db, config } = deps;
  // Logs mode: one shared scan checks every Safe, and its state is every card's ledger.
  const logs = config.donationDiscovery === "logs";
  const [initiatives, state, seen] = await Promise.all([
    db.initiatives.cards("approved"),
    sharedChainState(deps, refresh),
    logs && !refresh ? scanState(deps) : undefined,
  ]);
  const syncs = new Map<string, SafeSyncState>();
  let balances = new Map<string, CachedBalances | null>();
  let scan: DonationScanState | null | undefined = seen;
  if (refresh) {
    // Every due Safe's balances in one batched chain read, alongside the ledgers;
    // the cards are made from what these read and saved.
    [, balances] = await Promise.all([
      logs
        ? refreshLedgersFromLogs(deps, initiatives).then((r) => scan = r.scan)
        : refreshLedgers(deps, initiatives, false, { soonSecs: o.ledgersSoon, states: syncs }),
      deps.funding.refreshMany(
        initiatives.map((x) => x.safeAddress).filter(Boolean),
        o.balances,
      ),
    ]);
  }
  const tokensOk = tokensUsable(state);
  // Read after the ledgers ran, so a 429 they just hit already quiets every card.
  const [summaries, pausedUntil] = await Promise.all([
    db.cards.summaries(initiatives.map((x) => x.id)),
    safeApiPausedUntil(deps),
    // Every Safe's snapshot in one read of the job's view, not one read per card.
    refresh ? undefined : deps.funding.snapshots(
      initiatives.map((x) => x.safeAddress).filter(Boolean),
    ).then((m) => balances = m),
  ]);
  const cards = orderCards(
    await Promise.all(
      initiatives.map((x, i) =>
        buildCard(deps, x, summaries[i], tokensOk, pausedUntil, {
          balances: x.safeAddress ? balances.get(x.safeAddress.toLowerCase()) : undefined,
          sync: syncs.get(x.id),
          scan,
        })
      ),
    ),
  );
  return {
    refreshDue: !chainStateFresh(state, deps.now()),
    cards,
    sponsors: topSponsors(config, summaries),
    totals: totalsOf(cards),
    tokensOk,
    chainDetail: state.detail,
    /** When the cards were last made from their rows, not patched (patchBoardData). */
    builtAt: deps.now(),
  };
}
export type BoardData = Awaited<ReturnType<typeof buildBoardData>>;

const totalsOf = (cards: Card[]) => ({
  count: cards.length,
  goal: cards.reduce((n, x) => n + x.initiative.goalUsd, 0),
  raised: cards.reduce((n, x) => n + countedTotal(x), 0),
  backers: cards.reduce((n, x) => n + x.backers, 0),
  donations: cards.reduce((n, x) => n + x.donations, 0),
});

/** The board's job when the stored board still holds (logs mode, and no write dropped it):
 * the cards as they were, with the balances and ledger just read. Their rows and summaries
 * are not read again: any write that changes them drops the stored board
 * (board-snapshot.ts dropBoardData). Null when the scan found a donation: a card's rows
 * moved, so the job builds the board from them. */
export async function patchBoardData(
  deps: Deps,
  prev: BoardData,
  o: { balances?: { soonSecs: number; ttlSecs: number; view?: boolean } } = {},
): Promise<BoardData | null> {
  const rows = prev.cards.map((c) => c.initiative);
  const [state, ledgers, balances] = await Promise.all([
    sharedChainState(deps, true),
    refreshLedgersFromLogs(deps, rows),
    deps.funding.refreshMany(rows.map((x) => x.safeAddress).filter(Boolean), o.balances),
  ]);
  if (ledgers.touched.length) return null;
  const tokensOk = tokensUsable(state);
  const cards = orderCards(
    await Promise.all(prev.cards.map(async (c): Promise<Card> => {
      const x = c.initiative;
      const summary = await deps.funding.summaryOf(
        { safeAddress: x.safeAddress, paidOutUsd: c.summary.paidOut },
        {
          pledged: c.summary.pledged,
          received: c.summary.received,
          ledger: c.summary.ledger,
          dao: c.summary.dao?.payments,
        },
        false,
        x.safeAddress ? balances.get(x.safeAddress.toLowerCase()) : undefined,
      );
      return {
        ...c,
        summary,
        pct: pctOf(summary.total, x.goalUsd),
        ledger: x.safeAddress ? logsLedger(x.safeAddress, ledgers.scan) : null,
        funded: isFunded(x, summary.total),
        donationsEnabled: Boolean(
          tokensOk && x.safeAddress && x.status === "approved" && !c.returning,
        ),
      };
    })),
  );
  return {
    ...prev,
    refreshDue: !chainStateFresh(state, deps.now()),
    cards,
    totals: totalsOf(cards),
    tokensOk,
    chainDetail: state.detail,
  };
}

/** Whether two builds show the same board, the ledgers' last check aside: visitors take
 * that from the scan (`buildBoard`), so a quiet run need not store the board again. A full
 * build is always stored, so the next runs know when it was made. */
export const sameBoard = (a: BoardData, b: BoardData): boolean => {
  const shown = (d: BoardData) =>
    JSON.stringify({
      ...d,
      cards: d.cards.map((c) => ({ ...c, ledger: c.ledger && { ...c.ledger, checkedAt: 0 } })),
    });
  return shown(a) === shown(b);
};

/** Where two boards first differ, the ledgers' last check aside (as `sameBoard`): a
 * path like `cards[3].summary.ledger`, or null when they don't. For the job's span. */
export function boardDiff(a: BoardData, b: BoardData): string | null {
  const shown = (d: BoardData): unknown =>
    JSON.parse(JSON.stringify({
      ...d,
      cards: d.cards.map((c) => ({ ...c, ledger: c.ledger && { ...c.ledger, checkedAt: 0 } })),
    }));
  const walk = (x: unknown, y: unknown, path: string): string | null => {
    if (x === y) return null;
    if (typeof x !== "object" || typeof y !== "object" || !x || !y) return path || "(root)";
    if (Array.isArray(x) !== Array.isArray(y)) return path;
    const xs = Object.keys(x), ys = Object.keys(y);
    if (xs.join() !== ys.join()) return `${path}{keys}`;
    for (const k of xs) {
      const p = Array.isArray(x) ? `${path}[${k}]` : path ? `${path}.${k}` : k;
      const d = walk((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], p);
      if (d) return d;
    }
    return null;
  };
  return walk(shown(a), shown(b), "");
}

/** The board as it is served. `refresh`: from data just refreshed, by this request. */
async function buildBoard(deps: Deps, refresh: boolean) {
  const { config } = deps;
  const logs = config.donationDiscovery === "logs";
  const [loaded, vote, round, scan] = await Promise.all([
    refresh
      ? buildBoardData(deps, true).then((data) => ({ data, scheduled: false }))
      : loadBoardData(deps, () => buildBoardData(deps, false)),
    voteSettings(deps),
    currentVote(deps).catch(() => undefined),
    // The job stores the board again only when it changed: the last check is the scan's.
    logs ? scanState(deps).catch(() => undefined) : undefined,
  ]);
  const { data } = loaded;
  // The real vote, once closed: no initiative is on a ballot any more, and each one it
  // funded carries what it got.
  const final: FinalAwards | null = vote.show && round?.manifest.kind === "real"
    ? await readFinalAwards(deps.db.kv, round.manifest).catch(() => null)
    : null;
  // Over: its final result is kept, or the latest it could end has passed.
  const awards = final && await awardContext(deps, round!.manifest, final).catch(() => null);
  const over = Boolean(final) ||
    (round?.manifest.kind === "real" && round.manifest.closesAt > 0 &&
      deps.now() >= round.manifest.closesAt);
  const ballot = over ? new Set<string>() : onBallotSlugs(round?.manifest);
  // Past the deadline to qualify, only those on the real round's ballot are still in the
  // vote. A round that couldn't be read closes nothing: its ballot is unknown.
  const closed = over || round?.manifest.kind === "real" && ballotClosed(vote, deps.now());
  const awardedCard = (c: Card): Card => {
    const x = applyAward(awards, c.initiative, c.summary);
    if (!x) return c.summary.dao ? { ...c, summary: servedSummary(c.summary) } : c;
    const goal = c.initiative.goalUsd;
    return {
      ...c,
      summary: x.summary,
      pct: pctOf(x.summary.total, goal),
      funded: Boolean(goal && x.summary.total >= goal),
      // TheDAO isn't one of its backers, nor its payments donations.
      backers: c.backers - (x.payments ? 1 : 0),
      donations: c.donations - x.payments,
      voteAward: x.voteAward,
    };
  };
  /** A raise's state moves with the clock and its balance, and it takes money only in some. */
  const raiseCard = (c: Card): Card => {
    if (!c.raise) return c;
    const state = raiseState(c.raise, c.summary.total, deps.now());
    return {
      ...c,
      raise: { ...c.raise, state },
      donationsEnabled: c.donationsEnabled && takesMoney(state),
    };
  };
  const cards = data.cards.map((stored): Card => {
    const card = scan !== undefined && stored.ledger && stored.initiative.safeAddress
      ? { ...stored, ledger: logsLedger(stored.initiative.safeAddress, scan) }
      : stored;
    const c = raiseCard(awardedCard(loaded.scheduled ? scheduledCard(card) : card));
    // A raise is never in a vote.
    return vote.show && c.initiative.type !== "raise"
      ? {
        ...c,
        vote: ballot.has(c.initiative.slug)
          ? "ballot"
          : closed
          ? "closed"
          : voteState(c.summary.total, c.initiative.goalUsd, vote).kind,
      }
      : c;
  });
  return {
    refreshDue: !loaded.scheduled && data.refreshDue,
    cards,
    sponsors: data.sponsors,
    totals: awards ? totalsOf(cards) : data.totals,
    flags: {
      aiSearch: deps.ai.searchEnabled,
      aiSearchAuto: deps.ai.searchEnabled && config.typesafeEnabled,
      tokensOk: data.tokensOk,
      chainDetail: data.chainDetail,
      uploads: deps.pinata.enabled,
      support: Boolean(config.supportUrl),
      walletConnectProjectId: config.walletConnectProjectId,
      vote,
      // The real vote has closed: the board shows what it gave, and no ballot.
      ...(over ? { voteClosed: true } : {}),
      round: boardRound(round?.manifest, deps.now()),
    },
  };
}

/** The round the site runs, as the front page needs it at once: what it is and when (so
 * the board knows whether the real vote's results take its place, with no request of
 * its own), and the whole round once the real vote has opened, so they show without
 * waiting for /api/vote/manifest. */
export function boardRound(
  m: VoteManifest | undefined,
  now: number,
): {
  kind: VoteManifest["kind"];
  chainId: VoteManifest["chainId"];
  contract: string;
  opensAt: number;
  closesAt: number;
  manifest?: VoteManifest;
} | null {
  if (!m) return null;
  const brief = {
    kind: m.kind,
    chainId: m.chainId,
    contract: m.contract,
    opensAt: m.opensAt,
    closesAt: m.closesAt,
  };
  return m.kind === "real" && now >= m.opensAt ? { ...brief, manifest: m } : brief;
}

/** The board as the public GET serves it (no refresh), for the feeds. */
export const readBoard = (deps: Deps, cache: BoardCache) =>
  cache.get(() => buildBoard(deps, false));

export function boardRoutes(deps: Deps, cache: BoardCache = createBoardCache(deps)) {
  const r = new Hono<Vars>();
  const { config } = deps;
  /** The briefs read every approved row: each isolate keeps them half a minute. */
  const briefs: SnapshotCache<Record<string, VoteBrief>> = createSnapshotCache(deps.now, 30);

  // The global profile/support UI must not load or poll the funding board.
  r.get("/settings", async (c) => {
    const [{ on, at, note }, vote] = await Promise.all([
      deps.maintenance.state(),
      voteSettings(deps),
    ]);
    return c.json({
      uploads: deps.pinata.enabled,
      support: Boolean(config.supportUrl),
      maintenance: { on, at, note },
      vote,
    });
  });

  r.get("/", async (c) => {
    // Maintenance pauses the background refreshes a read may trigger; the
    // response then says nothing is due so the client stops asking.
    const asked = c.req.query("refresh") === "1";
    const paused = asked && await deps.maintenance.on();
    // A refresh is always built, and is then the newest board this isolate has.
    // The job refreshes the board; a visitor's refresh only stands in when it doesn't run.
    const board = asked && !paused && !await boardJobRuns(deps)
      ? await cache.rebuild(() => buildBoard(deps, true))
      : await cache.get(() => buildBoard(deps, false));
    return c.json(
      paused ? { ...board, refreshDue: false, cards: board.cards.map(quietCard) } : board,
    );
  });

  /** Every approved initiative's vote brief (#96), by slug: the bullets of its card on
   * /vote. Read only: the model writes them when an admin reviews the text. */
  r.get("/vote-briefs", async (c) => {
    const out = await briefs.get(async () =>
      buildBriefs(deps, (await readBoard(deps, cache)).cards)
    );
    return c.json({ briefs: out });
  });
  return r;
}
