import { beforeEach, describe, expect, it } from "vitest";
import type { Card, InitiativeType } from "./api-types";
import { CATEGORIES } from "./categories";
import { boardRaise, confirmed, raiseCard } from "~/components/raise/fixtures";
import {
  activeFilterCount,
  aiPicks,
  applyView,
  type BoardView,
  categoryOrder,
  CLEARED,
  DEFAULT_VIEW,
  facetCounts,
  featuredIds,
  fullyFunded,
  groupByFunding,
  groupByPrimary,
  groupByRating,
  hasFeatured,
  isFiltered,
  offeredTypes,
  rankBySearch,
  readView,
  redrawCategoryOrder,
  resultLabel,
  searchRank,
  shuffleCategories,
  sortCards,
  sortFor,
  SORTS,
  titleHit,
  writeView,
} from "./board-view";

let n = 0;
const card = (
  title: string,
  o: {
    type?: InitiativeType;
    cats?: string[];
    goal?: number;
    raised?: number;
    backers?: number;
    at?: number;
    team?: string;
  } = {},
): Card => {
  const goal = o.goal ?? 100_000;
  const raised = o.raised ?? 0;
  n++;
  return {
    initiative: {
      id: String(n),
      slug: title.toLowerCase().replace(/\s+/g, "-"),
      title,
      summary: `Summary of ${title}`,
      goalUsd: goal,
      status: "approved",
      type: o.type ?? "grant",
      sortRank: null,
      safeAddress: "",
      categories: o.cats ?? [],
      recipientTeam: o.team ?? "",
      createdAt: o.at ?? n,
      approvedAt: o.at ?? n,
    },
    summary: {
      pledged: 0,
      received: 0,
      donated: raised,
      total: raised,
      live: true,
      ledger: 0,
      paidOut: 0,
    },
    pct: Math.min(100, Math.round((1000 * raised) / goal) / 10),
    backers: o.backers ?? 0,
    donations: 0,
    logos: [],
    funded: raised >= goal,
    donationsEnabled: true,
  };
};

// Recommended order, as the API sends it.
const board = [
  card("Vyper compiler", {
    cats: ["formal-verification", "compilers"],
    goal: 600_000,
    raised: 100_000,
    backers: 3,
    at: 10,
  }),
  card("Safe lockdown", {
    cats: ["opsec", "wallets-signing"],
    goal: 14_000,
    raised: 14_000,
    backers: 1,
    at: 30,
  }),
  card("Directory of value", {
    type: "rfp",
    cats: ["audits-analysis", "defi"],
    goal: 50_000,
    raised: 5_000,
    at: 20,
  }),
  card("Echidna", { cats: ["fuzzing-testing"], goal: 48_000, raised: 40_000, backers: 5, at: 5 }),
  card("Untagged legacy", { type: "rfp", goal: 10_000, at: 1 }),
];
const titles = (cs: Card[]) => cs.map((c) => c.initiative.title);

