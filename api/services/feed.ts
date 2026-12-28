/**
 * The public, agent-readable view of the board: one builder, one field
 * allowlist, every output (llms.txt, llms-full.txt, initiatives.json, the
 * .md front matter) rendered from it. Approved initiatives only; no
 * revisions, comments, contacts, funder leads, donor wallets or admin fields.
 */
import type { Deps } from "../middleware/context.ts";
import type { Initiative, InitiativeType, Pledge } from "../db/types.ts";
import { type Card, pctOf } from "../routes/board.ts";
import { type Tier, tierName } from "../../shared/vote/ballot.ts";
import { CHAIN_ID, COUNTED_ONLY, NATIVE_ETH, TOKENS } from "../config.ts";
import { FIELDS, milestonesToMd, SECTIONS } from "../../shared/draft/mod.ts";
import { categoriesOf, categoryOf } from "../../shared/categories.ts";
import { pickText } from "../db/initiatives.ts";
import { isStructured } from "../../shared/draft/normalise.ts";
import { usd } from "../../shared/draft/amount.ts";
import { initiativePath } from "../../shared/initiative-path.ts";
import { TYPE_LABEL } from "../../shared/initiative-type.ts";

/** 2: `status` gained "ballot". 3: `fromVote`, TheDAO vote's award: one it gave a share is
 * "funded", and `pctFunded` counts that share. */
export const FEED_SCHEMA_VERSION = 3;

const iso = (t: number | null) => (t ? new Date(t * 1000).toISOString() : null);

export interface FeedInitiative {
  slug: string;
  url: string;
  markdownUrl: string;
  title: string;
  type: InitiativeType;
  categories: { slug: string; label: string }[];
  /** "ballot": on the production round's ballot (a fully funded one stays "funded"). */
  status: "open" | "ballot" | "funded";
  summary: string;
  goalUsd: number;
  raisedUsd: number;
  /** What TheDAO's closed vote gave it, and in which tier; null when it gave nothing. */
  fromVote: { tier: Tier; usd: number } | null;
  /** Raised plus the vote's share, of the goal. */
  pctFunded: number;
  backers: number;
  recipientTeam: string | null;
  recipientUrl: string | null;
  durationMonths: number | null;
  approvedAt: string | null;
  createdAt: string | null;
  donate: {
    safeAddress: string;
    chainId: number;
    chain: string;
    tokens: { symbol: string; address: string | null; decimals: number }[];
    enabled: boolean;
  } | null;
  pledges: { company: string; amountUsd: number; status: "pledged" | "received" }[];
  /** Markdown, one entry per section in page order. */
  sections: { key: string; heading: string; markdown: string }[];
  milestones: {
    name: string;
    amountUsd: number;
    adoption: boolean;
    done: boolean;
    targetMonth: string | null;
    criteria: string[];
  }[];
  links: string[];
  /** On IPFS. Absent from a feed cached before they existed. */
  videos?: { label: string; cid: string }[];
  videoThumbnail?: string | null;
  /** Legacy rows keep one markdown body instead of sections. */
  details: string | null;
}

export interface Feed {
  schemaVersion: number;
  generatedAt: string;
  count: number;
  totals: { goalUsd: number; raisedUsd: number; backers: number; rfps: number; grants: number };
  initiatives: FeedInitiative[];
}

const TOKEN_LIST = [
  ...(NATIVE_ETH ? [{ symbol: "ETH", address: null, decimals: 18 }] : []),
  ...Object.entries(TOKENS).filter(([symbol]) => !COUNTED_ONLY.has(symbol))
    .map(([symbol, [address, decimals]]) => ({ symbol, address, decimals })),
];

/** What a feed entry takes from its board card: it moves with prices and donations, so a
 * stored feed takes it from the board at every read (liveFeed). */
