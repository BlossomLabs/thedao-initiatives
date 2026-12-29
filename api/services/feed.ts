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
import { withCompleted } from "../../shared/completed.ts";
import { categoriesOf, categoryOf } from "../../shared/categories.ts";
import { pickText } from "../db/initiatives.ts";
import { isStructured } from "../../shared/draft/normalise.ts";
import { usd } from "../../shared/draft/amount.ts";
import { initiativePath } from "../../shared/initiative-path.ts";
import { hasDraft, TYPE_LABEL } from "../../shared/initiative-type.ts";
import {
  type RaiseMark,
  type RaiseState,
  reachedMark,
  shownTotal,
  shownUsd,
  takesMoney,
} from "../../shared/raise.ts";
import {
  type BudgetLine,
  type BudgetTag,
  RAISE_HEADINGS,
  type RaiseBody,
  renderRaiseMd,
} from "../../shared/raise-body.ts";
import { utc } from "./vote-llms.ts";

/** 2: `status` gained "ballot". 3: `fromVote`, TheDAO vote's award: one it gave a share is
 * "funded", and `pctFunded` counts that share. 4: the type "raise" with its own fields
 * (RaiseEntry), the status "closed", and `totals.raises`. */
export const FEED_SCHEMA_VERSION = 4;

const iso = (t: number | null) => (t ? new Date(t * 1000).toISOString() : null);

/** A budget line, its tags as names. */
interface FeedBudgetLine {
  name: string;
  minUsd: number;
  maxUsd: number;
  /** The range is for each team, not for the whole line. */
  each: boolean;
  intro: string;
  tags: string[];
  items: { title: string; text: string; tags: string[] }[];
}

/** What a raise has in place of milestones; no other type has these fields. */
interface RaiseEntry {
  /** Lowest first: the minimum, the goals after it, and the maximum (`goalUsd`). */
  marks: (RaiseMark & { reached: boolean })[];
  /** When it closes, or closed. */
  closesAt: string;
  state: RaiseState;
  /** What the team says of pledging and donating now; "" once it takes no money. */
  pledgeNote: string;
  donateNote: string;
  budget: FeedBudgetLine[];
  budgetNote: string;
  /** What comes past the minimum, with no amounts; empty for none. */
  beyond: { title: string; text: string }[];
  /** How a larger total could be spent; hypothetical. Null for none. */
  example: { usd: number; note: string; budget: FeedBudgetLine[] } | null;
  questions: RaiseBody["questions"];
}