describe("board view", () => {
  // By category is random per page load; here every swap is with itself: the registry order.
  beforeEach(() => redrawCategoryOrder(() => 0.999));

  it("featured are all the initiatives the team pinned, whatever their rank", () => {
    const at = (title: string, sortRank: number | null) => {
      const c = card(title);
      return { ...c, initiative: { ...c.initiative, sortRank } };
    };
    const one = at("One", 1), four = at("Four", 4), last = at("Last", 999), none = at("None", null);
    expect([...featuredIds([one, four, last, none])].sort()).toEqual(
      [one.initiative.id, four.initiative.id, last.initiative.id].sort(),
    );
    expect(hasFeatured([four, none])).toBe(true);
    expect(hasFeatured([none])).toBe(false);
  });

  it("without featured initiatives, the default order is closest to funded", () => {
    expect(sortFor("recommended", false)).toBe("closest");
    expect(sortFor("recommended", true)).toBe("recommended");
    expect(sortFor("newest", false)).toBe("newest");
  });

  it("My rating needs a viewer who can rate; Top rated only the ratings", () => {
    expect(sortFor("rating-mine", true, true, true)).toBe("rating-mine");
    expect(sortFor("rating-mine", true, true, false)).toBe(DEFAULT_VIEW.sort);
    expect(sortFor("rating-avg", true, true, false)).toBe("rating-avg");
    expect(sortFor("rating-avg", true, false, true)).toBe(DEFAULT_VIEW.sort);
  });

  it("the default sort is labelled Featured", () => {
    expect(SORTS.find(([v]) => v === "recommended")?.[1]).toBe("Featured");
  });

  it("Clear filters empties type, categories, funding status and the keyword, keeping sort and view", () => {
    const v: BoardView = {
      ...DEFAULT_VIEW,
      type: "rfp",
      cats: ["opsec"],
      status: "open",
      sort: "newest",
      view: "list",
      q: "x",
    };
    expect({ ...v, ...CLEARED }).toEqual({ ...v, type: "all", cats: [], status: "all", q: "" });
  });

  it("counts the active filters the Filters button shows", () => {
    expect(activeFilterCount(DEFAULT_VIEW)).toBe(0);
    expect(activeFilterCount({ ...DEFAULT_VIEW, cats: ["a", "b"], status: "funded" })).toBe(3);
    expect(activeFilterCount({ ...DEFAULT_VIEW, type: "rfp", sort: "newest" })).toBe(1);
  });

  it("labels the results", () => {
    expect(resultLabel(12, 12, false)).toBe("12 initiatives");
    expect(resultLabel(1, 1, false)).toBe("1 initiative");
    expect(resultLabel(3, 12, true)).toBe("3 of 12 initiatives");
    expect(resultLabel(1, 1, true)).toBe("1 of 1 initiative");
  });

  it("URL round trip, defaults omitted, junk ignored", () => {
    const v = readView(
      new URLSearchParams(
        "type=rfp&cat=opsec,defi,nope,opsec&sort=closest&view=list&q=safe&status=bogus",
      ),
    );
    expect(v).toEqual({
      type: "rfp",
      status: "all",
      cats: ["opsec", "defi"],
      sort: "closest",
      view: "list",
      q: "safe",
      watchlist: false,
    });
    expect(writeView(v).toString()).toBe("type=rfp&cat=opsec%2Cdefi&sort=closest&q=safe");
    // The plain board is the list by category; the other layout and sorts are spelled out.
    expect(DEFAULT_VIEW).toMatchObject({ view: "list", sort: "category" });
    expect(writeView({ ...DEFAULT_VIEW, view: "cards", sort: "recommended" }).toString()).toBe(
      "sort=recommended&view=cards",
    );
    expect(readView(new URLSearchParams("view=cards&sort=bogus"))).toMatchObject({
      view: "cards",
      sort: "category",
    });
    expect(writeView(DEFAULT_VIEW).toString()).toBe("");
    expect(readView(new URLSearchParams(""))).toEqual(DEFAULT_VIEW);
  });

  it("preserves a full search-box query through the URL, capped at 300 characters", () => {
    const q = "wallet security ".repeat(20).slice(0, 299);
    expect(readView(writeView({ ...DEFAULT_VIEW, q })).q).toBe(q.trim());
    expect(readView(new URLSearchParams({ q: "x".repeat(301) })).q).toHaveLength(300);
  });

  it("filters: categories OR, AND with type, status and keywords", () => {
    const v = { ...DEFAULT_VIEW, cats: ["opsec", "defi"] };
    expect(titles(applyView(board, v))).toEqual(["Directory of value", "Safe lockdown"]);
    expect(titles(applyView(board, { ...v, type: "rfp" }))).toEqual(["Directory of value"]);
    expect(titles(applyView(board, { ...v, status: "funded" }))).toEqual(["Safe lockdown"]);
    expect(titles(applyView(board, { ...v, status: "open" }))).toEqual(["Directory of value"]);
    // keywords: every word, any of title, summary or category label
    expect(titles(applyView(board, { ...DEFAULT_VIEW, q: "FUZZING echidna" }))).toEqual([
      "Echidna",
    ]);
    expect(titles(applyView(board, { ...DEFAULT_VIEW, q: "defi safety" }))).toEqual([
      "Directory of value",
    ]);
    expect(applyView(board, { ...DEFAULT_VIEW, q: "nothing matches this" })).toEqual([]);
  });

  it("every sort, ties falling back to Recommended", () => {
    expect(titles(sortCards(board, "recommended"))).toEqual(titles(board));
    expect(titles(sortCards(board, "closest"))).toEqual([
      "Safe lockdown",
      "Echidna",
      "Vyper compiler",
      "Directory of value",
      "Untagged legacy",
    ]);
    expect(titles(sortCards(board, "least-left"))).toEqual([
      "Safe lockdown",
      "Echidna",
      "Untagged legacy",
      "Directory of value",
      "Vyper compiler",
    ]);
    expect(titles(sortCards(board, "newest"))).toEqual([
      "Safe lockdown",
      "Directory of value",
      "Vyper compiler",
      "Echidna",
      "Untagged legacy",
    ]);
    expect(titles(sortCards(board, "backers"))).toEqual([
      "Echidna",
      "Vyper compiler",
      "Safe lockdown",
      "Directory of value",
      "Untagged legacy",
    ]);
    expect(titles(sortCards(board, "goal-asc"))).toEqual([
      "Untagged legacy",
      "Safe lockdown",
      "Echidna",
      "Directory of value",
      "Vyper compiler",
    ]);
    expect(titles(sortCards(board, "goal-desc"))).toEqual([
      "Vyper compiler",
      "Directory of value",
      "Echidna",
      "Safe lockdown",
      "Untagged legacy",
    ]);
    // the sections' order: here the registry's, untagged last
    const slugs: (string | null)[] = sortCards(board, "category").map((c) =>
      c.initiative.categories[0] ?? null
    );
    expect(slugs).toEqual(categoryOrder().filter((s) => slugs.includes(s)));
    expect(slugs.at(-1)).toBeNull();
  });

  it("by category, those on the ballot come first in each, the rest as they came", () => {
    const at = (title: string, vote: Card["vote"], cats = ["opsec"]) => ({
      ...card(title, { cats }),
      vote,
    });
    const sorted = sortCards([
      at("a", "eligible"),
      at("b", "ballot"),
      at("other", "closed", ["defi"]),
      at("c", "below"),
      at("d", "ballot"),
    ], "category");
    const opsec = groupByPrimary(sorted).find((g) => g.slug === "opsec")!;
    expect(titles(opsec.cards)).toEqual(["b", "d", "a", "c"]);
    // The categories keep their own order, whoever is on the ballot.
    expect(groupByPrimary(sorted).map((g) => g.slug)).toEqual(
      categoryOrder().filter((s) => s === "opsec" || s === "defi"),
    );
  });

  it("by category, each orders by how funded: awarded by tier, funded, then the most raised", () => {
    const at = (title: string, raised: number, extra: Partial<Card> = {}) => ({
      ...card(title, { cats: ["opsec"], raised, goal: 100_000 }),
      ...extra,
    });
    const award = (tier: "S" | "A" | "B", usd: number) => ({
      voteAward: { tier, micro: String(usd * 1_000_000) },
    });
    const sorted = sortCards([
      at("ten", 10_000),
      at("a-tier", 40_000, award("A", 60_000)),
      at("sixty", 60_000),
      at("full", 100_000, { funded: true }),
      at("s-tier", 20_000, award("S", 80_000)),
      at("none", 0),
      at("ninety", 90_000),
    ], "category");
    expect(titles(sorted)).toEqual(["s-tier", "a-tier", "full", "ninety", "sixty", "ten", "none"]);
  });

  it("facet counts apply the other filters", () => {
    const f = facetCounts(board, { ...DEFAULT_VIEW, type: "rfp", cats: ["opsec"] });
    expect(f.type).toEqual({ all: 1, rfp: 0, grant: 1 });
    expect(f.cats.defi).toBe(1);
    expect(f.cats.opsec).toBe(0);
    expect(f.cats["audits-analysis"]).toBe(1);
  });

  it("groups by primary category with what each raised, untagged last", () => {
    const groups = groupByPrimary([
      ...board,
      card("Second audit", { cats: ["audits-analysis"], raised: 30_000 }),
      card("Third audit", { cats: ["audits-analysis", "opsec"], raised: 80_000 }),
    ]);
    expect(groups.map((g) => g.slug)).toEqual(
      categoryOrder().filter((s) => groups.some((g) => g.slug === s)),
    );
    expect(groups.at(-1)!.slug).toBeNull();
    // audits-analysis 5k + 30k + 80k; a second category does not count
    const of = (slug: string) => groups.find((g) => g.slug === slug)!;
    expect([of("audits-analysis").cards.length, of("audits-analysis").raised]).toEqual([
      3,
      115_000,
    ]);
    expect(of("opsec").raised).toBe(14_000);
  });

  it("the category order is random, drawn once per page load, untagged last", () => {
    const registry = [...CATEGORIES.map((c) => c.slug), null];
    expect(shuffleCategories(() => 0.999)).toEqual(registry);
    const other = shuffleCategories(() => 0);
    expect(other).not.toEqual(registry);
    expect([...other].sort()).toEqual([...registry].sort());
    expect(other.at(-1)).toBeNull();
    // the same order every time it is asked for, until it is drawn again
    redrawCategoryOrder(() => 0);
    expect(categoryOrder()).toEqual(other);
    expect(categoryOrder()).toBe(categoryOrder());
  });
});

