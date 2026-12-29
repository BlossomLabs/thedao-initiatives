/**
 * The ONE place that turns stored records into API JSON. `contact`, `funders`
 * and comment `email` are private and only leave through the admin shapes.
 */
import type { Comment, Donation, Initiative, Pledge, Revision } from "../db/types.ts";
import { LIVE_ROLES, ROLE_ORDER } from "../services/roles.ts";
import { type Config, TOKENS } from "../config.ts";
import { groupSwaps } from "../../shared/swaps.ts";
import { isStructured } from "../../shared/draft/mod.ts";
import { type CardRow, pickText } from "../db/initiatives.ts";
import { categoriesOf } from "../../shared/categories.ts";
import { donationDetail } from "./donation-detail.ts";
import { matchedCompleted } from "../../shared/completed.ts";
import { shownLogoCid } from "../../shared/pledge-logo.ts";
import { raiseState } from "../../shared/raise.ts";
import { isPrivate } from "./preview-lock.ts";

export function ipfsUrl(config: Config, cid: string): string {
  return cid ? `https://${config.pinataGateway}/ipfs/${cid}` : "";
}

export function pfpUrl(config: Config, pfp: string): string {
  return pfp.startsWith("ipfs:") ? ipfsUrl(config, pfp.slice(5)) : "";
}

/** `rootPath`, only on a row that has its own address: what initiativePath() reads. */
export const rootPathJson = (r: { rootPath?: boolean }) => r.rootPath ? { rootPath: true } : {};

/** A raise as its page shows it. The proposed Safe is never in it, and the draft's banner
 * text only while the raise is private. */
export function raiseJson(
  r: Pick<Initiative, "raise" | "type" | "status" | "approvedAt">,
  totalUsd: number,
  now: number,
) {
  if (!r.raise) return null;
  const { proposedSafe: _, ...raise } = r.raise;
  return {
    ...raise,
    draft: isPrivate(r) ? raise.draft : "",
    state: raiseState(raise, totalUsd, now),
  };
}

export function publicInitiative(r: Initiative) {
  return {
    id: r.id,
    slug: r.slug,
    ...rootPathJson(r),
    title: r.title,
    summary: r.summary,
    details: r.details,
    discourseUrl: r.discourseUrl,
    goalUsd: r.goalUsd,
    status: r.status,
    type: r.type,
    sortRank: r.sortRank,
    safeAddress: r.safeAddress,
    paidOutUsd: r.paidOutUsd ?? 0,
    proposer: r.proposer ?? "",
    durationMonths: r.durationMonths ?? null,
    recipientTeam: r.recipientTeam ?? "",
    recipientUrl: r.recipientUrl ?? "",
    topup: Boolean(r.topup),
    milestoneReviewer: r.milestoneReviewer ?? "",
    categories: categoriesOf(r),
    videos: r.videos ?? [],
    videoThumbnail: r.videoThumbnail ?? "",
    /** Apart from `milestones`, which the edit form sends back as text. */
    completed: matchedCompleted(
      r.milestones ?? [],
      r.completed ?? [],
      r.type === "grant" && Boolean(r.topup),
    ),
    ...structuredJson(r),
    revision: r.revision ?? 0,
    createdAt: r.createdAt,
    approvedAt: r.approvedAt,
  };
}

/** What a board card needs: identity, the one-line pitch and the funding
 * facts. The text (details, sections, milestones, links) and the page facts
 * stay on the initiative page, which the board never renders. */
export function cardInitiative(r: CardRow) {
  return {
    id: r.id,
    slug: r.slug,
    ...rootPathJson(r),
    title: r.title,
    summary: r.summary,
    goalUsd: r.goalUsd,
    status: r.status,
    type: r.type,
    sortRank: r.sortRank,
    safeAddress: r.safeAddress,
    categories: categoriesOf(r),
    /** Grants only; the board's keyword filter searches it. */
    recipientTeam: r.type === "grant" ? r.recipientTeam ?? "" : "",
    /** Only when it has some: the card plays them over its title. */
    ...(r.videos?.length ? { videos: r.videos, videoThumbnail: r.videoThumbnail ?? "" } : {}),
    createdAt: r.createdAt,
    approvedAt: r.approvedAt,
  };
}

