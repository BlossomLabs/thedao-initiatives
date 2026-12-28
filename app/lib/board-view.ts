/**
 * The board's filters and sorts as pure functions over the cards /api/board
 * returns (already in Recommended order). The URL is the state:
 * ?type=rfp&cat=opsec,defi&status=open&sort=closest&view=cards&q=safe
 * A plain URL is the list, in sections by category.
 */
import type { Card } from "~/lib/api-types";
import { CATEGORIES, categoryOf } from "~/lib/categories";
import { plural } from "~/lib/format";
import { hasRatingAverage, type RatingSummary } from "@shared/ratings";
import { REVIEWER } from "~/lib/reviewer";
import { type Tier, TIERS } from "@shared/vote/ballot";
import { countedTotal, nextMark, reachedMark, takesMoney } from "@shared/raise";

export const TYPES = ["all", "rfp", "grant", "raise"] as const;
export const STATUSES = ["all", "open", "qualified", "ballot", "funded"] as const;
export const SORTS = [
  ["recommended", "Featured"],
  ["closest", "Closest to funded"],
  ["least-left", "Least left to raise"],
  ["newest", "Newest"],
  ["backers", "Most backers"],
  ["goal-asc", "Goal: low to high"],
  ["goal-desc", "Goal: high to low"],
  ["category", "By category"],
  ["rating-avg", "Top rated"],
  ["rating-mine", "My rating"],
] as const;
/** The rating sorts become available once the public ratings have loaded. */
export const RATING_SORTS: readonly BoardSort[] = ["rating-avg", "rating-mine"];
export const VIEWS = ["cards", "list"] as const;
/** Where this device remembers the layout it used last. */
export const LAYOUT_KEY = "thedao:board-layout";

export type BoardType = typeof TYPES[number];
/** How many of each; `raise` only when the board has one, and only then is it offered. */
export type TypeCounts = Record<Exclude<BoardType, "raise">, number> & { raise?: number };
export type BoardStatus = typeof STATUSES[number];
export type BoardSort = typeof SORTS[number][0];
export type BoardViewMode = typeof VIEWS[number];
/** The admin ratings by initiative id (GET /api/admin/ratings). */
export type Ratings = Record<string, RatingSummary>;

export interface BoardView {
  type: BoardType;
  status: BoardStatus;
  cats: string[];
  sort: BoardSort;
  view: BoardViewMode;
  q: string;
  /** Only the initiatives on this browser's watchlist. */
  watchlist: boolean;
}

export const DEFAULT_VIEW: BoardView = {
  type: "all",
  status: "all",
  cats: [],
  sort: "category",
  view: "list",
  q: "",
  watchlist: false,
};