describe("watchlist", () => {
  it("keeps only watchlisted initiatives and round-trips in the URL", () => {
    const v = { ...DEFAULT_VIEW, watchlist: true };
    expect(
      titles(applyView(board, v, [
        board.find((c) => c.initiative.title === "Echidna")!.initiative.id,
      ])),
    ).toEqual(["Echidna"]);
    expect(writeView(v).toString()).toBe("watchlist=1");
    expect(readView(new URLSearchParams("watchlist=1")).watchlist).toBe(true);
    expect(isFiltered(v)).toBe(true);
  });
});

describe("keyword filter", () => {
  it("matches a grant's recipient team too", () => {
    const cards = [card("Fuzzing grant", { team: "Trail of Bits" }), card("Other grant")];
    const v = { ...DEFAULT_VIEW, q: "trail bits" };
    expect(applyView(cards, v).map((c) => c.initiative.title)).toEqual(["Fuzzing grant"]);
  });
});

describe("titleHit", () => {
  const titles = ["Solidity Compiler Fuzzing", "Wallet drainers"];
  it("is true when every word is in one title, in any case and order", () => {
    expect(titleHit("fuzzing SOLIDITY", titles)).toBe(true);
    expect(titleHit("drain", titles)).toBe(true);
  });
  it("is false for words spread over titles, missing words, or none", () => {
    expect(titleHit("solidity wallet", titles)).toBe(false);
    expect(titleHit("formal verification", titles)).toBe(false);
    expect(titleHit("  ", titles)).toBe(false);
  });
});