export function liveFields(card: Card) {
  const award = card.voteAward
    ? { tier: card.voteAward.tier, usd: Number(BigInt(card.voteAward.micro) / 10_000n) / 100 }
    : null;
  const status: FeedInitiative["status"] = (card.funded || award) && !card.voteAward?.missing
    ? "funded"
    : card.vote === "ballot"
    ? "ballot"
    : "open";
  return {
    status,
    goalUsd: card.initiative.goalUsd,
    raisedUsd: Math.round(card.summary.total * 100) / 100,
    fromVote: award,
    pctFunded: award ? pctOf(card.summary.total + award.usd, card.initiative.goalUsd) : card.pct,
    backers: card.backers,
  };
}

export function feedInitiative(
  origin: string,
  r: Initiative,
  card: Card,
  pledges: Pick<Pledge, "company" | "amountUsd" | "status">[],
): FeedInitiative {
  const t = pickText(r);
  const structured = isStructured(t);
  return {
    slug: r.slug,
    url: origin + initiativePath(r),
    markdownUrl: `${origin}/initiative/${r.slug}.md`,
    title: r.title,
    type: r.type,
    categories: categoriesOf(r).map((s) => ({ slug: s, label: categoryOf(s)!.label })),
    summary: r.summary,
    ...liveFields(card),
    recipientTeam: r.type === "grant" && r.recipientTeam ? r.recipientTeam : null,
    recipientUrl: r.type === "grant" && r.recipientUrl ? r.recipientUrl : null,
    durationMonths: r.durationMonths ?? null,
    approvedAt: iso(r.approvedAt),
    createdAt: iso(r.createdAt),
    donate: r.safeAddress
      ? {
        safeAddress: r.safeAddress,
        chainId: CHAIN_ID,
        chain: "Ethereum mainnet",
        tokens: TOKEN_LIST,
        enabled: card.donationsEnabled,
      }
      : null,
    pledges: pledges
      .filter((p) => p.company && (p.status === "pledged" || p.status === "received"))
      .map((p) => ({
        company: p.company,
        amountUsd: p.amountUsd,
        status: p.status as "pledged" | "received",
      })),
    sections: (r.type === "raise" ? [] : SECTIONS[r.type])
      .map((key) => ({
        key,
        heading: FIELDS[key].heading,
        markdown: (t.sections[key] ?? "").trim(),
      }))
      .filter((s) => s.markdown),
    milestones: t.milestones.map((m) => ({
      name: m.name,
      amountUsd: m.amount,
      adoption: Boolean(m.adoption),
      done: Boolean(m.done),
      targetMonth: m.month || null,
      criteria: m.criteria,
    })),
    links: t.links,
    videos: r.videos ?? [],
    videoThumbnail: r.videoThumbnail || null,
    details: structured ? null : t.details.trim() || null,
  };
}

/** The feed from the board's cards (already in board order: pinned first, then total raised). */
export async function buildFeed(
  deps: Pick<Deps, "db" | "now">,
  origin: string,
  cards: Card[],
): Promise<Feed> {
  // The full rows for the text; the pledges from the card summaries (#63), which
  // keep every pledge not withdrawn, largest first, in a few batched reads.
  const [approved, summaries] = await Promise.all([
    deps.db.initiatives.list(["approved"]),
    deps.db.cards.summaries(cards.map((c) => c.initiative.id)),
  ]);
  const byId = new Map(approved.map((r) => [r.id, r]));
  const initiatives = cards.flatMap((card, i) => {
    const r = byId.get(card.initiative.id);
    return r ? [feedInitiative(origin, r, card, summaries[i].pledges)] : [];
  });
  return feedOf(initiatives, deps.now());
}

function feedOf(initiatives: FeedInitiative[], now: number): Feed {
  return {
    schemaVersion: FEED_SCHEMA_VERSION,
    generatedAt: new Date(now * 1000).toISOString(),
    count: initiatives.length,
    totals: {
      goalUsd: initiatives.reduce((n, x) => n + x.goalUsd, 0),
      raisedUsd: Math.round(initiatives.reduce((n, x) => n + x.raisedUsd, 0) * 100) / 100,
      backers: initiatives.reduce((n, x) => n + x.backers, 0),
      rfps: initiatives.filter((x) => x.type === "rfp").length,
      grants: initiatives.filter((x) => x.type === "grant").length,
    },
    initiatives,
  };
}

