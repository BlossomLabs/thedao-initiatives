/** A closed round's ballots as star ratings: S-Tier 5★, A-Tier 4.5★, B-Tier 4★ for what a
 * badge placed (kept as tiers); they replace that badge's earlier reviews, a later review replaces them. */
import { assert, assertEquals } from "@std/assert";
import { ADMIN, harness } from "./app-helpers.ts";
import { REVIEW_BADGE_CONTRACT } from "../config.ts";
import { BACKUP_PREFIXES } from "../services/backup.ts";
import { encodeBallot, type Tier } from "../../shared/vote/ballot.ts";
import { ballotTiers, closedAt, storeBallotRatings } from "../services/vote-ballot-ratings.ts";
import { type RatingSummary, summarize } from "../../shared/ratings.ts";

const SLUGS = ["alpha", "beta", "gamma", "delta"];
const ballot = (tiers: Partial<Record<string, Tier>>) => encodeBallot(SLUGS, tiers);
const REAL = {
  chainId: 1 as const,
  contract: `0x${"ab".repeat(20)}` as const,
  kind: "real" as const,
  slugs: SLUGS,
};

Deno.test("ballot ratings: placed initiatives only, by tier; withdrawn ones get none", () => {
  const accepted = new Map([
    ["1", ballot({ alpha: "S", beta: "A", gamma: "B" })],
    ["2", ballot({ beta: "S", delta: "B" })],
  ]);
  const out = ballotTiers(SLUGS, accepted, new Set(["delta"]));
  assertEquals(Object.fromEntries(out), {
    alpha: { "1": "S" },
    beta: { "1": "A", "2": "S" },
    gamma: { "1": "B" },
  });
});

Deno.test("ballot ratings: the round closed when its last tier settled", () => {
  assertEquals(
    closedAt([{ status: "settled", at: 10 }, { status: "settled", at: 30 }, {
      status: "settled",
      at: 20,
    }]),
    30_000,
  );
  assertEquals(closedAt([{ status: "settled", at: 10 }, { status: "open" }]), null);
});

async function setup() {
  const h = await harness({ env: { RATE_LIMIT_MODE: "off", ADMIN_ADDRESSES: ADMIN } });
  const owner = ADMIN.toLowerCase();
  const fetcher = h.deps.fetch;
  h.deps.fetch = (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "eth.blockscout.com") {
      const mine = url.pathname.split("/")[4] === owner;
      return Promise.resolve(Response.json({
        items: mine ? [{ id: "1", token: { address_hash: REVIEW_BADGE_CONTRACT } }] : [],
        next_page_params: null,
      }));
    }
    return fetcher(input, init);
  };
  const rpc = h.deps.chain.rpc;
  h.deps.chain.rpc = (method, params) => {
    const call = params[0] as { to?: string };
    if (method === "eth_call" && call.to === REVIEW_BADGE_CONTRACT.toLowerCase()) {
      return Promise.resolve("0x" + owner.slice(2).padStart(64, "0"));
    }
    return rpc(method, params);
  };
  const a = await h.db.initiatives.insert({ title: "Alpha", slug: "alpha", status: "approved" });
  const b = await h.db.initiatives.insert({ title: "Beta", slug: "beta", status: "approved" });
  const admin = await h.mint(ADMIN, true);
  const post = (id: string, stars: number) =>
    h.req(`/api/reviews/initiatives/${id}/reviews`, {
      method: "POST",
      token: admin,
      json: { stars },
    });
  const close = (at: number) =>
    storeBallotRatings(h.kv, REAL, {
      accepted: new Map([
        ["1", ballot({ gamma: "S", alpha: "A" })],
        ["7", ballot({ alpha: "S", gamma: "A", beta: "B" })],
      ]),
      withdrawn: new Set(),
      at,
      idBySlug: async (slug) => (await h.db.initiatives.bySlug(slug))?.id ?? null,
    });
  return { h, a, b, post, close };
}

