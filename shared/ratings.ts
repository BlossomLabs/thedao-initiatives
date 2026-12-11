/** Public NFT-backed star ratings (api/routes/reviews.ts). */
import type { Tier } from "./vote/ballot.ts";

/** Averages become visible after three distinct voting NFTs have saved a rating. */
export const MIN_AVERAGE_REVIEWS = 3;
export const hasRatingAverage = (summary?: Pick<RatingSummary, "count">): boolean =>
  (summary?.count ?? 0) >= MIN_AVERAGE_REVIEWS;

export const STARS = [1, 2, 3, 4, 5] as const;
export type Stars = typeof STARS[number];

export const isStars = (v: unknown): v is Stars =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5;

/** A rating as the star picker can show it: whole stars, else none (a half star from a ballot). */
export const wholeStars = (v: number | null | undefined): Stars | null => isStars(v) ? v : null;

/** What a closed round's ballot counts as, by the tier a badge put an initiative in
 * (api/db/reviews.ts): kept as tiers, so changing these rescores past rounds too. */
export const BALLOT_STARS: Record<Tier, number> = { S: 5, A: 4.5, B: 4 };

/** One initiative's ratings: each voting NFT's latest review (or, once the vote has
 * closed, its ballot) counts once. */
export interface RatingSummary {
  /** Mean of the current ratings, 0 while there are none. */
  avg: number;
  count: number;
  /** How many NFTs gave 1..5 stars (index 0 = 1 star). A half star (a ballot's) counts
   * half in each of its two rows, so the rows still average to `avg`. */
  dist: [number, number, number, number, number];
  /** The viewer's current rating, null if they have none: whole stars from a review,
   * maybe a half from a ballot. */
  mine: number | null;
}

export const EMPTY_SUMMARY: RatingSummary = { avg: 0, count: 0, dist: [0, 0, 0, 0, 0], mine: null };

/** The summary of each NFT's current rating (`mine` from the viewer's). */
export function summarize(
  ratings: { tokenId: string; stars: number }[],
  viewerTokenId?: string,
): RatingSummary {
  const dist: RatingSummary["dist"] = [0, 0, 0, 0, 0];
  let sum = 0;
  let mine: number | null = null;
  for (const r of ratings) {
    const lo = Math.floor(r.stars);
    const hi = Math.ceil(r.stars);
    if (lo === hi) dist[lo - 1]++;
    else {
      dist[lo - 1] += 0.5;
      dist[hi - 1] += 0.5;
    }
    sum += r.stars;
    if (viewerTokenId !== undefined && r.tokenId === viewerTokenId) mine = r.stars;
  }
  const count = ratings.length;
  return { avg: count ? Math.round((sum / count) * 10) / 10 : 0, count, dist, mine };
}

/** The average once the viewer's rating is `stars` (replacing theirs, or one
 * more), rounded like summarize's; null leaves it as it is. */
export function averageWith(summary: RatingSummary, stars: Stars | null): number {
  if (stars === null) return summary.avg;
  const sum = summary.dist.reduce((acc, n, i) => acc + n * (i + 1), 0) - (summary.mine ?? 0) +
    stars;
  const count = summary.count + (summary.mine ? 0 : 1);
  return Math.round((sum / count) * 10) / 10;
}