/** A stored feed with the board's numbers, order and donation switch of now; null when a
 * card has no entry in it (built before that initiative was approved): build it again. */
export function liveFeed(base: Feed, cards: Card[], now: number): Feed | null {
  const bySlug = new Map(base.initiatives.map((x) => [x.slug, x]));
  const initiatives: FeedInitiative[] = [];
  for (const card of cards) {
    const x = bySlug.get(card.initiative.slug);
    if (!x) return null;
    initiatives.push({
      ...x,
      ...liveFields(card),
      donate: x.donate && { ...x.donate, enabled: card.donationsEnabled },
    });
  }
  return feedOf(initiatives, now);
}

/** The facts block every markdown output shares. */
function factLines(x: FeedInitiative): string[] {
  const lines = [
    `- Type: ${TYPE_LABEL[x.type]}`,
    `- Categories: ${x.categories.map((c) => c.label).join(", ") || "none yet"}`,
    `- Status: ${
      x.status === "funded"
        ? "Fully funded"
        : x.status === "ballot"
        ? "On the ballot"
        : "Open for funding"
    }`,
    `- Goal: ${usd(x.goalUsd)}`,
    `- Raised: ${usd(x.raisedUsd)} (${x.pctFunded}% funded) from ${x.backers} backer${
      x.backers === 1 ? "" : "s"
    }`,
  ];
  if (x.fromVote) {
    lines.push(`- From TheDAO: ${usd(x.fromVote.usd)} (${tierName(x.fromVote.tier)})`);
  }
  if (x.recipientTeam) lines.push(`- Recipient team: ${x.recipientTeam}`);
  if (x.durationMonths) lines.push(`- Duration: ${x.durationMonths} months from funding`);
  if (x.donate) {
    lines.push(
      `- Donate: Safe ${x.donate.safeAddress} on ${x.donate.chain} (chain ${x.donate.chainId}), ` +
        `tokens ${x.donate.tokens.map((t) => t.symbol).join(", ")}`,
    );
  }
  if (x.pledges.length) {
    lines.push(
      `- Pledged by: ${
        x.pledges.map((p) =>
          `${p.company} (${usd(p.amountUsd)}${p.status === "received" ? ", received" : ""})`
        )
          .join("; ")
      }`,
    );
  }
  lines.push(`- Page: ${x.url}`);
  return lines;
}