/** The admin dashboard row: the card plus the contact it shows and the
 * proposer's edit waiting for review, if any. */
export function adminCardInitiative(r: Initiative, privateFields: boolean) {
  return {
    ...cardInitiative(r),
    ...(privateFields ? { contact: r.contact } : {}),
    pendingRevision: r.pendingRevision ?? null,
  };
}

/** The structured body with defaults for rows written before it existed. */
function structuredJson(
  r: Pick<Initiative, "sections" | "milestones" | "links" | "raiseBody">,
) {
  const t = pickText({ ...r, title: "", summary: "", details: "" });
  return {
    sections: t.sections,
    milestones: t.milestones,
    links: t.links,
    ...(t.raiseBody ? { raiseBody: t.raiseBody } : {}),
    structured: isStructured(t),
  };
}

/** History entry: who wrote it and when, without the text. */
export function revisionMeta(
  v: Pick<
    Revision,
    | "n"
    | "author"
    | "source"
    | "archived"
    | "state"
    | "reviewedBy"
    | "reviewedAt"
    | "note"
    | "createdAt"
  >,
) {
  return {
    n: v.n,
    author: v.author,
    source: v.source,
    archived: v.archived,
    state: v.state ?? "live",
    ...(v.reviewedAt ? { reviewedBy: v.reviewedBy ?? "", reviewedAt: v.reviewedAt } : {}),
    ...(v.note ? { note: v.note } : {}),
    createdAt: v.createdAt,
  };
}

export function revisionJson(v: Revision) {
  return {
    ...revisionMeta(v),
    title: v.title,
    summary: v.summary,
    details: v.details,
    ...structuredJson(v),
    /** null on a revision written before categories were recorded. */
    categories: v.categories ? categoriesOf(v) : null,
    /** The goal this edit sets; null when it leaves the goal alone. */
    goalUsd: v.goalUsd ?? null,
  };
}

/** For the admins and the proposer: the private fields, and the number of
 * the proposer's edit waiting for review. */
export function adminInitiative(r: Initiative, privateFields: boolean) {
  return {
    ...publicInitiative(r),
    ...(privateFields ? { contact: r.contact, funders: r.funders } : {}),
    affiliations: r.affiliations ?? [],
    /** With the marks whose milestone an edit renamed. */
    completed: r.completed ?? [],
    pendingRevision: r.pendingRevision ?? null,
  };
}

/** What the proposer sees of their own row: the public shape plus the two
 * private fields they wrote themselves. */
export const proposerInitiative = (r: Initiative) => adminInitiative(r, true);

/** The public pledge: the logo only from PLEDGE_LOGO_MIN_USD up (shownLogoCid). */
export function pledgeJson(config: Config, p: Pledge) {
  return {
    id: p.id,
    company: p.company,
    amountUsd: p.amountUsd,
    status: p.status,
    note: p.note,
    url: p.url,
    logoUrl: ipfsUrl(config, shownLogoCid(p)),
    createdAt: p.createdAt,
  };
}

/** For the admins: the saved logo whatever the amount, so they can see and replace it. */
export const adminPledgeJson = (config: Config, p: Pledge) => ({
  ...pledgeJson(config, p),
  logoUrl: ipfsUrl(config, p.logoCid),
});

/** Token quantity from the raw on-chain amount. */
export function tokenQty(
  d: Donation,
  decimalsOf: (sym: string) => number | undefined,
): number {
  const dec = d.tokenSymbol === "ETH" ? 18 : decimalsOf(d.tokenSymbol);
  if (dec === undefined) return d.amountUsd;
  try {
    return Number(BigInt(d.amountRaw)) / 10 ** dec;
  } catch {
    return d.amountUsd;
  }
}