describe("Qualified for the vote filter", () => {
  it("keeps the cards past the vote floor; without the display on it narrows nothing", () => {
    const below = { ...card("Below"), vote: "below" as const };
    const past = { ...card("Past"), vote: "eligible" as const };
    const v = { ...DEFAULT_VIEW, status: "qualified" as const };
    expect(applyView([below, past], v).map((c) => c.initiative.title)).toEqual(["Past"]);
    expect(applyView([card("Off")], v)).toHaveLength(1);
  });
  it("never keeps a raise, from a link either: it is in no vote", () => {
    const raise = card("Raise", { type: "raise", raised: 90_000 });
    const past = { ...card("Past"), vote: "eligible" as const };
    for (const status of ["qualified", "first-goal"]) {
      const v = readView(new URLSearchParams({ status }));
      expect(applyView([raise, past], v).map((c) => c.initiative.title)).toEqual(["Past"]);
      expect(facetCounts([raise, past], v).type).toMatchObject({ all: 1, raise: 0 });
    }
  });
});

describe("funding filters after the vote", () => {
  it("counts awards in every tier as funded, even when current support has dipped below the goal", () => {
    const awarded = (["S", "A", "B"] as const).map((tier) => ({
      ...card(`${tier}-Tier recipient`, { cats: ["opsec"], raised: 20_000 }),
      vote: "closed" as const,
      voteAward: { tier, micro: "70000000000" },
    }));
    const funded = card("Community funded", { cats: ["opsec"], raised: 100_000 });
    const open = card("Still raising", { type: "rfp", cats: ["defi"], raised: 20_000 });
    const zeroAward: Card = {
      ...card("No award", { type: "rfp", cats: ["defi"] }),
      voteAward: { tier: "B", micro: "0" },
    };
    const cards = [...awarded, funded, open, zeroAward];
    const view = { ...DEFAULT_VIEW, sort: "recommended" as const, status: "funded" as const };

    expect(applyView(cards, view)).toEqual([...awarded, funded]);
    expect(applyView(cards, { ...view, status: "open" })).toEqual([open, zeroAward]);
    expect(facetCounts(cards, view)).toMatchObject({
      type: { all: 4, grant: 4, rfp: 0 },
      cats: { opsec: 4, defi: 0 },
    });
    expect(groupByFunding(cards)).toEqual([
      { key: "funded", cards: [...awarded, funded] },
      { key: "open", cards: [open, zeroAward] },
    ]);
  });
});

describe("On the ballot filter", () => {
  const below = { ...card("Below"), vote: "below" as const };
  const past = { ...card("Past"), vote: "eligible" as const };
  const ballot = { ...card("Ballot"), vote: "ballot" as const };
  it("ballot keeps only those on the ballot; qualified keeps them too", () => {
    const only = { ...DEFAULT_VIEW, status: "ballot" as const };
    expect(applyView([below, past, ballot], only).map((c) => c.initiative.title)).toEqual([
      "Ballot",
    ]);
    const q = { ...DEFAULT_VIEW, status: "qualified" as const };
    expect(applyView([below, past, ballot], q).map((c) => c.initiative.title)).toEqual([
      "Ballot",
      "Past",
    ]);
  });
  it("?status=ballot is read and written", () => {
    expect(readView(new URLSearchParams("status=ballot")).status).toBe("ballot");
    expect(writeView({ ...DEFAULT_VIEW, status: "ballot" }).get("status")).toBe("ballot");
  });
  it("is a funding section between Fully funded and Qualified for the vote", () => {
    const funded = { ...card("Funded", { raised: 100_000 }), vote: "ballot" as const };
    const groups = groupByFunding([below, past, ballot, funded]);
    expect(groups.map((g) => g.key)).toEqual(["funded", "ballot", "qualified", "open"]);
    expect(groups[0].cards).toEqual([funded]);
    expect(groups[1].cards).toEqual([ballot]);
  });
});