/** One initiative for llms-full.txt: `## Title`, the facts, then its text one level down. */
export function entryMarkdown(x: FeedInitiative): string {
  const out = [`## ${x.title}`, "", ...factLines(x), "", x.summary.trim(), ""];
  for (const s of x.sections) out.push(`### ${s.heading}`, "", demote(s.markdown), "");
  if (x.details) out.push(demote(x.details), "");
  if (x.milestones.length) {
    out.push(
      "### Milestones",
      "",
      milestonesToMd(x.milestones.map((m) => ({
        name: m.name,
        amount: m.amountUsd,
        adoption: m.adoption,
        done: m.done,
        link: "",
        month: m.targetMonth ?? "",
        criteria: m.criteria,
      }))).replace(/^### /gm, "#### "),
      "",
    );
  }
  if (x.links.length) out.push("### Links", "", ...x.links.map((l) => `- ${l}`), "");
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/** Headings inside an answer move down two levels so they nest under the entry. */
const demote = (md: string) => md.replace(/^(#{1,4}) /gm, (_, h: string) => `${h}## `);

/** The front-matter lines the public .md adds to the content-file shape (ignored by the sync). */
export function feedFrontMatter(x: FeedInitiative): string[] {
  const lines = [
    `url: ${x.url}`,
    `categories: ${x.categories.map((c) => c.slug).join(", ")}`,
    `funding_status: ${x.status}`,
    `raised: ${x.raisedUsd}`,
    ...(x.fromVote ? [`from_vote: ${x.fromVote.usd}`, `vote_tier: ${x.fromVote.tier}`] : []),
    `funded_pct: ${x.pctFunded}`,
    `backer_count: ${x.backers}`,
  ];
  if (x.donate) lines.push(`safe: ${x.donate.safeAddress}`, `chain_id: ${x.donate.chainId}`);
  return lines;
}

export function llmsIndex(feed: Feed, origin: string): string {
  const t = feed.totals;
  const out = [
    "# TheDAO Security Fund Initiatives",
    "",
    `> ${feed.count} approved Ethereum security initiatives (${t.rfps} RFPs, ${t.grants} grants) ` +
    `looking for funding: ${usd(t.raisedUsd)} raised of ${
      usd(t.goalUsd)
    } asked, from ${t.backers} backers. ` +
    "Every donation goes to that initiative's own Safe on Ethereum mainnet and is paid out to the team only as milestones are accepted.",
    "",
    "To evaluate an initiative, read its full text: who ends up safer and from what attack, what gets built, " +
    "and the adoption milestone that proves outside parties use it. Compare the goal with the impact and " +
    "with what is already raised. To back one, donate to its Safe from any wallet or exchange (the Safe address, " +
    "chain and accepted tokens are in each entry), or pledge on its page. Read the donation terms first.",
    "",
    "## Data",
    "",
    `- [All initiatives, full text](${origin}/llms-full.txt): every approved initiative in one Markdown file, pinned first, then by total raised`,
    `- [initiatives.json](${origin}/api/initiatives.json): the same data as JSON, filterable with ?type=rfp|grant, ?cat=<slug>, ?status=open|ballot|funded`,
    `- [JSON Schema](${origin}/api/initiatives.schema.json): the schema of initiatives.json`,
    "",
    "## Initiatives",
    "",
    ...feed.initiatives.map((x) =>
      `- [${x.title}](${x.markdownUrl}): ${TYPE_LABEL[x.type]}, ${
        x.categories[0]?.label ?? "uncategorized"
      }, ${x.pctFunded}% funded of ${usd(x.goalUsd)}`
    ),
    "",
    "## Support",
    "",
    `- [The board](${origin}/): donate or pledge from any initiative's page`,
    `- [Donation terms](${origin}/donation-terms): what a donation is and how unspent funds are handled`,
    `- [The vote](${origin}/vote/llms.txt): while a vote runs, its tiers now, deadlines and quiet ending, and what donating or pledging to an initiative would move`,
    `- [The ballots](${origin}/vote/ballots.txt): while a vote runs, every ballot by badge and each initiative's S-Tier, A-Tier and B-Tier counts`,
    `- [The vote's history](${origin}/api/vote/changes?all=true): JSON, oldest first: every change to TheDAO's ballot, and every pledge, donation and goal change in the vote (amounts in millionths of a dollar); add &slug=<slug> for one initiative, &after=<next> for the next page`,
    "",
    "## Rules",
    "",
    `- [Drafting guide](${origin}/submit.md): the guide for proposing a new initiative, including the round rules`,
    `- [Suggest an initiative](${origin}/submit): where a finished draft is submitted`,
    "",
  ];
  return out.join("\n");
}

export function llmsFull(feed: Feed, origin: string): string {
  return [
    "# TheDAO Security Fund Initiatives: full text",
    "",
    `> ${feed.count} approved initiatives, pinned first, then by total raised, generated ${feed.generatedAt}. Index: ${origin}/llms.txt`,
    "",
    ...feed.initiatives.map(entryMarkdown),
  ].join("\n");
}

/** initiatives.json filters: ?type=rfp|grant, ?cat=<slug>[,<slug>] (any), ?status=open|ballot|funded
 * (open matches On the ballot too, like the board's Open filter). */
export function filterFeed(feed: Feed, q: { type?: string; cat?: string; status?: string }): Feed {
  const cats = (q.cat ?? "").split(",").filter(Boolean);
  const initiatives = feed.initiatives.filter((x) =>
    (!q.type || x.type === q.type) &&
    (!q.status || x.status === q.status || (q.status === "open" && x.status === "ballot")) &&
    (!cats.length || x.categories.some((c) => cats.includes(c.slug)))
  );
  return { ...feed, count: initiatives.length, initiatives };
}