export function donationJson(
  d: Donation,
  decimalsOf: (sym: string) => number | undefined,
) {
  return {
    txHash: d.txHash,
    tokenSymbol: d.tokenSymbol,
    tokenAddress: d.tokenAddress,
    amount: tokenQty(d, decimalsOf),
    amountRaw: d.amountRaw,
    amountUsd: d.amountUsd,
    donor: d.donor,
    status: d.status,
    detail: donationDetail(d.detail),
    source: d.source,
    createdAt: d.createdAt,
    confirmedAt: d.confirmedAt,
  };
}

/** The initiative's swaps for its page: one entry per swap, a TWAP's parts together. */
export function swapsJson(
  rows: Donation[],
  decimalsOf: (sym: string) => number | undefined,
) {
  const known = new Map(
    Object.entries(TOKENS).map(([sym, [address, dec]]) => [address.toLowerCase(), { sym, dec }]),
  );
  known.set("native", { sym: "ETH", dec: 18 });
  return groupSwaps(rows.flatMap((d) => d.swap ? [{ ...d, swap: d.swap }] : [])).map((g) => {
    const sold = known.get(g[0].swap.soldToken.toLowerCase());
    const qty = (raw: bigint) => Number(raw) / 10 ** sold!.dec;
    const raws = g.map((d) => BigInt(d.swap.soldRaw || "0"));
    return {
      /** Null when what was sold is unknown. */
      soldToken: sold?.sym ?? null,
      sold: sold ? qty(raws.reduce((a, b) => a + b, 0n)) : null,
      token: g[0].tokenSymbol,
      amount: g.reduce((n, d) => n + tokenQty(d, decimalsOf), 0),
      parts: g.map((d, i) => ({
        txHash: d.txHash,
        at: d.confirmedAt ?? d.createdAt,
        sold: sold ? qty(raws[i]) : null,
        amount: tokenQty(d, decimalsOf),
      })),
    };
  });
}

export type CommentJson = Record<string, unknown>;

/**
 * `live` holds the roles decided at view time (team, proposer, badge); they
 * replace any such tag an older comment still carries. The two that rank
 * highest in ROLE_ORDER go out.
 */
export function commentJson(
  c: Comment,
  live: string[] = [],
  myVotes?: Record<string, number>,
  replies?: CommentJson[],
): CommentJson {
  const out: CommentJson = {
    id: c.id,
    type: c.type,
    topic: c.topic,
    body: c.body,
    displayName: c.displayName,
    address: c.address,
    roles: [...live, ...c.roles.filter((r) => !LIVE_ROLES.has(r))]
      .sort((a, b) => ROLE_ORDER.indexOf(a) - ROLE_ORDER.indexOf(b)).slice(0, 2),
    answered: c.answered,
    reviewed: c.reviewed,
    accepted: c.accepted,
    featured: c.featured,
    featuredAt: c.featuredAt,
    votes: c.votes,
    ...(c.feedback ? { feedback: true } : {}),
    createdAt: c.createdAt,
  };
  if (myVotes) out.myvote = myVotes[c.id] ?? 0;
  if (replies) out.replies = replies;
  return out;
}

export function adminCommentJson(
  c: Comment,
  live: string[],
  initiative?: Pick<Initiative, "slug" | "rootPath" | "title"> | null,
) {
  return {
    ...commentJson(c, live),
    initiativeId: c.rfpId,
    parentId: c.parentId,
    status: c.status,
    email: c.email,
    reports: c.reports,
    aiSummary: c.aiSummary,
    aiScreen: c.aiScreen ?? null,
    initiative: initiative
      ? { slug: initiative.slug, ...rootPathJson(initiative), title: initiative.title }
      : null,
  };
}