describe("after the deadline to qualify", () => {
  const closed = { ...card("Closed"), vote: "closed" as const };
  const ballot = { ...card("Ballot"), vote: "ballot" as const };
  it("one not on the ballot is Open for funding: neither Qualified nor On the ballot", () => {
    const q = { ...DEFAULT_VIEW, status: "qualified" as const };
    expect(applyView([closed, ballot], q).map((c) => c.initiative.title)).toEqual(["Ballot"]);
    const b = { ...DEFAULT_VIEW, status: "ballot" as const };
    expect(applyView([closed, ballot], b).map((c) => c.initiative.title)).toEqual(["Ballot"]);
    const open = { ...DEFAULT_VIEW, status: "open" as const };
    expect(applyView([closed], open)).toHaveLength(1);
    expect(groupByFunding([closed, ballot]).map((g) => [g.key, g.cards])).toEqual([
      ["ballot", [ballot]],
      ["open", [closed]],
    ]);
  });
});

describe("admin ratings", () => {
  const [a, b, c] = [card("Alpha"), card("Bravo"), card("Charlie")];
  const cards = [a, b, c];
  const summary = (avg: number, count: number, mine: 1 | 2 | 3 | 4 | 5 | null) => ({
    avg,
    count,
    dist: [0, 0, 0, 0, 0] as [number, number, number, number, number],
    mine,
  });
  // Alpha: 3.5 from 3, mine 5. Bravo: 4.8 from 3, not mine. Charlie: nobody.
  const ratings = {
    [a.initiative.id]: summary(3.5, 3, 5),
    [b.initiative.id]: summary(4.8, 3, null),
  };
  const titles = (l: Card[]) => l.map((x) => x.initiative.title);

  it("groups the rating sorts into sections, best first, the unrated last", () => {
    const sections = (sort: "rating-avg" | "rating-mine") =>
      groupByRating(sortCards(cards, sort, ratings), sort, ratings).map((
        g,
      ) => [g.label, titles(g.cards)]);
    expect(sections("rating-avg")).toEqual([
      ["Loved", ["Bravo"]],
      ["Okay", ["Alpha"]],
      ["Not rated yet", ["Charlie"]],
    ]);
    expect(sections("rating-mine")).toEqual([
      ["5 stars", ["Alpha"]],
      ["Not rated by me", ["Bravo", "Charlie"]],
    ]);
    // The bands' edges: 4.5 is Loved, 1.4 is Strongly disliked.
    const edge = {
      [a.initiative.id]: summary(4.5, 3, null),
      [b.initiative.id]: summary(1.4, 3, null),
    };
    expect(groupByRating([a, b], "rating-avg", edge).map((g) => g.key)).toEqual([
      "loved",
      "strongly-disliked",
    ]);
  });

  it.each([
    [5, "loved"],
    [4.5, "loved"],
    [4.4, "liked"],
    [4, "liked"],
    [3.9, "okay"],
    [3, "okay"],
    [2.9, "disliked"],
    [2, "disliked"],
    [1.9, "strongly-disliked"],
    [1, "strongly-disliked"],
  ])("groups an average of %s as %s", (avg, key) => {
    const ratings = { [a.initiative.id]: summary(avg, 3, null) };
    expect(groupByRating([a], "rating-avg", ratings)[0].key).toBe(key);
  });

  it("keeps one or two reviewers out of average bands and sorting, but preserves My rating", () => {
    const ratings = {
      [a.initiative.id]: summary(1, 1, 1),
      [b.initiative.id]: summary(5, 2, 5),
      [c.initiative.id]: summary(3, 3, null),
    };
    expect(titles(sortCards(cards, "rating-avg", ratings))).toEqual(["Charlie", "Alpha", "Bravo"]);
    expect(groupByRating(cards, "rating-avg", ratings).map((g) => [g.key, titles(g.cards)]))
      .toEqual([["okay", ["Charlie"]], ["pending", ["Alpha", "Bravo"]]]);
    expect(groupByRating([b], "rating-mine", ratings)[0].key).toBe("5");
  });

  it("sorts by the average or mine, unrated last", () => {
    expect(titles(sortCards(cards, "rating-avg", ratings))).toEqual(["Bravo", "Alpha", "Charlie"]);
    expect(titles(sortCards(cards, "rating-mine", ratings))).toEqual([
      "Alpha",
      "Bravo",
      "Charlie",
    ]);
  });

  it("without the ratings (not an admin) the rating sorts fall back", () => {
    expect(sortFor("rating-avg", true)).toBe(DEFAULT_VIEW.sort);
    expect(sortFor("rating-avg", true, true)).toBe("rating-avg");
  });
});

