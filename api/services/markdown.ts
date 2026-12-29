/**
 * An initiative as one markdown file in the content/initiatives format: the front
 * matter the sync reads, then the body under the site's headings. What the
 * sync imports comes back out the same way, so a page can be exported,
 * edited and pushed again. A raise's file also needs `status: pending`, which only its
 * private export has, and only until it is approved: an export never publishes a raise. What
 * its page doesn't show either (the draft's banner, the Safe the file proposed) is in the
 * private export alone. No export has the pin.
 */
import type { Initiative, Pledge } from "../db/types.ts";
import { escapeBackerCell, FIELDS, milestonesToMd, SECTIONS } from "../../shared/draft/mod.ts";
import { categoriesOf } from "../../shared/categories.ts";
import { matchedCompleted } from "../../shared/completed.ts";
import { videoLines } from "../../shared/videos.ts";
import { renderRaiseMd } from "../../shared/raise-body.ts";
import { isStructured } from "../../shared/draft/normalise.ts";
import { utc } from "./vote-llms.ts";

/** A front-matter value: one line, or indented continuation lines. */
const value = (v: string) => v.replace(/\r?\n/g, " ").trim();

export interface MarkdownOptions {
  /** Admin export: status, proposer, and the private contact and funders. */
  privateFields?: boolean;
  /** Public facts for agents, as front-matter lines the content sync ignores. */
  extraFrontMatter?: string[];
}

const BEFORE = "while it is open, until its minimum is confirmed";
const AFTER = "while it is open, once its minimum is confirmed";
/** A note, and a line saying when it applies: the file has those of both times. */
const noted = (key: string, note: string, when: string): [string, string][] =>
  note ? [[key, note], [`${key}_when`, when]] : [];

/** A raise's own front matter: what its content file has in place of a goal. */
function raiseLines(r: Initiative, privateFields: boolean): string[] {
  if (!r.raise) return [];
  const { marks, closesAt, notes, draft, proposedSafe, final } = r.raise;
  const safe = r.safeAddress || proposedSafe;
  const lines: [string, string][] = [
    ["draft", privateFields ? draft : ""],
    ["safe", privateFields ? safe : ""],
    ...noted("goal_note", notes.goal, BEFORE),
    ...noted("goal_note_reached", notes.goalReached, `${AFTER}, up to its last goal`),
    ...noted("pledge_note", notes.pledge, BEFORE),
    ...noted("pledge_note_reached", notes.pledgeReached, AFTER),
    ...noted("donate_note", notes.donate, BEFORE),
    ...noted("donate_note_reached", notes.donateReached, AFTER),
  ];
  return [
    ...(r.rootPath ? [`slug: ${r.slug}`] : []),
    `categories: ${categoriesOf(r).join(", ")}`,
    "marks:",
    ...marks.map((m) => `  ${m.usd} | ${m.label}`),
    `closes: ${utc(closesAt)}`,
    // Earlier when an admin closed a full one.
    ...(final ? [`closed_at: ${utc(Math.min(closesAt, final.at))}`] : []),
    ...lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${value(v)}`),
  ];
}

export function initiativeMarkdown(
  r: Initiative,
  pledges: Pledge[],
  opts: MarkdownOptions = {},
): string {
  const fm: string[] = ["---", `title: ${value(r.title)}`, `type: ${r.type}`];
  if (opts.privateFields) {
    fm.push(`status: ${r.status}`);
    if (r.proposer) fm.push(`proposer: ${r.proposer}`);
  }
  if (r.type === "grant" && r.recipientTeam) {
    fm.push(`recipient: ${value(r.recipientTeam)}`);
    if (r.recipientUrl) fm.push(`recipient_url: ${r.recipientUrl}`);
  }
  if (r.type === "raise") fm.push(...raiseLines(r, Boolean(opts.privateFields)));
  else fm.push(`goal: ${r.goalUsd}`);
  if (r.summary.trim()) fm.push(`summary: ${value(r.summary)}`);
  if (r.discourseUrl) fm.push(`forum: ${r.discourseUrl}`);
  if (r.durationMonths) fm.push(`duration: ${r.durationMonths}`);
  if (r.type === "grant" && r.topup) {
    fm.push("topup: true");
    if (r.milestoneReviewer) fm.push(`reviewer: ${value(r.milestoneReviewer)}`);
  }
  if (r.videos?.length) fm.push("videos:", ...videoLines(r.videos).map((l) => `  ${l}`));
  if (r.videoThumbnail) fm.push(`video_thumbnail: ${r.videoThumbnail}`);
  // Here and not in the text, so a synced file never writes a mark into it. Quoted: a name
  // may hold what YAML reads as its own.
  const completed = matchedCompleted(
    r.milestones ?? [],
    r.completed ?? [],
    r.type === "grant" && Boolean(r.topup),
  ).map((c) => c.link ? `${value(c.name)} | ${c.link}` : value(c.name));
  if (completed.length) {
    fm.push("completed:", ...completed.map((l) => `  - ${JSON.stringify(l)}`));
  }
  const backers = pledges.filter((p) => p.status !== "withdrawn" && p.company);
  if (backers.length) {
    // A raise's file has no backers: its pledges are added on the site.
    fm.push(r.type === "raise" ? "pledged_by:" : "backers:");
    for (const p of backers) {
      fm.push(
        `  ${escapeBackerCell(value(p.company))} | $${p.amountUsd}${
          p.url ? ` | ${escapeBackerCell(value(p.url))}` : ""
        }`,
      );
    }
  }
  if (opts.privateFields) {
    // Never on the public file: the same two fields the admin JSON adds.
    if (r.contact.trim()) fm.push(`contact: ${value(r.contact)}`);
    if (r.funders.trim()) {
      fm.push("funders:");
      for (const line of r.funders.split(/\r?\n/)) if (line.trim()) fm.push(`  ${line.trim()}`);
    }
  }
  fm.push(...(opts.extraFrontMatter ?? []));
  fm.push("---");

  const body: string[] = [];
  if (r.type === "raise") {
    if (r.raiseBody) body.push(renderRaiseMd(r.raiseBody));
  } else if (isStructured(r)) {
    for (const key of SECTIONS[r.type]) {
      const text = (r.sections?.[key] ?? "").trim();
      if (text) body.push(`## ${FIELDS[key].heading}`, "", text, "");
    }
    if (r.milestones?.length) body.push("## Milestones", "", milestonesToMd(r.milestones), "");
    if (r.links?.length) body.push("## Links", "", ...r.links, "");
  } else if (r.details.trim()) {
    body.push(r.details.trim(), "");
  }
  return fm.join("\n") + "\n" + body.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