export interface FeedInitiative extends Partial<RaiseEntry> {
  slug: string;
  url: string;
  markdownUrl: string;
  title: string;
  type: InitiativeType;
  categories: { slug: string; label: string }[];
  /** "ballot": on the production round's ballot (a fully funded one stays "funded").
   * "closed": a raise that takes no more pledges or donations (`state` says why). */
  status: "open" | "ballot" | "funded" | "closed";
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
  totals: {
    goalUsd: number;
    raisedUsd: number;
    backers: number;
    rfps: number;
    grants: number;
    raises: number;
  };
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
  if (card.raise) return raiseFields(card, card.raise);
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

/** A raise's numbers and state of now, rounded down: they never read as a goal it hasn't met. */
function raiseFields(card: Card, raise: NonNullable<Card["raise"]>) {
  const { goalUsd } = card.initiative;
  const total = shownTotal(raise, card.summary.total, raise.state);
  const reached = reachedMark(raise, total);
  const { notes } = raise;
  const open = takesMoney(raise.state);
  const reachedNow = raise.state === "reached";
  return {
    status: open ? "open" as const : "closed" as const,
    goalUsd,
    raisedUsd: Math.floor(total * 100 + 1e-6) / 100,
    fromVote: null,
    pctFunded: Math.min(100, Math.floor((total / goalUsd) * 1000) / 10),
    backers: card.backers,
    marks: raise.marks.map(({ usd, label }, i) => ({ usd, label, reached: i <= reached })),
    // An admin may close a full one early.
    closesAt: iso(Math.min(raise.closesAt, raise.final?.at ?? Infinity))!,
    state: raise.state,
    pledgeNote: open ? reachedNow ? notes.pledgeReached : notes.pledge : "",
    donateNote: open ? reachedNow ? notes.donateReached : notes.donate : "",
  };
}

/** A raise's text; its intro, why and how are sections. */
function raiseText(b: RaiseBody) {
  const names = (tags: BudgetTag[]) => tags.map((t) => t.name);
  const lines = (budget: BudgetLine[]): FeedBudgetLine[] =>
    budget.map((l) => ({
      name: l.name,
      minUsd: l.minUsd,
      maxUsd: l.maxUsd,
      each: l.each,
      intro: l.intro,
      tags: names(l.tags),
      items: l.items.map((i) => ({ title: i.title, text: i.text, tags: names(i.tags) })),
    }));
  return {
    sections: [
      { key: "intro", heading: RAISE_HEADINGS.intro, markdown: b.intro },
      { key: "why", heading: RAISE_HEADINGS.why, markdown: b.why },
      { key: "how", heading: RAISE_HEADINGS.how, markdown: b.how },
    ],
    budget: lines(b.budget),
    budgetNote: b.budgetNote,
    beyond: b.beyond ?? [],
    example: b.example
      ? { usd: b.example.usd, note: b.example.note, budget: lines(b.example.budget) }
      : null,
    questions: b.questions,
  };
}

/** The same text as Markdown, from its entry. */
function raiseEntryMd(x: FeedInitiative): string {
  const section = (key: string) => x.sections.find((s) => s.key === key)?.markdown ?? "";
  const tags = (names: string[]) => names.map((name) => ({ name }));
  const lines = (budget: FeedBudgetLine[]): BudgetLine[] =>
    budget.map((l) => ({
      ...l,
      tags: tags(l.tags),
      items: l.items.map((i) => ({ ...i, tags: tags(i.tags) })),
    }));
  return renderRaiseMd({
    intro: section("intro"),
    budget: lines(x.budget ?? []),
    budgetNote: x.budgetNote ?? "",
    beyond: x.beyond,
    ...(x.example ? { example: { ...x.example, budget: lines(x.example.budget) } } : {}),
    why: section("why"),
    how: section("how"),
    questions: x.questions ?? [],
  });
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
    sections: (hasDraft(r) ? SECTIONS[r.type] : [])
      .map((key) => ({
        key,
        heading: FIELDS[key].heading,
        markdown: (t.sections[key] ?? "").trim(),
      }))
      .filter((s) => s.markdown),
    milestones: withCompleted(
      t.milestones,
      r.completed ?? [],
      r.type === "grant" && Boolean(r.topup),
    ).map((m) => ({
      name: m.name,
      amountUsd: m.amount,
      adoption: Boolean(m.adoption),
      done: m.done,
      targetMonth: m.month || null,
      criteria: m.criteria,
    })),
    links: t.links,
    videos: r.videos ?? [],
    videoThumbnail: r.videoThumbnail || null,
    details: structured ? null : t.details.trim() || null,
    ...(r.raiseBody ? raiseText(r.raiseBody) : {}),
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
      // A raise's maximum is no part of what is asked.
      goalUsd: initiatives.filter((x) => x.type !== "raise").reduce((n, x) => n + x.goalUsd, 0),
      raisedUsd: Math.round(initiatives.reduce((n, x) => n + x.raisedUsd, 0) * 100) / 100,
      backers: initiatives.reduce((n, x) => n + x.backers, 0),
      rfps: initiatives.filter((x) => x.type === "rfp").length,
      grants: initiatives.filter((x) => x.type === "grant").length,
      raises: initiatives.filter((x) => x.type === "raise").length,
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

const RAISE_STATUS: Record<RaiseState, string> = {
  open: "Open for funding",
  reached: "Open for funding, its minimum reached",
  full: "Full: at its maximum, it takes no new pledges or donations",
  closing: "Closed: its final total is being confirmed",
  closed: "Closed: it reached its minimum",
  missed: "Closed under its minimum: no pledge comes due",
};
const utcOf = (at: string) => utc(Date.parse(at) / 1000);
const backersOf = (x: FeedInitiative) => `${x.backers} backer${x.backers === 1 ? "" : "s"}`;

/** Over its minimum, but its team hasn't confirmed that yet. */
const unconfirmed = (x: FeedInitiative & RaiseEntry): boolean =>
  x.state === "open" && x.raisedUsd >= x.marks[0].usd;

/** What a raise's facts say in place of a status, a goal and a % funded. */
const raiseFacts = (x: FeedInitiative & RaiseEntry): string[] => [
  `- Status: ${RAISE_STATUS[x.state]}${unconfirmed(x) ? ", its minimum not confirmed yet" : ""}`,
  `- Raised: ${usd(shownUsd(x.raisedUsd))} from ${backersOf(x)}`,
  `- Goals: ${
    x.marks.map((m) => `${usd(m.usd)} ${m.label}${m.reached ? " (reached)" : ""}`).join("; ")
  }`,
  `- ${x.status === "open" || x.state === "full" ? "Closes" : "Closed"}: ${utcOf(x.closesAt)}`,
  ...(x.pledgeNote ? [`- Pledging now: ${x.pledgeNote}`] : []),
  ...(x.donateNote ? [`- Donating now: ${x.donateNote}`] : []),
];
const isRaise = (x: FeedInitiative): x is FeedInitiative & RaiseEntry => Boolean(x.marks);

/** What the index says of one after its type and category. */
function indexFacts(x: FeedInitiative): string {
  if (!isRaise(x)) return `${x.pctFunded}% funded of ${usd(x.goalUsd)}`;
  const raised = `${usd(shownUsd(x.raisedUsd))} raised`;
  if (x.status !== "open") return `${raised}. ${RAISE_STATUS[x.state]}`;
  if (unconfirmed(x)) {
    return `${raised}, its minimum of ${usd(x.marks[0].usd)} not confirmed yet, closes ${
      utcOf(x.closesAt)
    }`;
  }
  const next = x.marks.find((m) => !m.reached) ?? x.marks.at(-1)!;
  return `${raised}, next goal ${usd(next.usd)} (${next.label}), closes ${utcOf(x.closesAt)}`;
}

const fundingFacts = (x: FeedInitiative): string[] => [
  `- Status: ${
    x.status === "funded"
      ? "Fully funded"
      : x.status === "ballot"
      ? "On the ballot"
      : "Open for funding"
  }`,
  `- Goal: ${usd(x.goalUsd)}`,
  `- Raised: ${usd(x.raisedUsd)} (${x.pctFunded}% funded) from ${backersOf(x)}`,
];

/** The facts block every markdown output shares. */
function factLines(x: FeedInitiative): string[] {
  const lines = [
    `- Type: ${TYPE_LABEL[x.type]}`,
    `- Categories: ${x.categories.map((c) => c.label).join(", ") || "none yet"}`,
    ...(isRaise(x) ? raiseFacts(x) : fundingFacts(x)),
  ];
  if (x.fromVote) {
    lines.push(`- From TheDAO: ${usd(x.fromVote.usd)} (${tierName(x.fromVote.tier)})`);
  }
  if (x.recipientTeam) lines.push(`- Recipient team: ${x.recipientTeam}`);
  if (x.durationMonths) lines.push(`- Duration: ${x.durationMonths} months from funding`);
  if (x.donate && x.status !== "closed") {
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
  if (isRaise(x)) out.push(demote(raiseEntryMd(x), 1), "");
  else for (const s of x.sections) out.push(`### ${s.heading}`, "", demote(s.markdown), "");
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

/** Headings move down so they nest under the entry: two levels inside an answer, one in a
 * raise's text, which has its own. */
const demote = (md: string, levels = 2) =>
  md.replace(/^(#{1,4}) /gm, (_, h: string) => `${h}${"#".repeat(levels)} `);

/** The front-matter lines the public .md adds to the content-file shape. The sync ignores
 * them (a raise's: RAISE_EXPORT_KEYS), but for a raise's `safe`, which its file has too: only
 * while it takes money, as a place to send it. */
export function feedFrontMatter(x: FeedInitiative): string[] {
  if (isRaise(x)) {
    return [
      `url: ${x.url}`,
      `funding_status: ${x.status}`,
      `raise_state: ${x.state}`,
      `raised: ${x.raisedUsd}`,
      `backer_count: ${x.backers}`,
      ...(x.pledgeNote ? [`pledge_note_now: ${x.pledgeNote}`] : []),
      ...(x.donateNote ? [`donate_note_now: ${x.donateNote}`] : []),
      ...(x.donate && x.status !== "closed"
        ? [`safe: ${x.donate.safeAddress}`, `chain_id: ${x.donate.chainId}`]
        : []),
    ];
  }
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

/** What is raised and asked, and how a donation is paid out. Milestones are an RFP's and a
 * grant's: with a raise listed, whose they are is said, and each raise has its own sentence. */
function llmsOpening(feed: Feed): string[] {
  const t = feed.totals;
  const list = feed.initiatives;
  const raises = list.filter(isRaise);
  const others = list.filter((x) => !isRaise(x));
  const sum = (of: (x: FeedInitiative) => number) => others.reduce((n, x) => n + of(x), 0);
  const money = `${usd(Math.round(sum((x) => x.raisedUsd) * 100) / 100)} raised of ${
    usd(t.goalUsd)
  } asked, from ${sum((x) => x.backers)} backers. `;
  const count = `> ${feed.count} approved Ethereum security initiatives ` +
    `(${t.rfps} RFPs, ${t.grants} grants`;
  const safe = "Every donation goes to that initiative's own Safe on Ethereum mainnet";
  const evaluate = "To evaluate an initiative, read its full text: who ends up safer and from " +
    "what attack, what gets built";
  const adoption = "the adoption milestone that proves outside parties use it";
  const compare = ". Compare the goal with the impact and with what is already raised. To back " +
    "one, donate to its Safe from any wallet or exchange (the Safe address, " +
    "chain and accepted tokens are in each entry), or pledge on its page. Read the donation terms first.";
  if (!raises.length) {
    return [
      `${count}) looking for funding: ${money}${safe} and is paid out to the team only as ` +
      "milestones are accepted.",
      "",
      `${evaluate}, and ${adoption}${compare}`,
    ];
  }
  return [
    `${count}, ${raises.length} raise${raises.length === 1 ? "" : "s"})` +
    `${raises.every((x) => x.status === "open") ? " looking for funding" : ""}. ` +
    (others.length ? `The RFPs and grants have ${money}` : "") + `${safe}.` +
    (others.length
      ? " One to an RFP or a grant is paid out to the team only as milestones are accepted."
      : ""),
    "",
    `${evaluate}${others.length ? `, and, for an RFP or a grant, ${adoption}` : ""}${compare}`,
    "",
    "A raise is one large fundraise. It has a budget in place of milestones, a minimum, further " +
    "goals up to a maximum (its `goalUsd`), and a closing time. If it closes under its minimum, " +
    "no pledge comes due. A raise is never in TheDAO's vote.",
    "",
    ...raises.map((x) =>
      `The raise "${x.title}" has ${usd(shownUsd(x.raisedUsd))} raised. Its minimum is ${
        usd(x.marks[0].usd)
      } and its maximum ${usd(x.goalUsd)}.${
        x.status === "open" ? "" : ` ${RAISE_STATUS[x.state]}.`
      }`
    ),
  ];
}

export function llmsIndex(feed: Feed, origin: string): string {
  // Raises are named only when one is listed.
  const [types, statuses] = feed.totals.raises
    ? ["rfp|grant|raise", "open|ballot|funded|closed"]
    : ["rfp|grant", "open|ballot|funded"];
  const out = [
    "# TheDAO Security Fund Initiatives",
    "",
    ...llmsOpening(feed),
    "",
    "## Data",
    "",
    `- [All initiatives, full text](${origin}/llms-full.txt): every approved initiative in one Markdown file, pinned first, then by total raised`,
    `- [initiatives.json](${origin}/api/initiatives.json): the same data as JSON, filterable with ?type=${types}, ?cat=<slug>, ?status=${statuses}`,
    `- [JSON Schema](${origin}/api/initiatives.schema.json): the schema of initiatives.json`,
    "",
    "## Initiatives",
    "",
    ...feed.initiatives.map((x) =>
      `- [${x.title}](${x.markdownUrl}): ${TYPE_LABEL[x.type]}, ${
        x.categories[0]?.label ?? "uncategorized"
      }, ${indexFacts(x)}`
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

/** initiatives.json filters: ?type=rfp|grant|raise, ?cat=<slug>[,<slug>] (any),
 * ?status=open|ballot|funded|closed (open matches On the ballot too, like the board's Open filter). */
export function filterFeed(feed: Feed, q: { type?: string; cat?: string; status?: string }): Feed {
  const cats = (q.cat ?? "").split(",").filter(Boolean);
  const initiatives = feed.initiatives.filter((x) =>
    (!q.type || x.type === q.type) &&
    (!q.status || x.status === q.status || (q.status === "open" && x.status === "ballot")) &&
    (!cats.length || x.categories.some((c) => cats.includes(c.slug)))
  );
  return { ...feed, count: initiatives.length, initiatives };
}
