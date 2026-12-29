import type { Swap } from "../../shared/swaps.ts";
import type { Milestone, Sections } from "../../shared/draft/types.ts";
import type { Video } from "../../shared/videos.ts";
import type { Completed } from "../../shared/completed.ts";
import type { Stars } from "../../shared/ratings.ts";
import type { InitiativeType } from "../../shared/initiative-type.ts";
import type { Raise } from "../../shared/raise.ts";
import type { RaiseBody } from "../../shared/raise-body.ts";

export type InitiativeStatus = "pending" | "approved" | "rejected" | "archived";
export type { InitiativeType };

export interface Initiative {
  id: string;
  slug: string;
  /** Its page is at the root of the site (/<slug>), an address of its own. Absent: under
   * /initiative/. Such a slug is never given to another row. */
  rootPath?: boolean;
  /** Internal: a displaced proposal's permanent, non-reclaimable URL. */
  archiveSlug?: string;
  /** Internal, immutable Safe salt input. Missing on legacy rows: use slug. */
  safeDeploymentKey?: string;
  title: string;
  summary: string;
  details: string;
  discourseUrl: string;
  goalUsd: number;
  /** Private (admin-only): proposer contact. Never serialised publicly. */
  contact: string;
  /** Private (admin-only): fundraising leads. Never serialised publicly. */
  funders: string;
  /** SIWE address that submitted it, shown publicly ("" for imported rows). */
  proposer: string;
  status: InitiativeStatus;
  type: InitiativeType;
  sortRank: number | null;
  /** The donation Safe, set only once it is verified on-chain; approval requires it. ""
   * until then. */
  safeAddress: string;
  /** An existing Safe an admin chose, as it was on-chain then: owners checksummed, in the
   * chain's order. `creationVerified`: the official factory created it and set it up
   * with these signers, so its address commits to them, and its nonce was 0. What its signers
   * did in it is theirs to answer for (chain/safe-facts.ts). Absent for a Safe the site
   * deployed. Admin JSON only. */
  safe?: { version: string; threshold: number; owners: string[]; creationVerified: boolean };
  /** USD already paid out of the Safe to the team (admin-entered), so
   * "raised" = balance + paid out does not drop after a milestone payment.
   * Rows written before it lack the key; readers treat it as 0. */
  paidOutUsd?: number;
  /** Page facts (submission redesign, Sep 2026). Rows written before it lack
   * them; readers treat a missing value as the default. */
  /** Whole months from funding to the last milestone; null = not stated. */
  durationMonths: number | null;
  /** Grants only: the team the grant goes to, with an optional https link. */
  recipientTeam: string;
  recipientUrl: string;
  /** Grants only: work already under way with another funder. */
  topup: boolean;
  /** Top-ups only: who decides whether the remaining milestones pass. */
  milestoneReviewer: string;
  /** 1 to 3 registry slugs (shared/categories.ts), first is primary. Part of
   * the proposal: they change only through a revision, which snapshots them.
   * Rows written before it lack the key; readers treat it as none. */
  categories?: string[];
  /** Affiliations (shared/affiliations.ts): related projects share one for the ballot rules.
   * Admin-only, never on an RFP, not in any public shape. */
  affiliations?: string[];
  /** Videos on IPFS (shared/videos.ts), set by an admin. Rows written before it lack the
   * key; readers treat it as none. */
  videos?: Video[];
  /** IPFS CID of their thumbnail; "" or absent for none. */
  videoThumbnail?: string;
  /** Milestones an admin marked completed (shared/completed.ts). Apart from the text, so no
   * edit of it wipes a mark. Rows written before it lack the key; readers treat it as none. */
  completed?: Completed[];
  /** An admin opened withdrawals (Admin → Donor withdrawals): the vote did not fund it and
   * its donors take their donations back, so it takes no more money. Absent: not open. */
  withdrawalsOpen?: boolean;
  /** Structured body (submission redesign, Sep 2026): one answer per section
   * of the type, milestone rows, links. A structured row stores `details: ""`
   * (structured XOR details, enforced by `revise`). Rows written before it
   * lack the keys; readers treat them as `{}` / `[]`. */
  sections: Sections;
  milestones: Milestone[];
  links: string[];
  /** Raises only: marks, closing time, notes and state. Not versioned. */
  raise?: Raise;
  /** Raises only: the text, in place of sections and milestones. */
  raiseBody?: RaiseBody;
  /** Number of the current (live) revision; 0 = written before revisions existed. */
  revision: number;
  /** The proposer's edit waiting for an admin (approved rows only), if any. */
  pendingRevision?: number | null;
  /** The highest revision number used, held and rejected ones included.
   * Absent on rows that never held an edit: `revision` is the highest. */
  lastRevision?: number;
  createdAt: number;
  approvedAt: number | null;
  /** Raises only: the live revision at the first approval. Its public history starts there;
   * the drafts before it are the admins' (api/db/revisions.ts `publicFrom`). */
  approvedRevision?: number;
}

/** Who wrote a revision: the submit form, the proposer's edit page, the admin
 * editor, a content file, or the one-off import. */
export type RevisionSource = "submit" | "proposer" | "admin" | "content" | "import";