const pick = <T extends string>(v: string | null, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? v as T : fallback;

/** The view a URL asks for; unknown values fall back to the defaults (`defaultSort`:
 * a board with its own default order, as the vote results' Closest to funded). */
export function readView(
  params: URLSearchParams,
  defaultSort: BoardSort = DEFAULT_VIEW.sort,
): BoardView {
  const cats = (params.get("cat") ?? "").split(",").filter((s) => categoryOf(s));
  return {
    type: pick(params.get("type"), TYPES, "all"),
    // "first-goal" is the old name for "qualified": links shared before still work.
    status: pick(
      params.get("status")?.replace(/^first-goal$/, "qualified") ?? null,
      STATUSES,
      "all",
    ),
    cats: [...new Set(cats)],
    sort: pick(params.get("sort"), SORTS.map((s) => s[0]), defaultSort),
    view: pick(params.get("view"), VIEWS, DEFAULT_VIEW.view),
    q: (params.get("q") ?? "").slice(0, 300),
    watchlist: params.get("watchlist") === "1",
  };
}

/** The URL for a view, defaults left out so a plain board is a plain URL. */
export function writeView(
  v: BoardView,
  defaultSort: BoardSort = DEFAULT_VIEW.sort,
): URLSearchParams {
  const p = new URLSearchParams();
  if (v.type !== "all") p.set("type", v.type);
  if (v.cats.length) p.set("cat", v.cats.join(","));
  if (v.status !== "all") p.set("status", v.status);
  if (v.sort !== defaultSort) p.set("sort", v.sort);
  if (v.view !== DEFAULT_VIEW.view) p.set("view", v.view);
  if (v.q.trim()) p.set("q", v.q.trim());
  if (v.watchlist) p.set("watchlist", "1");
  return p;
}

/** Whether any filter narrows the board (sort and view do not). */
export const isFiltered = (v: BoardView) =>
  v.type !== "all" || v.status !== "all" || v.cats.length > 0 || v.q.trim() !== "" ||
  v.watchlist;

const words = (q: string) => q.toLowerCase().split(/\s+/).filter(Boolean);

/** Whether every typed word is in one title: the reader is looking for that initiative,
 * so the words filter and the automatic AI search, which costs a paid call, stays quiet. */
export function titleHit(q: string, titles: readonly string[]): boolean {
  const w = words(q);
  return w.length > 0 && titles.some((t) => {
    const title = t.toLowerCase();
    return w.every((x) => title.includes(x));
  });
}

/** The text the keyword filter searches: title, summary, team, category labels. */
// API initiative objects are immutable: a refreshed row gets a new object. Share
// this index across keyword filtering and facet counts, releasing old rows with GC.
const searchText = new WeakMap<Card["initiative"], string>();
const haystack = (c: Card) => {
  const cached = searchText.get(c.initiative);
  if (cached !== undefined) return cached;
  const text = [
    c.initiative.title,
    c.initiative.summary,
    c.initiative.recipientTeam ?? "",
    ...c.initiative.categories.map((s) => categoryOf(s)?.label ?? ""),
  ].join(" ").toLowerCase();
  searchText.set(c.initiative, text);
  return text;
};

/**
 * How well a title answers the typed words, best first:
 * 0 the title starts with them, 1 the title holds them as typed, 2 every word is in the
 * title, 3 every word is in the card's text, 4 some longer word is in the title, 5 none.
 * 0-3 are the keyword matches; 4-5 only come up while the AI order is on.
 */
export function searchRank(q: string, title: string, text = title.toLowerCase()): number {
  const ws = words(q);
  if (!ws.length) return 0;
  const t = title.toLowerCase();
  const phrase = ws.join(" ");
  if (t.startsWith(phrase)) return 0;
  if (t.includes(phrase)) return 1;
  if (ws.every((w) => t.includes(w))) return 2;
  if (ws.every((w) => t.includes(w) || text.includes(w))) return 3;
  // Short words ("a", "for") would lift almost every title.
  if (ws.some((w) => w.length >= 4 && t.includes(w))) return 4;
  return 5;
}

/** A card's `searchRank`, its text being what the keyword filter searches. */
export const cardSearchRank = (q: string, c: Card) =>
  searchRank(q, c.initiative.title, haystack(c));

/**
 * The list in search order: title matches first (`searchRank`), then by the AI score when
 * there is one; equal ones keep the order they came in. Without words, unchanged.
 */
export function rankBySearch<T>(
  list: T[],
  q: string,
  rank: (x: T) => number,
  score?: (x: T) => number,
): T[] {
  if (!words(q).length && !score) return list;
  return list.map((x, i) => [x, words(q).length ? rank(x) : 0, score?.(x) ?? 0, i] as const)
    .sort((a, b) => a[1] - b[1] || b[2] - a[2] || a[3] - b[3])
    .map(([x]) => x);
}

type Facet = "type" | "status" | "cats" | "q";

/** One card against the view; `skip` leaves one facet out (for that facet's counts).
 * Categories are OR among themselves and AND with everything else. */
export function matches(c: Card, v: BoardView, skip?: Facet, watched?: string[]): boolean {
  if (v.watchlist && watched && !watched.includes(c.initiative.id)) return false;
  if (skip !== "type" && v.type !== "all" && c.initiative.type !== v.type) return false;
  if (skip !== "status" && v.status === "open" && (fundedOrVoted(c) || ended(c))) return false;
  if (skip !== "status" && v.status === "funded" && !fundedOrVoted(c)) return false;
  // Qualified for the vote: past the vote floor (on the ballot counts). The cards carry it
  // only while the display is on. Past the deadline to qualify ("closed") only the ballot is.
  // A raise never carries it: it is in no vote.
  if (
    skip !== "status" && v.status === "qualified" &&
    (c.vote === "below" || c.vote === "closed" || c.initiative.type === "raise")
  ) return false;
  if (skip !== "status" && v.status === "ballot" && c.vote !== "ballot") return false;
  if (
    skip !== "cats" && v.cats.length && !c.initiative.categories.some((s) => v.cats.includes(s))
  ) {
    return false;
  }
  if (skip !== "q" && v.q.trim()) {
    const h = haystack(c);
    if (!words(v.q).every((w) => h.includes(w))) return false;
  }
  return true;
}

/** A raise that takes no more money: full, or past its closing time. */
const ended = (c: Card): boolean => Boolean(c.raise && !takesMoney(c.raise.state));
/** The goal a card names: a raise's is the one it is at, not its maximum. */
const goalOf = (c: Card): number =>
  c.raise ? nextMark(c.raise, c.summary.total).usd : c.initiative.goalUsd;
/** The goal it still has to go to. The same one, but a raise over its minimum before that is
 * confirmed has the next goal above its total, or its maximum. */
const goalAhead = (c: Card): number => {
  const total = c.summary.total;
  const reached = c.raise ? reachedMark(c.raise, total) : 0;
  return c.raise?.marks.find((m, i) => i > reached && m.usd > total)?.usd ?? goalOf(c);
};
/** % raised of that goal. */
const pctRaised = (c: Card): number =>
  c.raise ? Math.min(100, (c.summary.total / goalAhead(c)) * 100) : c.pct;
/** What is left to it. */
const left = (c: Card) => Math.max(0, goalAhead(c) - c.summary.total);
/** A sort key with the raises that take no more money after everything else. */
const endedLast = (key: (c: Card) => number) => (c: Card) =>
  ended(c) ? Number.MAX_SAFE_INTEGER : key(c);
const when = (c: Card) => c.initiative.approvedAt ?? c.initiative.createdAt;
/** The category an initiative is filed under: its first, when the registry knows it. */
const primary = (c: Card): string | null =>
  categoryOf(c.initiative.categories[0] ?? "") ? c.initiative.categories[0] : null;

/** The categories shuffled (Fisher-Yates), untagged always last. */
export function shuffleCategories(random: () => number = Math.random): (string | null)[] {
  const slugs = CATEGORIES.map((c) => c.slug as string);
  for (let i = slugs.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [slugs[i], slugs[j]] = [slugs[j], slugs[i]];
  }
  return [...slugs, null];
}

let order: (string | null)[] | null = null;

/**
 * "By category" order: random, so no category always leads the board. Drawn
 * once per page load, so the sections do not move around as filters narrow
 * the board or its data refreshes.
 */
export const categoryOrder = (): (string | null)[] => order ??= shuffleCategories();

/** Draw the order again (tests: with their own `random`). */
export function redrawCategoryOrder(random?: () => number) {
  order = shuffleCategories(random);
}

type SortKey = (c: Card, ratings: Ratings) => number;

const KEYS: Record<Exclude<BoardSort, "category">, SortKey | null> = {
  recommended: null,
  closest: endedLast((c) => -pctRaised(c)),
  "least-left": endedLast(left),
  newest: (c) => -when(c),
  backers: (c) => -c.backers,
  "goal-asc": goalOf,
  "goal-desc": (c) => -goalOf(c),
  // Unrated last (1, after every -stars).
  "rating-avg": (c, r) => hasRatingAverage(r[c.initiative.id]) ? -r[c.initiative.id].avg : 1,
  "rating-mine": (c, r) => -(r[c.initiative.id]?.mine ?? -1),
};

/** What TheDAO pays it after the closed vote, in dollars (0 when it wasn't chosen). */
export const awardUsd = (c: Card): number =>
  c.voteAward ? Number(BigInt(c.voteAward.micro) / 10_000n) / 100 : 0;

/** How funded it is, for the order within a category (lower first, under 1e5): fully
 * funded first (those the vote awarded by tier, S-Tier first), then those on the ballot
 * while the vote runs, then the rest, most funded first (the vote's share counted). A raise
 * is always in the rest, by the goal it is at, and after it once it takes no more money. */
export function fundedRank(c: Card): number {
  const goal = c.initiative.goalUsd;
  const award = awardUsd(c);
  if (c.raise) return ended(c) ? 6 * 10_000 : 5 * 10_000 + 1000 - Math.round(pctRaised(c) * 10);
  const pct = goal > 0 ? Math.min(100, ((c.summary.total + award) / goal) * 100) : 0;
  const rest = 1000 - Math.round(pct * 10); // 0 (all of it) … 1000 (nothing yet)
  if (c.voteAward && !c.voteAward.missing) return TIERS.indexOf(c.voteAward.tier) * 1000;
  if (c.funded || pct >= 100) return 3 * 1000;
  return (c.vote === "ballot" ? 4 : 5) * 10_000 + rest;
}

/** Sorted copy; ties keep the Recommended order the cards arrived in. */
export function sortCards(cards: Card[], sort: BoardSort, ratings: Ratings = {}): Card[] {
  let key: SortKey | null;
  if (sort === "category") {
    const order = categoryOrder();
    key = (c) => order.indexOf(primary(c)) * 1e5 + fundedRank(c);
  } else key = KEYS[sort];
  if (!key) return [...cards];
  return cards.map((c, i) => [c, key(c, ratings), i] as const)
    .sort((a, b) => a[1] - b[1] || a[2] - b[2])
    .map(([c]) => c);
}

/** The cards the view shows, in its order. */
export const applyView = (
  cards: Card[],
  v: BoardView,
  watched?: string[],
  ratings?: Ratings,
): Card[] => sortCards(cards.filter((c) => matches(c, v, undefined, watched)), v.sort, ratings);

/** Live counts for the controls: each facet counted with the other filters applied. */
export function facetCounts(cards: Card[], v: BoardView, watched?: string[]) {
  const type: TypeCounts = { all: 0, rfp: 0, grant: 0 };
  if (cards.some((c) => c.initiative.type === "raise")) type.raise = 0;
  for (const c of cards) {
    if (!matches(c, v, "type", watched)) continue;
    type.all++;
    type[c.initiative.type] = (type[c.initiative.type] ?? 0) + 1;
  }
  const cats: Record<string, number> = Object.fromEntries(CATEGORIES.map((c) => [c.slug, 0]));
  for (const c of cards) {
    if (!matches(c, v, "cats", watched)) continue;
    for (const s of c.initiative.categories) if (s in cats) cats[s]++;
  }
  return { type, cats };
}

/** The types the filter offers: a raise only when the board has one, or the view asks for it. */
export const offeredTypes = (counts: TypeCounts, picked: BoardType): BoardType[] =>
  TYPES.filter((t) => t !== "raise" || picked === t || counts.raise !== undefined);

/** "By category": sections by primary category in categoryOrder, untagged last, the cards
 * of each in the order they came (sortCards: by how funded, fundedRank),
 * each with what its cards raised in total and what the closed vote gave them. */
export function groupByPrimary(
  cards: Card[],
): { slug: string | null; cards: Card[]; raised: number; fromVote: number }[] {
  const groups = new Map<string | null, Card[]>();
  for (const c of cards) groups.set(primary(c), [...(groups.get(primary(c)) ?? []), c]);
  return categoryOrder()
    .filter((s) => groups.has(s))
    .map((slug) => ({
      slug,
      cards: groups.get(slug)!,
      raised: groups.get(slug)!.reduce((sum, c) => sum + countedTotal(c), 0),
      fromVote: groups.get(slug)!.reduce((sum, c) => sum + awardUsd(c), 0),
    }));
}

/** "Top rated": the bands the admin average falls in, best first (the
 * average is rounded to one decimal, so 4.45 is already 4.5). */
export const AVG_BANDS = [
  { key: "loved", label: "Loved", min: 4.5, hint: "Average 4.5★ and up" },
  { key: "liked", label: "Liked", min: 4, hint: "Average 4.0 to 4.4★" },
  { key: "okay", label: "Okay", min: 3, hint: "Average 3.0 to 3.9★" },
  { key: "disliked", label: "Disliked", min: 2, hint: "Average 2.0 to 2.9★" },
  { key: "strongly-disliked", label: "Strongly disliked", min: 0, hint: "Average under 2.0★" },
] as const;

export interface RatingGroup {
  key: string;
  label: string;
  /** What the section covers, after its label ("" for none). */
  hint: string;
  /** "My rating": the stars every card in it got; null otherwise. */
  stars: number | null;
  cards: Card[];
}

/** Fully funded (a raise never is): by what it raised, or (vote results) with its vote share, % of its
 * goal. From the raised amount itself: `pct` comes rounded to a tenth, and 54.1% plus
 * the 45.875% the vote gives (the exact rest) would fall short of 100. */
export const fullyFunded = (c: Card, votePct = 0): boolean => {
  if (c.initiative.type === "raise") return false;
  if (c.funded) return true;
  const goal = c.initiative.goalUsd;
  return goal > 0 && (c.summary.total / goal) * 100 + votePct >= 100 - 1e-6;
};

/** Fully funded, or funded by the vote: a saved award or a result tier with a positive
 * vote share, even if what was raised has since dipped under the goal (a price move).
 * Never one a cancelled pledge left short. */
export const fundedOrVoted = (c: Card, votePct = 0, tier?: Tier): boolean =>
  !c.voteAward?.missing &&
  (fullyFunded(c, votePct) || Boolean(c.voteAward && BigInt(c.voteAward.micro) > 0n) ||
    (Boolean(tier) && votePct > 0));

export type FundingSection = "funded" | "ballot" | "qualified" | "open" | "closed";

/** "Closest to funded" in sections, as the Funding filter names them: Fully funded,
 * On the ballot, Qualified for the vote (only while the cards carry the vote state), Open for
 * funding, then the raises that take no more money (no filter names those). On the vote results `votePct` (each one's vote share, % of its goal,
 * by id) counts toward fully funded. Funded results with `voteTiers` are ordered
 * S-Tier, A-Tier, B-Tier, then untiered; the existing order is preserved within each tier and other group. */
export function groupByFunding(
  cards: Card[],
  votePct: ReadonlyMap<string, number> = new Map(),
  voteTiers?: ReadonlyMap<string, Tier>,
): { key: FundingSection; cards: Card[] }[] {
  const sectionOf = (c: Card): FundingSection =>
    fundedOrVoted(c, votePct.get(c.initiative.id), voteTiers?.get(c.initiative.id))
      ? "funded"
      : c.vote === "ballot"
      ? "ballot"
      : c.vote === "eligible"
      ? "qualified"
      : ended(c)
      ? "closed"
      : "open";
  const order: FundingSection[] = ["funded", "ballot", "qualified", "open", "closed"];
  const tierOrder = (c: Card) => {
    const tier = voteTiers?.get(c.initiative.id);
    return tier ? TIERS.indexOf(tier) : TIERS.length;
  };
  return order
    .map((key) => {
      const group = cards.filter((c) => sectionOf(c) === key);
      if (key === "funded" && voteTiers) group.sort((a, b) => tierOrder(a) - tierOrder(b));
      return { key, cards: group };
    })
    .filter((g) => g.cards.length > 0);
}

/** "Top rated" and "My rating": sections by the stars, best first, the
 * unrated last. The cards keep their order within each. */
export function groupByRating(
  cards: Card[],
  sort: "rating-avg" | "rating-mine",
  ratings: Ratings,
): RatingGroup[] {
  const sections: Omit<RatingGroup, "cards">[] = sort === "rating-avg"
    ? [
      ...AVG_BANDS.map(({ key, label, hint }) => ({ key, label, hint, stars: null })),
      {
        key: "pending",
        label: "Awaiting reviews",
        hint: "Average shown after 3 reviewers",
        stars: null,
      },
      { key: "none", label: "Not rated yet", hint: `No ${REVIEWER} rated these`, stars: null },
    ]
    : [
      // 4.5: only if BALLOT_STARS gives a tier half stars (empty sections are not shown).
      ...[5, 4.5, 4, 3, 2, 1].map((n) => ({
        key: String(n),
        label: plural(n, "star"),
        hint: "",
        stars: n,
      })),
      { key: "none", label: "Not rated by me", hint: "", stars: null },
    ];
  const sectionOf = (c: Card): string => {
    const r = ratings[c.initiative.id];
    if (sort === "rating-mine") return r?.mine ? String(r.mine) : "none";
    if (!r?.count) return "none";
    if (!hasRatingAverage(r)) return "pending";
    return AVG_BANDS.find((b) => r.avg >= b.min)!.key;
  };
  const by = new Map<string, Card[]>();
  for (const c of cards) {
    const k = sectionOf(c);
    by.set(k, [...(by.get(k) ?? []), c]);
  }
  return sections.filter((s) => by.has(s.key)).map((s) => ({ ...s, cards: by.get(s.key)! }));
}

export const STATUS_LABELS = {
  open: "Open for funding",
  funded: "Fully funded",
  qualified: "Qualified for the vote",
  ballot: "On the ballot",
  closed: "Closed to new funding",
} as const;

/** What Clear filters resets: every applied filter (type, categories, funding
 * status, keyword, watchlist). Sort, view and the AI order stay as they are. */
export const CLEARED: Pick<BoardView, "type" | "cats" | "status" | "q" | "watchlist"> = {
  type: "all",
  cats: [],
  status: "all",
  q: "",
  watchlist: false,
};

/** The number the Filters (N) button shows: a type, the categories and a funding restriction. */
export const activeFilterCount = (v: BoardView): number =>
  (v.type !== "all" ? 1 : 0) + v.cats.length + (v.status !== "all" ? 1 : 0);

/** "12 initiatives", or "3 of 12 initiatives" while filters narrow the board. */
export const resultLabel = (shown: number, total: number, filtered: boolean): string =>
  filtered ? `${shown} of ${plural(total, "initiative")}` : plural(total, "initiative");

/** The featured initiatives: those the team pinned (an admin sort rank, 1 = top). */
export const featuredIds = (cards: Card[]): Set<string> =>
  new Set(cards.filter((c) => (c.initiative.sortRank ?? 0) > 0).map((c) => c.initiative.id));

/** Whether anything is featured (see featuredIds). */
export const hasFeatured = (cards: Card[]): boolean => featuredIds(cards).size > 0;

/** The sort the board uses: Featured (the server's order, pins first) only
 * while something is featured; a URL that still asks for it otherwise gets
 * closest to funded. The rating sorts need the ratings (`rated`), and My
 * rating a viewer who can rate (`canRate`). */
export const sortFor = (
  sort: BoardSort,
  featured: boolean,
  rated = false,
  canRate = false,
): BoardSort =>
  sort === "recommended" && !featured
    ? "closest"
    : (RATING_SORTS.includes(sort) && !rated) || (sort === "rating-mine" && !canRate)
    ? DEFAULT_VIEW.sort
    : sort;

export const AI_PICKS_MIN = 3;
export const AI_PICKS_MAX = 10;

/** The "AI pick" initiatives: every scored card above the threshold, at least
 * AI_PICKS_MIN (the top ones, whatever they scored) and at most AI_PICKS_MAX.
 * `cards` come in AI order, highest score first. */
export function aiPicks(cards: Card[], scores: Map<string, number>, threshold: number): string[] {
  const scored = cards.filter((c) => scores.has(c.initiative.id));
  const above = scored.filter((c) => scores.get(c.initiative.id)! > threshold).length;
  const n = Math.min(AI_PICKS_MAX, Math.max(AI_PICKS_MIN, above));
  return scored.slice(0, n).map((c) => c.initiative.id);
}