type Listed = {
  reviews: { stars: number; current: boolean; replacedBy?: string }[];
  summary: RatingSummary;
};

Deno.test("ballot ratings: a badge's ballot replaces its earlier review; voters who never reviewed count", async () => {
  const { h, a, b, post, close } = await setup();
  assertEquals((await post(a.id, 1)).status, 201);
  assertEquals((await post(b.id, 2)).status, 201);
  h.clock.now += 1000;
  await close(h.clock.now);

  const list = await (await h.req(`/api/reviews/initiatives/${a.id}/reviews?tokenId=1`))
    .json() as Listed;
  // Badge 1 placed Alpha in A-Tier (4.5★: half in each of the 4★ and 5★ rows), badge 7 in
  // S-Tier (5★).
  assertEquals(list.summary, { avg: 4.8, count: 2, dist: [0, 0, 0, 0.5, 1.5], mine: 4.5 });
  assertEquals(list.reviews, [{
    ...list.reviews[0],
    stars: 1,
    current: false,
    replacedBy: "ballot",
  }]);

  // Badge 1 left Beta off its ballot: its review still counts.
  const { ratings } = await (await h.req("/api/reviews/ratings?tokenId=1")).json() as {
    ratings: Record<string, RatingSummary>;
  };
  // Badge 7's B-Tier counts 4★.
  assertEquals(ratings[b.id], { avg: 3, count: 2, dist: [0, 1, 0, 1, 0], mine: 2 });
  assertEquals(ratings[a.id].count, 2);
  h.close();
});

Deno.test("ballot ratings: a review after the vote replaces the ballot's stars", async () => {
  const { h, a, post, close } = await setup();
  await close(h.clock.now);
  h.clock.now += 1000;
  assertEquals((await post(a.id, 2)).status, 201);
  const list = await (await h.req(`/api/reviews/initiatives/${a.id}/reviews?tokenId=1`))
    .json() as Listed;
  assertEquals(list.summary, { avg: 3.5, count: 2, dist: [0, 1, 0, 0, 1], mine: 2 });
  assertEquals(list.reviews.map((r) => [r.current, r.replacedBy]), [[true, undefined]]);
  h.close();
});

Deno.test("ballot ratings: stored once per round, only for the real round, and backed up", async () => {
  const { h, a, close } = await setup();
  await close(h.clock.now);
  // A second close (another isolate, a later read) changes nothing.
  await h.kv.delete(["ballot_rating_v1", a.id]);
  await close(h.clock.now + 5);
  assertEquals((await h.kv.get(["ballot_rating_v1", a.id])).value, null);

  await storeBallotRatings(h.kv, { ...REAL, contract: `0x${"cd".repeat(20)}`, kind: "test" }, {
    accepted: new Map([["1", ballot({ beta: "S" })]]),
    withdrawn: new Set(),
    at: 0,
    idBySlug: () => Promise.resolve("x"),
  });
  assertEquals((await h.kv.get(["ballot_rating_v1", "x"])).value, null);
  assert((BACKUP_PREFIXES as readonly string[]).includes("ballot_rating_v1"));
  h.close();
});

Deno.test("ballot ratings: the stars come from the tier when read, so they can change", async () => {
  const { h, a, close } = await setup();
  await close(h.clock.now);
  const stored = (await h.kv.get<{ tiers: Record<string, string> }>(["ballot_rating_v1", a.id]))
    .value;
  assertEquals(stored?.tiers, { "1": "A", "7": "S" });
  h.close();
});

Deno.test("ratings: a half star counts half in each of its two rows", () => {
  assertEquals(
    summarize([{ tokenId: "1", stars: 4.5 }, { tokenId: "2", stars: 3 }], "1"),
    { avg: 3.8, count: 2, dist: [0, 0, 1, 0.5, 0.5], mine: 4.5 },
  );
});