describe("aiPicks", () => {
  // `count` cards in AI order, the first `above` scoring over 50%.
  const ranked = (count: number, above: number) => {
    const cards = Array.from({ length: count }, (_, i) => card(`Pick ${i}`));
    const scores = new Map(cards.map((c, i) => [c.initiative.id, i < above ? 0.9 - i / 100 : 0.4]));
    return { cards, scores, ids: cards.map((c) => c.initiative.id) };
  };

  it("keeps the top 3 when none clear the threshold", () => {
    const { cards, scores, ids } = ranked(12, 0);
    expect(aiPicks(cards, scores, 0.5)).toEqual(ids.slice(0, 3));
  });

  it("marks every card above the threshold", () => {
    const { cards, scores, ids } = ranked(12, 6);
    expect(aiPicks(cards, scores, 0.5)).toEqual(ids.slice(0, 6));
  });

  it("stops at 10", () => {
    const { cards, scores, ids } = ranked(20, 14);
    expect(aiPicks(cards, scores, 0.5)).toEqual(ids.slice(0, 10));
  });

  it("shows every scored card when fewer than 3 were scored", () => {
    const { cards, scores, ids } = ranked(2, 0);
    expect(aiPicks(cards, scores, 0.5)).toEqual(ids);
  });

  it("exactly the threshold is not above it; unscored cards never count", () => {
    const { cards, scores, ids } = ranked(8, 0);
    ids.slice(0, 5).forEach((id) => scores.set(id, 0.5));
    scores.delete(ids[1]);
    expect(aiPicks(cards, scores, 0.5)).toEqual([ids[0], ids[2], ids[3]]);
    expect(aiPicks(cards, scores, 0.4)).toEqual([ids[0], ids[2], ids[3], ids[4]]);
  });
});

describe("groupByFunding (Closest to funded)", () => {
  it("draws Fully funded, Qualified for the vote, Open for funding, in that order", () => {
    const open = card("Open one", { raised: 10_000 });
    const qualified = { ...card("Qualified one", { raised: 40_000 }), vote: "eligible" as const };
    const below = { ...card("Below one", { raised: 5_000 }), vote: "below" as const };
    const funded = card("Funded one", { raised: 100_000 });
    const groups = groupByFunding([open, qualified, below, funded]);
    expect(groups.map((g) => g.key)).toEqual(["funded", "qualified", "open"]);
    expect(groups[0].cards).toEqual([funded]);
    expect(groups[1].cards).toEqual([qualified]);
    expect(groups[2].cards).toEqual([open, below]);
  });

  it("leaves empty sections out, and counts a vote share toward fully funded", () => {
    const a = card("Half way", { raised: 50_000 });
    const b = card("Barely started", { raised: 1_000 });
    expect(groupByFunding([a, b]).map((g) => g.key)).toEqual(["open"]);
    const groups = groupByFunding([a, b], new Map([[a.initiative.id, 50]]));
    expect(groups.map((g) => [g.key, g.cards.map((c) => c.initiative.title)])).toEqual([
      ["funded", ["Half way"]],
      ["open", ["Barely started"]],
    ]);
  });

  it("orders funded results S-Tier, A-Tier, B-Tier, preserving ties and the other groups' order", () => {
    const b1 = card("B first");
    const untiered = card("Already funded", { raised: 100_000 });
    const s2 = card("S second");
    const open1 = card("Open first");
    const a = card("A");
    const s1 = card("S first");
    const b2 = card("B second");
    const open2 = card("Open second");
    const input = [b1, untiered, s2, open1, a, s1, b2, open2];
    const tiers = new Map([
      [b1.initiative.id, "B" as const],
      [s2.initiative.id, "S" as const],
      [a.initiative.id, "A" as const],
      [s1.initiative.id, "S" as const],
      [b2.initiative.id, "B" as const],
    ]);
    const vote = new Map([...tiers.keys()].map((id) => [id, 100]));
    const groups = groupByFunding(input, vote, tiers);
    expect(groups[0].cards).toEqual([s2, s1, a, b1, b2, untiered]);
    expect(groups[1].cards).toEqual([open1, open2]);
    expect(input).toEqual([b1, untiered, s2, open1, a, s1, b2, open2]);
    expect(groupByFunding(input, vote)[0].cards).toEqual([b1, untiered, s2, a, s1, b2]);
  });
});