/** `live`: published (the current text or an earlier one). `pending`: a
 * proposer's edit to an approved initiative, waiting for an admin.
 * `rejected`: turned down. `superseded`: replaced before it was decided. */
export type RevisionState = "live" | "pending" | "rejected" | "superseded";

/** One version of the public text (title, summary, and the legacy `details`,
 * the structured body or a raise's body). Immutable except `archived` and the
 * review fields. */
export interface Revision {
  rfpId: string;
  /** 1-based, dense, increasing. */
  n: number;
  title: string;
  summary: string;
  details: string;
  sections: Sections;
  milestones: Milestone[];
  links: string[];
  /** Raises only. */
  raiseBody?: RaiseBody;
  /** The categories of this version. Revisions written before they were
   * recorded lack the key. */
  categories?: string[];
  /** The funding goal this edit sets, changed together with the milestones.
   * Absent when it leaves the goal alone, as every edit before #71 did. */
  goalUsd?: number;
  /** Wallet address; "" for content files and imports. */
  author: string;
  source: RevisionSource;
  /** Hidden from the public history (admins still see it). */
  archived: boolean;
  /** Revisions written before states existed lack the key and are live. Only
   * live ones are public; the rest are for the proposer and the admins. */
  state?: RevisionState;
  /** The admin who accepted or rejected it, and when. */
  reviewedBy?: string;
  reviewedAt?: number;
  /** The admin's reason for rejecting it. */
  note?: string;
  createdAt: number;
}

export type PledgeStatus = "pledged" | "received" | "withdrawn";

export interface Pledge {
  id: string;
  rfpId: string;
  company: string;
  amountUsd: number;
  status: PledgeStatus;
  note: string;
  url: string;
  logoCid: string;
  createdAt: number;
}

/** "swap": the initiative swapped its own money; not a donation. */
export type DonationStatus = "pending" | "confirmed" | "failed" | "swap";

export interface Donation {
  rfpId: string;
  txHash: string;
  tokenSymbol: string;
  tokenAddress: string;
  amountRaw: string;
  /** USD value at confirmation time. */
  amountUsd: number;
  /** Empty for a multi-sender transaction: funding counts, individual donor credit does not. */
  donor: string;
  status: DonationStatus;
  detail: string;
  source: "tx" | "safe-api";
  createdAt: number;
  confirmedAt: number | null;
  /** Retry bookkeeping; absent on older records. */
  seenOnChain?: boolean;
  retryAttempts?: number;
  retryAfter?: number;
  /** On a "swap" row: what was sold; the token and amounts are what came in. */
  swap?: Swap;
}

export type CommentType = "suggestion" | "question" | "other";
export type CommentStatus = "published" | "held" | "discarded";

/** What the AI screen said about a comment, for the moderation queue. Rows
 * from before it (and fast-lane posts) have none. */
export interface AiScreen {
  verdict: "constructive" | "unclear" | "spam" | null;
  nameFlag: string | null;
  /** Why it was held ("" when published). */
  reason: string;
  /** Why the screen gave no answer ("" when it answered). */
  error: string;
  at: number;
}

export interface Comment {
  id: string;
  rfpId: string;
  parentId: string | null;
  type: CommentType;
  topic: string;
  body: string;
  displayName: string;
  /** Private: only shown to admins. */
  email: string;
  address: string;
  roles: string[];
  status: CommentStatus;
  answered: boolean;
  reviewed: boolean;
  accepted: boolean;
  /** 0 = not featured, 1 = featured on the initiative, 2 = front page. */
  featured: number;
  featuredAt: number;
  votes: number;
  reports: number;
  aiSummary: string;
  aiScreen?: AiScreen;
  claimToken: string;
  /** Legacy claims use createdAt + the claim lifetime. */
  claimExpiresAt?: number;
  /** Given on a private raise (lib/preview-lock.ts): once it is approved, only admins see it. */
  feedback?: true;
  createdAt: number;
}

export interface Vote {
  value: 1 | -1;
  at: number;
}

/** A public NFT-backed review (db/reviews.ts). */
export interface Review {
  id: string;
  initiativeId: string;
  tokenId: string;
  address: string;
  stars: Stars;
  /** Optional: a review may be stars only. */
  body: string;
  createdAt: number;
}

/** A voting NFT's current rating of one initiative: their latest review. */
export interface Rating {
  stars: Stars;
  reviewId: string;
  at: number;
}

export interface Profile {
  nickname: string;
  /** "" (default), "preset:N" or "ipfs:<cid>". */
  pfp: string;
  updatedAt: number;
}

export interface Session {
  /** Public inventory identifier, independent of the secret bearer and its hash. */
  id: string;
  address: string;
  /** Privilege at authentication: current membership can remove, never grant it. */
  isAdmin: boolean;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  addressEpoch: string;
  globalEpoch: string;
}

export interface SafeSyncState {
  at: number;
  lastTxHash: string;
  ok: boolean;
  error: string;
  /** History fully walked at least once. */
  backfilled: boolean;
  /** Where an incomplete walk (budget / page cap) continues next run. */
  resumeUrl: string;
  /** Freshness deadline, failure cooldown, or refresh lease expiry. */
  refreshAfter?: number;
  updating?: boolean;
  /** Failed refreshes in a row; each one doubles the cooldown (ledgerBackoff). */
  failures?: number;
}
