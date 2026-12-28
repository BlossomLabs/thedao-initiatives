/** How a public read may be served: `{ consistency: "eventual" }` lets Deno KV
 * answer from the nearest replica; undefined is the default strong read. */
export type ReadOptions = { consistency: Deno.KvConsistencyLevel } | undefined;

/** Single source of truth for every KV key shape. */
/** Where the status index is, and its mark under meta. A new name for each new shape of the
 * cards: during a deploy the version before still writes, and empties, its own. */
export const STATUS_INDEX = "rfp_by_status_v5";
/** The one before: deleted once no instance uses it (db/initiatives.ts). */
export const OLD_STATUS_INDEX = "rfp_by_status";

export const K = {
  initiative: (id: string) => ["rfp", id] as const,
  initiativeBySlug: (slug: string) => ["rfp_by_slug", slug] as const,
  initiativeBySourceSlug: (slug: string) => ["rfp_by_source_slug", slug] as const,
  reusedInitiativeSlug: (slug: string) => ["reused_rfp_slug", slug] as const,
  initiativeBySafe: (addr: string) => ["rfp_by_safe", addr.toLowerCase()] as const,
  revision: (rfpId: string, n: number) => ["revision", rfpId, n] as const,
  revisions: (rfpId: string) => ["revision", rfpId] as const,
  pledge: (rfpId: string, id: string) => ["pledge", rfpId, id] as const,
  pledges: (rfpId: string) => ["pledge", rfpId] as const,
  donation: (rfpId: string, tx: string) => ["donation", rfpId, tx.toLowerCase()] as const,
  donations: (rfpId: string) => ["donation", rfpId] as const,
  /** Another token donated in the same transaction: under the transaction's own row. */
  donationPart: (rfpId: string, tx: string, token: string) =>
    ["donation", rfpId, tx.toLowerCase(), (token || "eth").toLowerCase()] as const,
  /** Disposable retry scan position; not part of database backups. */
  donationRetry: (rfpId: string) => ["donation_retry", rfpId] as const,
  donationByTx: (tx: string, rfpId: string) => ["donation_by_tx", tx.toLowerCase(), rfpId] as const,
  donationsByTx: (tx: string) => ["donation_by_tx", tx.toLowerCase()] as const,
  comment: (rfpId: string, id: string) => ["comment", rfpId, id] as const,
  comments: (rfpId: string) => ["comment", rfpId] as const,
  commentRef: (id: string) => ["comment_ref", id] as const,
  claim: (token: string) => ["claim", token] as const,
  vote: (commentId: string, addr: string) => ["vote", commentId, addr.toLowerCase()] as const,
  votes: (commentId: string) => ["vote", commentId] as const,
  profile: (addr: string) => ["profile", addr.toLowerCase()] as const,
  nick: (nick: string) => ["nick", nick.toLowerCase()] as const,
  /** One account's watchlist (db/watchlists.ts): { ids, updatedAt }. */
  watchlist: (addr: string) => ["watchlist", addr.toLowerCase()] as const,
  /** A donation its donor gave to the team (db/gifts.ts), by wallet and initiative. */
  donorGift: (addr: string, slug: string) => ["donor_gift", addr.toLowerCase(), slug] as const,
  donorGiftsOf: (addr: string) => ["donor_gift", addr.toLowerCase()] as const,
  donorGifts: ["donor_gift"] as const,
  /** An NFT-backed review (db/reviews.ts): private stars and an optional note. */
  review: (rfpId: string, id: string) => ["nft_review_v1", rfpId, id] as const,
  reviews: (rfpId: string) => ["nft_review_v1", rfpId] as const,
  /** Each voting NFT's current rating of an initiative: their latest review. */
  rating: (rfpId: string, tokenId: string) => ["nft_rating_v1", rfpId, tokenId] as const,
  ratingsFor: (rfpId: string) => ["nft_rating_v1", rfpId] as const,
  ratings: ["nft_rating_v1"] as const,
  /** A closed round's ballots as star ratings of one initiative, by voting NFT
   * (services/vote-ballot-ratings.ts): they count unless that NFT reviewed it later. */
  ballotRatings: (rfpId: string) => ["ballot_rating_v1", rfpId] as const,
  allBallotRatings: ["ballot_rating_v1"] as const,
  nonce: (nonce: string) => ["nonce", nonce] as const,
  session: (tokenHash: string) => ["session", tokenHash] as const,
  sessionsByAddr: (addr: string, tokenHash: string) =>
    ["sessions_by_addr", addr.toLowerCase(), tokenHash] as const,
  sessionsOf: (addr: string) => ["sessions_by_addr", addr.toLowerCase()] as const,
  sessionRevocation: (addr: string) => ["session_revocation", addr.toLowerCase()] as const,
  globalSessionRevocation: ["session_revocation_global"] as const,
  rl: (bucket: string, windowStart: number) => ["rl", bucket, windowStart] as const,
  /** Receipt of a logo upload: who pinned this CID (expires after a day). */
  upload: (cid: string) => ["upload", cid] as const,
  /** Cached voting-badge lookup for GET /api/reviews/identity only (not backed up;
   * writes always check ownership fresh). */
  reviewIdentity: (address: string) => ["review_identity", address.toLowerCase()] as const,
  contentLogo: (name: string) => ["content_logo", name] as const,
  aiBudget: (day: string) => ["ai_budget", day] as const,
  aiSupportBudget: (day: string) => ["ai_budget_support", day] as const,
  safeSync: (rfpId: string) => ["safe_sync", rfpId] as const,
  safeBalances: (safe: string) => ["safe_balances", safe.toLowerCase()] as const,
  /** Every Safe's balances in one value, kept by the board's job (services/funding.ts). Read
   * from the chain again whenever it is lost, so not part of the dataset or backups. */
  safeBalancesView: () => ["safe_balances_view"] as const,
  /** When the board's job last read every Safe, and for how long that holds. */
  safeBalancesChecked: () => ["safe_balances_checked"] as const,
  lock: (name: string) => ["lock", name] as const,
  /** The card fields of every row under its status (db/initiatives.ts cards()): what the
   * board lists instead of every full row. Derived; rebuilt when the mark under meta is gone. */
  initiativesByStatus: (status: string) => [STATUS_INDEX, status] as const,
  initiativeByStatus: (status: string, id: string) => [STATUS_INDEX, status, id] as const,
  /** Bumped by every pledge or donation write; a card summary carries the one it was built from. */
  cardVersion: (rfpId: string) => ["card_version", rfpId] as const,
  cardSummary: (rfpId: string) => ["card_summary", rfpId] as const,
  /** Bumped by every write to an initiative's comments or their votes (db/comments.ts). */
  commentsVersion: (rfpId: string) => ["comment_version", rfpId] as const,
  /** The initiative page's rows (pledges, donations, revision list) in one value, by the
   * card version it was built from (db/cards.ts pageRows). Derived. */
  pageRows: (rfpId: string) => ["page_rows", rfpId] as const,
  /** A built public value shared across isolates (db/snapshots.ts), per origin, in chunks. */
  snapshots: (name: string) => ["snapshot", name] as const,
  snapshotHead: (name: string, origin: string) => ["snapshot", name, origin, "head"] as const,
  snapshotChunk: (name: string, origin: string, i: number) =>
    ["snapshot", name, origin, "chunk", i] as const,
  /** Changes whenever a snapshot is dropped: one built before that is not stored after it. */
  snapshotEpoch: (name: string) => ["snapshot_epoch", name] as const,
  meta: (key: string) => ["meta", key] as const,
  /** A credential an admin set on the dashboard (services/safe-api-key.ts). Its own prefix:
   * never in a backup file, never versioned with the dataset. */
  secret: (name: string) => ["secret", name] as const,
  /** One initiative's vote card bullets (#96, db/vote-briefs.ts). */
  voteBrief: (rfpId: string) => ["vote_brief", rfpId] as const,
  voteBriefs: ["vote_brief"] as const,
  checkboxSession: (hash: string) => ["checkbox_session", hash] as const,
  checkboxAcceptance: (id: string) => ["checkbox_acceptance", id] as const,
  donationAssociation: (id: string) => ["donation_association", id] as const,
  pendingAssociation: (initiativeId: string, id: string) =>
    ["pending_association", initiativeId, id] as const,
  /** Legacy tx-wide claim, migrated only when scoped verified evidence is recorded. */
  termsAcceptance: (txHash: string) => ["terms_accept", txHash.toLowerCase()] as const,
  verifiedTermsAcceptance: (
    chainId: number,
    txHash: string,
    initiativeId: string,
    recipient: string,
  ) =>
    [
      "terms_verified",
      chainId,
      txHash.toLowerCase(),
      initiativeId,
      recipient.toLowerCase(),
    ] as const,
  termsHistory: (txHash: string) => ["terms_accept_history", txHash.toLowerCase()] as const,
  termsCorrection: (txHash: string, versionstamp: string) =>
    ["terms_accept_history", txHash.toLowerCase(), versionstamp] as const,
};

export async function collect<T>(iter: Deno.KvListIterator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const e of iter) out.push(e.value);
  return out;
}