describe("a board with its own default sort (the vote results)", () => {
  it("opens in it, and leaves it out of the URL", () => {
    expect(readView(new URLSearchParams(), "closest").sort).toBe("closest");
    expect(writeView({ ...DEFAULT_VIEW, sort: "closest" }, "closest").has("sort")).toBe(false);
    expect(writeView({ ...DEFAULT_VIEW, sort: "category" }, "closest").get("sort"))
      .toBe("category");
    expect(readView(new URLSearchParams("sort=category"), "closest").sort).toBe("category");
  });
});

it("fullyFunded: the vote's exact rest completes a goal the rounded % shows short of", () => {
  // 151,013 of 279,000 shows as 54.1%; the vote gives the exact rest (45.875…%).
  const c = card("Rounded", { goal: 279_000, raised: 151_013 });
  expect(c.pct).toBe(54.1);
  const rest = ((279_000 - 151_013) / 279_000) * 100;
  expect(fullyFunded(c, rest)).toBe(true);
  expect(fullyFunded(c, rest - 0.01)).toBe(false);
  expect(groupByFunding([c], new Map([[c.initiative.id, rest]]))[0].key).toBe("funded");
});

describe("search order (#145)", () => {
  it("ranks the title starting with the words, then holding them, then all words, then the text", () => {
    expect(searchRank("safe lock", "Safe lockdown")).toBe(0);
    expect(searchRank("wallet audit", "Hardware wallet audit kit")).toBe(1);
    expect(searchRank("audit wallet", "Hardware wallet audit kit")).toBe(2);
    expect(searchRank("wallet fuzzing", "Hardware wallet", "hardware wallet with fuzzing")).toBe(3);
    expect(searchRank("help me with wallets", "Hardware wallets")).toBe(4);
    expect(searchRank("help me with a key", "Hardware wallets")).toBe(5);
    expect(searchRank("", "Anything")).toBe(0);
  });

  it("puts title matches first among the keyword matches, the list order among equals", () => {
    const cs = [
      card("Echidna fuzzing"),
      card("Fuzzing at scale"),
      card("Directory of fuzzers"),
      card("Fuzzing tools"),
    ];
    // "Echidna fuzzing" and "Directory of fuzzers" hold "fuzz" later in the title.
    const ranked = rankBySearch(cs, "fuzz", (c) => searchRank("fuzz", c.initiative.title));
    expect(titles(ranked)).toEqual([
      "Fuzzing at scale",
      "Fuzzing tools",
      "Echidna fuzzing",
      "Directory of fuzzers",
    ]);
  });

  it("with the AI order on, title matches lead and the model orders within each group", () => {
    const cs = [card("Gas profiler"), card("Opcode fuzzer"), card("Fuzzer harness"), card("Misc")];
    const score = new Map([["Gas profiler", 0.9], ["Opcode fuzzer", 0.2], ["Fuzzer harness", 0.5]]);
    const ranked = rankBySearch(
      cs,
      "fuzzer",
      (c) => searchRank("fuzzer", c.initiative.title),
      (c) => score.get(c.initiative.title) ?? -1,
    );
    expect(titles(ranked)).toEqual(["Fuzzer harness", "Opcode fuzzer", "Gas profiler", "Misc"]);
  });

  it("without words the list keeps its order", () => {
    const cs = [card("B"), card("A")];
    expect(rankBySearch(cs, " ", () => 9)).toBe(cs);
  });
});

it("the type filter offers raises only when the board has one, or the URL asks for them", () => {
  const plain = [card("One"), card("Two", { type: "rfp" })];
  const none = facetCounts(plain, DEFAULT_VIEW).type;
  expect(none).toEqual({ all: 2, rfp: 1, grant: 1 });
  expect(offeredTypes(none, "all")).toEqual(["all", "rfp", "grant"]);
  expect(offeredTypes(none, "raise")).toEqual(["all", "rfp", "grant", "raise"]);
  const raise = card("Three", { type: "raise", cats: ["defi"] });
  const view = readView(new URLSearchParams("type=raise"));
  expect(applyView([...plain, raise], view)).toEqual([raise]);
  // Still offered while another filter hides it.
  const hidden = facetCounts([...plain, raise], { ...DEFAULT_VIEW, cats: ["opsec"] }).type;
  expect(hidden).toEqual({ all: 0, rfp: 0, grant: 0, raise: 0 });
  expect(offeredTypes(hidden, "all")).toContain("raise");
});

