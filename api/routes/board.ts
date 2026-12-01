import { datasetGeneration } from "../db/dataset.ts";
import { Hono } from "hono";
import type { Deps, Vars } from "../middleware/context.ts";
import { currentVote } from "../services/vote-active.ts";
import { onBallotSlugs, type VoteManifest } from "../../shared/vote/manifest.ts";
import { cardInitiative, ipfsUrl } from "../lib/json.ts";
import type { Donation, Pledge, SafeSyncState } from "../db/types.ts";
import type { CardRow } from "../db/initiatives.ts";
import type { CardSummary } from "../db/cards.ts";
import { SAFE_OWNER_COUNT, SAFE_THRESHOLD } from "../config.ts";
import type { CachedBalances, FundingSummary } from "../services/funding.ts";
import { chainStateFresh, tokensUsable } from "../chain/mod.ts";
import { ledgerStatus, refreshLedgers, safeApiPausedUntil } from "../services/ledger.ts";
import { sharedChainState } from "../services/chain-state.ts";
import { boardJobRuns, loadBoardData } from "../services/board-snapshot.ts";
import { createSnapshotCache, type SnapshotCache } from "../lib/snapshot-cache.ts";
import { ballotClosed, DEFAULT_VOTE, type VoteSettings, voteState } from "../../shared/vote.ts";
import { buildBriefs } from "../services/vote-briefs.ts";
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
  /** Where it stands for TheDAO's vote; only while the vote display is on. "closed": past
   * the deadline to qualify and not on the ballot, so Open for funding only. */
  vote?: ReturnType<typeof voteState>["kind"] | "ballot" | "closed";
}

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

/** Board order: admin pins first (1 = top), then total raised, newest on ties. */
export function orderCards<
  T extends {
    initiative: { sortRank: number | null; createdAt: number };
    summary: { total: number };
  },
>(cards: T[]): T[] {
  const key = (c: T) => {
    const rank = c.initiative.sortRank;
    const pinned = rank !== null && rank > 0;
    return [pinned ? 0 : 1, pinned ? rank : 0, -c.summary.total, -c.initiative.createdAt];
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
  known: { balances?: CachedBalances; sync?: SafeSyncState } = {},
): Promise<Card> {
  const sumOf = (status: Pledge["status"]) =>
    s.pledges.filter((p) => p.status === status).reduce((n, p) => n + p.amountUsd, 0);
  const [summary, ledger] = await Promise.all([
    deps.funding.summaryOf(
      r,
      { pledged: sumOf("pledged"), received: sumOf("received"), ledger: s.donatedUsd },
      false,
      known.balances,
    ),
    ledgerStatus(deps, r, safeApiPausedUntil, known.sync),
  ]);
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
    funded: Boolean(r.goalUsd && summary.total >= r.goalUsd),
    donationsEnabled: Boolean(tokensOk && r.safeAddress && r.status === "approved"),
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
  o: { balances?: { soonSecs: number; ttlSecs: number }; ledgersSoon?: number } = {},
) {
  const { db, config } = deps;
  const [initiatives, state] = await Promise.all([
    db.initiatives.cards("approved"),
    sharedChainState(deps, refresh),
  ]);
  const syncs = new Map<string, SafeSyncState>();
  let balances = new Map<string, CachedBalances>();
  if (refresh) {
    // Every due Safe's balances in one batched chain read, alongside the ledgers;
    // the cards are made from what these read and saved.
    [, balances] = await Promise.all([
      refreshLedgers(deps, initiatives, false, { soonSecs: o.ledgersSoon, states: syncs }),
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
  ]);
  const cards = orderCards(
    await Promise.all(
      initiatives.map((x, i) =>
        buildCard(deps, x, summaries[i], tokensOk, pausedUntil, {
          balances: balances.get(x.safeAddress.toLowerCase()),
          sync: syncs.get(x.id),
        })
      ),
    ),
  );
  return {
    refreshDue: !chainStateFresh(state, deps.now()),
    cards,
    sponsors: topSponsors(config, summaries),
    totals: {
      count: cards.length,
      goal: cards.reduce((n, x) => n + x.initiative.goalUsd, 0),
      raised: cards.reduce((n, x) => n + x.summary.total, 0),
      backers: cards.reduce((n, x) => n + x.backers, 0),
      donations: cards.reduce((n, x) => n + x.donations, 0),
    },
    tokensOk,
    chainDetail: state.detail,
  };
}
export type BoardData = Awaited<ReturnType<typeof buildBoardData>>;

/** The board as it is served. `refresh`: from data just refreshed, by this request. */
async function buildBoard(deps: Deps, refresh: boolean) {
  const { config } = deps;
  const [loaded, vote, round] = await Promise.all([
    refresh
      ? buildBoardData(deps, true).then((data) => ({ data, scheduled: false }))
      : loadBoardData(deps, () => buildBoardData(deps, false)),
    voteSettings(deps),
    currentVote(deps).catch(() => undefined),
  ]);
  const { data } = loaded;
  const ballot = onBallotSlugs(round?.manifest);
  // Past the deadline to qualify, only those on the real round's ballot are still in the
  // vote. A round that couldn't be read closes nothing: its ballot is unknown.
  const closed = round?.manifest.kind === "real" && ballotClosed(vote, deps.now());
  const cards = data.cards.map((card): Card => {
    const c = loaded.scheduled ? scheduledCard(card) : card;
    return vote.show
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
    totals: data.totals,
    flags: {
      aiSearch: deps.ai.searchEnabled,
      aiSearchAuto: deps.ai.searchEnabled && config.typesafeEnabled,
      tokensOk: data.tokensOk,
      chainDetail: data.chainDetail,
      uploads: deps.pinata.enabled,
      support: Boolean(config.supportUrl),
      walletConnectProjectId: config.walletConnectProjectId,
      safeThreshold: SAFE_THRESHOLD,
      safeOwnerCount: SAFE_OWNER_COUNT,
      vote,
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
