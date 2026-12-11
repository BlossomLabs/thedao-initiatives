/** Where the homepage's "$ raised" count starts (Hero's `countFrom`): a total the
 * board is known to have passed (Dec 2026: $2.81M with Round Two's), so the first number
 * on screen is never more than was raised, and with as many digits as the amount
 * ($1,000,000 to $2,808,122), so the line keeps its width while it counts.
 * Below it (should the total ever drop), the count runs down to the amount. */
export const HERO_COUNT_FROM = 1_000_000;

/** A closed round's allocation is on the board (Dec 2026: Round Two's $630k): the
 * prerendered hero already says "raised by the community and allocated by badge holders'
 * vote", so its line doesn't change when the board lands. false when the next round opens. */
export const HERO_VOTE_OVER = true;
