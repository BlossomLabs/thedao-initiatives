import { collect, K } from "./keys.ts";
import type { Rating, Review } from "./types.ts";
import { newId } from "../lib/ids.ts";
import { BALLOT_STARS, type Stars } from "../../shared/ratings.ts";
import type { Tier } from "../../shared/vote/ballot.ts";
import type { BallotRatings } from "../services/vote-ballot-ratings.ts";

/** What counts for one badge: its latest review, or its ballot when that came later
 * (stars from its tier, maybe a half). */
export type CurrentRating =
  | { stars: Stars; reviewId: string; source: "review" }
  | { stars: number; tier: Tier; reviewId?: undefined; source: "ballot" };
export type TokenRating = CurrentRating & { tokenId: string };

/**
 * NFT-backed reviews: public stars with an optional note, only voting badge holders write them. Each
 * NFT's latest review is their rating, kept under K.rating so the board
 * summary is one list. Once the vote has closed, a badge's ballot rates what it placed
 * (K.ballotRatings) and wins over the reviews it wrote before the vote ended. Every write checks that entry, so two reviews racing
 * never leave an older one counting.
 */
export function reviewsRepo(kv: Deno.Kv, now: () => number) {
  const forInitiative = async (initiativeId: string): Promise<Review[]> =>
    await collect(kv.list<Review>({ prefix: K.reviews(initiativeId) }));

  async function create(
    input: { initiativeId: string; tokenId: string; address: string; stars: Stars; body: string },
  ): Promise<Review> {
    const review: Review = { ...input, id: newId(), createdAt: now() };
    const key = K.rating(input.initiativeId, input.tokenId);
    for (let attempt = 0; attempt < 8; attempt++) {
      const cur = await kv.get<Rating>(key);
      const ok = (await kv.atomic().check(cur)
        .set(K.review(review.initiativeId, review.id), review)
        .set(key, { stars: review.stars, reviewId: review.id, at: review.createdAt }).commit()).ok;
      if (ok) return review;
    }
    throw new Error("reviews: too much contention");
  }

  /** Deletes one of `address`'s own reviews; their newest remaining one counts
   * again (or they have no rating). False when there is no such review of theirs. */
  async function remove(
    initiativeId: string,
    id: string,
    address: string,
    tokenIds: string[],
  ): Promise<boolean> {
    const row = await kv.get<Review>(K.review(initiativeId, id));
    if (!row.value || !tokenIds.includes(row.value.tokenId)) return false;
    const ratingKey = K.rating(initiativeId, row.value.tokenId);
    for (let attempt = 0; attempt < 8; attempt++) {
      const entry = await kv.get<Review>(K.review(initiativeId, id));
      if (!entry.value || entry.value.address.toLowerCase() !== address.toLowerCase()) {
        return false;
      }
      const cur = await kv.get<Rating>(ratingKey);
      const op = kv.atomic().check(entry, cur).delete(K.review(initiativeId, id));
      if (cur.value?.reviewId === id) {
        // Ids are ULIDs: the last review for this NFT is its newest.
        const prev = (await forInitiative(initiativeId))
          .filter((r) => r.id !== id && r.tokenId === row.value!.tokenId)
          .at(-1);
        if (prev) op.set(ratingKey, { stars: prev.stars, reviewId: prev.id, at: prev.createdAt });
        else op.delete(ratingKey);
      }
      if ((await op.commit()).ok) return true;
    }
    throw new Error("reviews: too much contention");
  }

  /** A badge's current rating: its latest review, unless the closed round's ballot
   * placed the initiative after it (then the ballot's stars). */
  const current = (
    review: Rating | undefined,
    ballot: { tier: Tier; at: number } | undefined,
  ): CurrentRating | null =>
    review && (!ballot || review.at > ballot.at)
      ? { stars: review.stars, reviewId: review.reviewId, source: "review" }
      : ballot
      ? { stars: BALLOT_STARS[ballot.tier], tier: ballot.tier, source: "ballot" }
      : null;

  const merged = (reviews: Map<string, Rating>, ballot: BallotRatings | null) => {
    const out: TokenRating[] = [];
    for (const tokenId of new Set([...reviews.keys(), ...Object.keys(ballot?.tiers ?? {})])) {
      const tier = ballot?.tiers[tokenId];
      const r = current(reviews.get(tokenId), tier ? { tier, at: ballot!.at } : undefined);
      if (r) out.push({ tokenId, ...r });
    }
    return out;
  };

  /** Every current rating, by initiative. */
  async function ratings(): Promise<Map<string, TokenRating[]>> {
    const reviews = new Map<string, Map<string, Rating>>();
    for await (const e of kv.list<Rating>({ prefix: K.ratings })) {
      const [, initiativeId, tokenId] = e.key as [string, string, string];
      let row = reviews.get(initiativeId);
      if (!row) reviews.set(initiativeId, row = new Map());
      row.set(tokenId, e.value);
    }
    const ballots = new Map<string, BallotRatings>();
    for await (const e of kv.list<BallotRatings>({ prefix: K.allBallotRatings })) {
      ballots.set(String(e.key[1]), e.value);
    }
    const out = new Map<string, TokenRating[]>();
    for (const id of new Set([...reviews.keys(), ...ballots.keys()])) {
      const list = merged(reviews.get(id) ?? new Map(), ballots.get(id) ?? null);
      if (list.length) out.set(id, list);
    }
    return out;
  }

  /** One initiative's current ratings. */
  const ratingsFor = async (initiativeId: string) => {
    const [reviews, ballot] = await Promise.all([
      Array.fromAsync(kv.list<Rating>({ prefix: K.ratingsFor(initiativeId) })),
      kv.get<BallotRatings>(K.ballotRatings(initiativeId)),
    ]);
    return merged(new Map(reviews.map((e) => [String(e.key[2]), e.value])), ballot.value);
  };

  return { forInitiative, create, remove, ratings, ratingsFor };
}