describe("a raise among the others", () => {
  const named = (title: string, c: Card, cats = ["opsec"]): Card => ({
    ...c,
    initiative: { ...c.initiative, id: title, title, categories: cats },
  });
  const final = (reached: boolean) => ({ at: 1, totalUsd: 3_100_000, reached });
  // 36.7% of the way to $3M, with $1.9M left.
  const open = named("Open raise", raiseCard(confirmed(), 1_100_000));
  const full = named("Full raise", raiseCard(confirmed("full", { topMark: 3 }), 9_000_000));
  const closed = named(
    "Closed raise",
    raiseCard(confirmed("closed", { topMark: 1, final: final(true) }), 3_100_000),
  );
  const missed = named(
    "Missed raise",
    raiseCard(boardRaise({ state: "missed", final: final(false) }), 400_000),
  );
  const half = card("Half", { cats: ["opsec"], goal: 4_000_000, raised: 2_000_000 });
  const tenth = card("Tenth", { cats: ["opsec"], goal: 200_000, raised: 20_000 });
  const done = card("Done", { cats: ["opsec"], goal: 100_000, raised: 100_000 });
  const cards = [full, closed, open, missed, half, done, tenth];
  const titles = (l: Card[]) => l.map((c) => c.initiative.title);
  const sorted = (sort: BoardView["sort"]) => titles(sortCards(cards, sort));

  it("is measured to the goal it is at; one that takes no more money comes last", () => {
    expect(sorted("closest")).toEqual([
      "Done",
      "Half",
      "Open raise",
      "Tenth",
      "Full raise",
      "Closed raise",
      "Missed raise",
    ]);
    expect(sorted("least-left")).toEqual([
      "Done",
      "Tenth",
      "Open raise",
      "Half",
      "Full raise",
      "Closed raise",
      "Missed raise",
    ]);
    // In its category too: never with the funded ones.
    expect(sorted("category")).toEqual([
      "Done",
      "Half",
      "Open raise",
      "Tenth",
      "Full raise",
      "Closed raise",
      "Missed raise",
    ]);
  });

  it("over its minimum but not confirmed, what is left is up to the next goal", () => {
    const over = (total: number) => named("Unconfirmed", raiseCard(boardRaise(), total));
    const near = card("Near", { cats: ["opsec"], goal: 200_000, raised: 190_000 });
    const order = (total: number) => titles(sortCards([over(total), near, half], "least-left"));
    expect(order(1_100_000)).toEqual(["Near", "Unconfirmed", "Half"]); // to the second goal
    expect(order(3_100_000)).toEqual(["Near", "Half", "Unconfirmed"]); // to the third goal
    expect(order(8_000_000)).toEqual(["Near", "Unconfirmed", "Half"]); // to the maximum
  });

  it("sorts by the goal its card names", () => {
    const list = [open, half, tenth, named("New raise", raiseCard(boardRaise(), 5))];
    expect(titles(sortCards(list, "goal-asc"))).toEqual([
      "Tenth",
      "New raise",
      "Open raise",
      "Half",
    ]);
    expect(titles(sortCards(list, "goal-desc"))).toEqual([
      "Half",
      "Open raise",
      "New raise",
      "Tenth",
    ]);
  });

  it("is never Fully funded, and Open for funding only while it takes money", () => {
    const v = { ...DEFAULT_VIEW, sort: "recommended" as const };
    expect(titles(applyView(cards, { ...v, status: "funded" }))).toEqual(["Done"]);
    expect(titles(applyView(cards, { ...v, status: "open" }))).toEqual([
      "Open raise",
      "Half",
      "Tenth",
    ]);
    expect(titles(applyView(cards, { ...v, status: "ballot" }))).toEqual([]);
    expect(titles(applyView(cards, v))).toHaveLength(7);
    expect(groupByFunding(cards).map((g) => [g.key, titles(g.cards)])).toEqual([
      ["funded", ["Done"]],
      ["open", ["Open raise", "Half", "Tenth"]],
      ["closed", ["Full raise", "Closed raise", "Missed raise"]],
    ]);
    expect(fullyFunded(full)).toBe(false);
  });

  it("is filed under its first category, and its money counts there", () => {
    const both = named("Both", open, ["defi", "opsec"]);
    const groups = groupByPrimary([both, tenth]);
    expect(groups.find((g) => g.slug === "defi")).toMatchObject({ raised: 1_100_000 });
    // Closed at $3.1M, its pledges paid but still open: counted once.
    const paid = raiseCard(confirmed("closed", { topMark: 1, final: final(true) }), 6_200_000);
    expect(groupByPrimary([named("Paid", paid)])[0].raised).toBe(3_100_000);
    expect(titles(groups.find((g) => g.slug === "opsec")!.cards)).toEqual(["Tenth"]);
    const cats = { ...DEFAULT_VIEW, cats: ["opsec"] };
    expect(titles(applyView([both, tenth], cats))).toContain("Both");
  });

  it("is found by its title and summary", () => {
    const found = (q: string) => titles(applyView(cards, { ...DEFAULT_VIEW, q }));
    expect(found("open raise")).toEqual(["Open raise"]);
    expect(found("harbour")).toHaveLength(4);
  });
});
