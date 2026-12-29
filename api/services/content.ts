import { DatasetAbort, stageDataset } from "../db/dataset.ts";
/**
 * Content as code: an initiative is a markdown file with a small frontmatter
 * header. The filename is a permanent source key; its original proposal ID
 * survives public URL changes. Files own words and goal; admins own lifecycle.
 */
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { recordGap } from "./award-funding.ts";
import { ballotSlot } from "./ballot-lock.ts";
import { parseAffiliations } from "../../shared/affiliations.ts";
import { parseThumbnail, parseVideos, type Video } from "../../shared/videos.ts";
import { MAX_SUMMARY, MAX_TITLE } from "../config.ts";
import { parseDuration, parseGoal, validateHttpsLink } from "../lib/validate.ts";
import type { Db } from "../db/mod.ts";
import type { Initiative, InitiativeStatus, InitiativeType } from "../db/types.ts";
import { isAddress, toChecksum } from "../chain/address.ts";
import { readCategories } from "../../shared/categories.ts";
import { marksError, type Raise, RAISE_NOTE_CHARS } from "../../shared/raise.ts";
import { avoidedWords } from "../../shared/raise-words.ts";
import {
  type BudgetLine,
  type BudgetTag,
  budgetTags,
  parseRaiseBody,
  type RaiseBody,
  readUsd,
} from "../../shared/raise-body.ts";
import {
  criterionTooLong,
  type DraftType,
  FIELDS,
  letter,
  LIMITS,
  type Milestone,
  milestonesTotal,
  normaliseStructured,
  parseBackers,
  type PastedBacker,
  type SectionKey,
  SECTIONS,
  type Sections,
  splitDraft,
  type Structured,
  structuredBytes,
  TOO_LONG_MSG,
  tooLong,
  usd,
} from "../../shared/draft/mod.ts";

export interface ContentFields {
  title: string;
  summary: string;
  /** Always "" since the strict parser: content files must be structured. */
  details: string;
  sections: Sections;
  milestones: Milestone[];
  links: string[];
  goalUsd: number;
  discourseUrl: string;
  status: InitiativeStatus;
  sortRank: number | null;
  type: InitiativeType;
  durationMonths: number | null;
  recipientTeam: string;
  recipientUrl: string;
  topup: boolean;
  milestoneReviewer: string;
  /** `affiliations:`, comma-separated (vote affiliations, shared/affiliations.ts); absent when the line is. */
  affiliations?: string[];
  /** `videos:` block, one per line (shared/videos.ts); absent when the line is. */
  videos?: Video[];
  /** `video_thumbnail:`, a CID; absent when the line is. */
  videoThumbnail?: string;
  /** `backers:` block, one 'Org | $amount | https://link' per line. */
  backers: PastedBacker[];
  /** Raises only: marks, closing time, notes. */
  raise?: Raise;
  /** Raises only: the text, in place of sections and milestones. */
  raiseBody?: RaiseBody;
  /** Raises only, for the new row; other types get theirs on the site. */
  categories?: string[];
  /** Raises only: the address `slug:` asks for. */
  customSlug?: string;
}

/** Frontmatter keys whose indented continuation lines stay separate lines. */
const LINE_KEYS = new Set(["backers", "videos", "marks"]);

/**
 * The `backers:` block: an org per line, an amount each, an https link at most,
 * no org twice. The same line format the guide asks for under "Backers".
 */
export function parseContentBackers(raw: string): PastedBacker[] {
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  const out = parseBackers(lines.join("\n"));
  if (out.length !== lines.length) {
    throw new Error("backers: each line is 'Org | $amount | https://link' (link optional)");
  }
  if (out.length > LIMITS.BACKERS) throw new Error(`backers: at most ${LIMITS.BACKERS}`);
  const seen = new Set<string>();
  for (const b of out) {
    if (!b.org) throw new Error("backers: a line has no organization");
    if (b.org.length > LIMITS.BACKER_ORG) {
      throw new Error(tooLong("backers: the organization name", LIMITS.BACKER_ORG));
    }
    if (!(b.amountUsd > 0)) throw new Error(`backers: ${b.org} needs an amount`);
    const [url, err] = validateHttpsLink(b.url);
    if (err) throw new Error(`backers: ${b.org}: ${err}`);
    b.url = url!;
    if (b.logo && !LOGO_NAME_RE.test(b.logo)) {
      throw new Error(
        `backers: ${b.org}: the logo is a file name in content/initiatives/logos (png, jpg or webp), got "${b.logo}"`,
      );
    }
    const k = b.org.toLowerCase();
    if (seen.has(k)) throw new Error(`backers: ${b.org} is listed twice`);
    seen.add(k);
  }
  return out;
}

/** content/initiatives/logos/<name>: lowercase, no paths. */
export const LOGO_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,80}\.(png|jpe?g|webp)$/;

/** Looks up the pinned CID for a content logo name; null when never uploaded. */
export type LogoResolver = (name: string) => Promise<string | null>;

/**
 * The body must split cleanly into the guide's sections and milestones:
 * every section of the type, at least one milestone each with an amount and
 * a criterion, amounts summing to the goal, no other-type sections, no text
 * outside a known heading. Otherwise the reasons (v1's wording) are thrown.
 */
export function parseStructuredBody(body: string, type: DraftType, goal: number): Structured {
  const res = splitDraft(body, type);
  const reasons: string[] = [];
  const missing = SECTIONS[type].filter((k) => !(res.fields[k] ?? "").trim());
  if (missing.length) reasons.push("missing: " + missing.map((k) => FIELDS[k].heading).join(", "));
  const rows = res.milestones;
  if (!rows.length) reasons.push("no milestone headings found");
  const bad = rows.filter((m) => !m.criteria.length || !(m.amount > 0)).map((m) => m.name);
  if (bad.length) reasons.push("milestones without amount or criteria: " + bad.join(", "));
  const total = milestonesTotal(rows);
  if (rows.length && Math.round(total) !== Math.round(goal)) {
    reasons.push(`milestones total ${usd(total)}, goal is ${usd(goal)}`);
  }
  const extra = (Object.keys(res.fields) as SectionKey[]).filter(
    (k) => !SECTIONS[type].includes(k),
  );
  if (extra.length) {
    reasons.push("sections of the other type: " + extra.map((k) => FIELDS[k].heading).join(", "));
  }
  if (res.unsorted) {
    reasons.push("unsorted text: " + res.unsorted.slice(0, 80).replace(/\n/g, " / "));
  }
  if (reasons.length) throw new Error("not structured: " + reasons.join("; "));
  const structured = normaliseStructured(
    { sections: res.fields, milestones: rows, links: res.page.links ?? "" },
    type,
  );
  if (structuredBytes(structured) > LIMITS.STRUCTURED_BYTES) throw new Error(TOO_LONG_MSG);
  // Never cut a file's text: a field past its cap is a sync error to fix in git.
  for (const key of SECTIONS[type]) {
    if ((structured.sections[key] ?? "").length > LIMITS.SECTION_CHARS) {
      throw new Error(tooLong(FIELDS[key].heading, LIMITS.SECTION_CHARS));
    }
  }
  structured.milestones.forEach((m, i) => {
    if (m.name.length > LIMITS.MILESTONE_NAME) {
      throw new Error(tooLong(`milestone ${letter(i)} name`, LIMITS.MILESTONE_NAME));
    }
    if (m.link.length > LIMITS.LINK_CHARS) {
      throw new Error(tooLong(`milestone ${letter(i)} link`, LIMITS.LINK_CHARS));
    }
    m.criteria.forEach((c, j) => {
      if (c.length > LIMITS.CRITERION_CHARS) throw new Error(criterionTooLong(letter(i), j));
    });
  });
  structured.links.forEach((l, i) => {
    if (l.length > LIMITS.LINK_CHARS) throw new Error(tooLong(`link ${i + 1}`, LIMITS.LINK_CHARS));
  });
  return structured;
}

/** The frontmatter lines of a raise; any other is refused, so a typo can't go unseen. */
const RAISE_KEYS = new Set([
  "title",
  "type",
  "slug",
  "status",
  "summary",
  "categories",
  "marks",
  "closes",
  "safe",
  "draft",
  "goal_note",
  "goal_note_reached",
  "pledge_note",
  "pledge_note_reached",
  "donate_note",
  "donate_note_reached",
  "forum",
  "pin",
  "videos",
  "video_thumbnail",
]);
/** Lines an exported raise has beyond its file's (services/markdown.ts, feedFrontMatter):
 * read past, so an export can be edited and synced again. */
const RAISE_EXPORT_KEYS = new Set([
  "url",
  "funding_status",
  "raise_state",
  "raised",
  "backer_count",
  "chain_id",
  "closed_at",
  "pledge_note_now",
  "donate_note_now",
  "goal_note_when",
  "goal_note_reached_when",
  "pledge_note_when",
  "pledge_note_reached_when",
  "donate_note_when",
  "donate_note_reached_when",
  "pledged_by",
  "proposer",
  "contact",
  "funders",
]);

/** "2028-03-20 18:00 UTC" as unix seconds. */
function parseCloses(raw: string): number {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC$/.exec(raw);
  const at = m ? Date.parse(`${m[1]}T${m[2]}:00Z`) : NaN;
  // Date.parse rolls February 30 over into March.
  if (Number.isNaN(at) || !new Date(at).toISOString().startsWith(`${m![1]}T${m![2]}`)) {
    throw new Error(`closes: needs a time like "2028-03-20 18:00 UTC", got "${raw}"`);
  }
  return at / 1000;
}

/** The `marks:` block, one 'amount | label' per line, lowest first. */
function parseMarks(raw: string): Raise["marks"] {
  const marks = raw.split("\n").filter(Boolean).map((line) => {
    const [amount, label, ...rest] = line.split("|").map((c) => c.trim());
    const usd = readUsd(amount);
    if (usd === null || !label || rest.length) {
      throw new Error(`marks: each line is 'amount | label', got "${line}"`);
    }
    return { usd, label };
  });
  const err = marksError(marks);
  if (err) throw new Error(`marks: ${err}`);
  return marks;
}

/** What a raise's file has in place of a goal, milestones and page facts. */
function parseRaiseFields(fields: Record<string, string>, body: string) {
  if (fields.goal !== undefined) throw new Error("goal: a raise's goal is its last mark");
  const unknown = Object.keys(fields).filter((k) =>
    !RAISE_KEYS.has(k) && !RAISE_EXPORT_KEYS.has(k)
  );
  if (unknown.length) throw new Error(`a raise has no such line: ${unknown.join(", ")}`);
  // Published only by an admin: a file can't launch one, not even by leaving the line out.
  if (fields.status?.toLowerCase() !== "pending") {
    throw new Error("status must be pending: an admin approves a raise on the site");
  }
  const [categories, categoryErr] = readCategories(
    (fields.categories ?? "").split(",").map((c) => c.trim()).filter(Boolean),
  );
  if (categoryErr) throw new Error(`categories: ${categoryErr}`);
  const safe = fields.safe ?? "";
  // A wrong mixed-case checksum is a typo in the address.
  if (safe && !(isAddress(safe) && [toChecksum(safe), safe.toLowerCase()].includes(safe))) {
    throw new Error(`safe: not an address: ${safe}`);
  }
  const note = (key: string) => {
    const text = fields[key] ?? "";
    if (text.length > RAISE_NOTE_CHARS) throw new Error(tooLong(key, RAISE_NOTE_CHARS));
    return text;
  };
  const marks = parseMarks(fields.marks ?? "");
  const [goal, goalErr] = parseGoal(marks[marks.length - 1].usd);
  if (goalErr) throw new Error(`marks: ${goalErr}`);
  const raise: Raise = {
    marks,
    closesAt: parseCloses(fields.closes ?? ""),
    draft: note("draft"),
    notes: {
      goal: note("goal_note"),
      goalReached: note("goal_note_reached"),
      pledge: note("pledge_note"),
      pledgeReached: note("pledge_note_reached"),
      donate: note("donate_note"),
      donateReached: note("donate_note_reached"),
    },
    proposedSafe: safe && toChecksum(safe),
    minimumReachedAt: null,
    topMark: -1,
    final: null,
  };
  return {
    goalUsd: goal!,
    raise,
    raiseBody: parseRaiseBody(body),
    categories: categories!,
    ...(fields.slug === undefined ? {} : { customSlug: fields.slug }),
  };
}

/** Parse '---' frontmatter then the structured markdown body. Indented lines continue a value. */
export function parseInitiativeFile(text: string): ContentFields {
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error("missing '---' frontmatter block");
  const [, head, body] = m;
  const fields: Record<string, string> = {};
  let key: string | null = null;
  for (const line of head.split("\n")) {
    if (/^[ \t]/.test(line) && key) {
      fields[key] += (LINE_KEYS.has(key) ? "\n" : " ") + line.trim();
      continue;
    }
    const idx = line.indexOf(":");
    if (idx <= 0 || !line.slice(0, idx).trim()) {
      throw new Error(`bad frontmatter line: ${JSON.stringify(line)}`);
    }
    key = line.slice(0, idx).trim().toLowerCase();
    fields[key] = line.slice(idx + 1).trim();
  }
  const title = fields.title ?? "";
  if (title.length < 1 || title.length > MAX_TITLE) {
    throw new Error(`title is required (max ${MAX_TITLE} chars)`);
  }
  // Never cut a file's text: a field past its cap is a sync error to fix in git.
  const summary = fields.summary ?? "";
  if (summary.length > MAX_SUMMARY) throw new Error(tooLong("summary", MAX_SUMMARY));
  const pin = (fields.pin ?? "").trim();
  if (pin && !/^\d+$/.test(pin)) throw new Error("pin must be a whole number");
  const shared = {
    title,
    summary,
    details: "",
    discourseUrl: fields.forum ?? "",
    sortRank: pin ? Number(pin) : null,
    ...(fields.videos === undefined ? {} : { videos: parseVideos(fields.videos) }),
    ...(fields.video_thumbnail === undefined
      ? {}
      : { videoThumbnail: parseThumbnail(fields.video_thumbnail) }),
  };
  const type = (fields.type ?? "rfp").toLowerCase();
  if (type === "raise") {
    return {
      ...shared,
      ...parseRaiseFields(fields, body),
      type,
      status: "pending",
      sections: {},
      milestones: [],
      links: [],
      durationMonths: null,
      recipientTeam: "",
      recipientUrl: "",
      topup: false,
      milestoneReviewer: "",
      backers: [],
    };
  }
  const [goal, err] = parseGoal(fields.goal ?? "");
  if (err) throw new Error(err);
  const status = (fields.status ?? "approved").toLowerCase();
  if (status !== "approved" && status !== "pending") {
    throw new Error("status must be approved or pending");
  }
  if (type !== "rfp" && type !== "grant") throw new Error("type must be rfp, grant or raise");
  // Page facts. `duration`, `topup` and `reviewer` match the Flask MVP's keys
  // (content/initiatives/README.md); `recipient` and `recipient_url` are web-only.
  const [duration, durErr] = parseDuration(fields.duration ?? "");
  if (durErr) throw new Error(durErr);
  const topup = ["true", "yes", "1"].includes((fields.topup ?? "").trim().toLowerCase());
  if (topup && type !== "grant") throw new Error("topup applies to grants only");
  const recipientTeam = type === "grant" ? (fields.recipient ?? "").trim() : "";
  if (recipientTeam.length > LIMITS.RECIPIENT_CHARS) {
    throw new Error(tooLong("recipient", LIMITS.RECIPIENT_CHARS));
  }
  const milestoneReviewer = topup ? (fields.reviewer ?? "").trim() : "";
  if (milestoneReviewer.length > LIMITS.REVIEWER_CHARS) {
    throw new Error(tooLong("reviewer", LIMITS.REVIEWER_CHARS));
  }
  const [recipientUrl, urlErr] = validateHttpsLink(
    recipientTeam ? fields.recipient_url ?? "" : "",
  );
  if (urlErr) throw new Error(`recipient_url: ${urlErr}`);
  const affiliations = fields.affiliations === undefined
    ? undefined
    : parseAffiliations(fields.affiliations);
  if (affiliations?.length && type === "rfp") throw new Error("RFPs can't have affiliations");
  const structured = parseStructuredBody(body, type, goal!);
  return {
    ...shared,
    ...structured,
    goalUsd: goal!,
    status,
    type,
    durationMonths: duration,
    recipientTeam,
    recipientUrl: recipientUrl!,
    topup,
    milestoneReviewer,
    ...(affiliations === undefined ? {} : { affiliations }),
    backers: parseContentBackers(fields.backers ?? ""),
  };
}

export const slugFromFilename = (name: string): string =>
  name.replace(/\.md$/i, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(
    /^-+|-+$/g,
    "",
  );

export interface SyncResult {
  created: number;
  updated: number;
  /** Pledges added or changed from the files' `backers:` blocks. */
  backers: number;
  errors: string[];
  /** On the ballot: their goal, type and affiliations stayed as they were (#149). */
  kept: string[];
  /** Raises whose text has a word the site avoids: synced all the same. */
  warnings: string[];
}

/**
 * Pledges named in the file: added when missing, kept in step (amount, link,
 * spelling) when present, matched by organization name. Pledges the admin
 * added and the file does not name are left alone, and so is every status:
 * received and withdrawn are the admin's call. Returns how many rows changed.
 */
export async function syncBackers(
  db: Db,
  rfpId: string,
  backers: PastedBacker[],
  logos: LogoResolver = (name) => db.logos.get(name).then((l) => l?.cid ?? null),
  /** The production round: a pledge lowered after it leaves a gap (award-funding.ts). */
  round?: VoteManifest,
) {
  if (!backers.length) return 0;
  let changed = 0;
  const have = await db.pledges.list(rfpId, true);
  for (const b of backers) {
    // A named logo must already be pinned (the sync script and the admin
    // dialog upload content/initiatives/logos first); a line without one keeps whatever
    // logo the pledge has.
    let logoCid: string | undefined;
    if (b.logo) {
      const cid = await logos(b.logo);
      if (!cid) {
        throw new Error(
          `backers: ${b.org}: logo ${b.logo} is not uploaded yet (the sync uploads content/initiatives/logos first)`,
        );
      }
      logoCid = cid;
    }
    const cur = have.find((p) => p.company.toLowerCase() === b.org.toLowerCase());
    if (!cur) {
      await db.pledges.add(rfpId, {
        company: b.org,
        amountUsd: b.amountUsd,
        status: "pledged",
        note: "",
        url: b.url,
        logoCid: logoCid ?? "",
      });
      changed++;
    } else if (
      cur.company !== b.org || cur.amountUsd !== b.amountUsd || cur.url !== b.url ||
      (logoCid !== undefined && cur.logoCid !== logoCid)
    ) {
      await recordGap(db, round, rfpId, cur.id, { amountUsd: b.amountUsd });
      await db.pledges.update(rfpId, cur.id, {
        company: b.org,
        amountUsd: b.amountUsd,
        url: b.url,
        ...(logoCid !== undefined ? { logoCid } : {}),
      });
      changed++;
    }
  }
  return changed;
}

/** A budget tag's file in content/initiatives/logos: "lamp.js" is "lamp-js.png". Null
 * when the name makes no file name. */
export function tagLogoName(tag: string): string | null {
  const name = tag.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") + ".png";
  return LOGO_NAME_RE.test(name) ? name : null;
}

/** The body with each tag's pinned logo. One without a file keeps the logo the
 * stored body gives that name, or has none. */
export async function withTagLogos(
  body: RaiseBody,
  stored: RaiseBody | undefined,
  logos: LogoResolver,
): Promise<RaiseBody> {
  const cids = new Map(stored ? budgetTags(stored).map((t) => [t.name, t.logoCid]) : []);
  for (const { name } of budgetTags(body)) {
    const file = tagLogoName(name);
    const cid = file && await logos(file);
    if (cid) cids.set(name, cid);
  }
  const add = <T extends { tags: BudgetTag[] }>(x: T): T => ({
    ...x,
    tags: x.tags.map(({ name }) => {
      const logoCid = cids.get(name);
      return logoCid ? { name, logoCid } : { name };
    }),
  });
  const lines = (budget: BudgetLine[]) =>
    budget.map((l) => ({ ...add(l), items: l.items.map(add) }));
  return {
    ...body,
    budget: lines(body.budget),
    ...(body.example ? { example: { ...body.example, budget: lines(body.example.budget) } } : {}),
  };
}

/** For the sync's output: the ballot initiatives whose goal, type and affiliations it left
 * as they are (#149), or null when there are none. */
export function syncKeptNote(kept: string[]): string | null {
  if (!kept.length) return null;
  return `On the ballot, so their goal, type and affiliations were left as they are: ${
    kept.join(", ")
  }. Change a goal from the initiative's edit page; a round admin signs it.`;
}

/** The most a content file may hold: the sync cuts the rest. */
export const CONTENT_FILE_CHARS = 200_000;

/** What a sync of this file would do, from reads alone. A clash only the write can see (an
 * address another initiative has) still shows in the sync's own errors. */
export interface ContentCheck {
  /** Why the sync would refuse the file; null when it reads well. */
  error: string | null;
  title: string;
  type: Initiative["type"] | null;
  /** The status a new row would get. */
  status: InitiativeStatus | null;
  /** The initiative the file updates, null for a new one. */
  existing: Pick<Initiative, "slug" | "title" | "status"> | null;
  /** On the ballot: its goal, type and affiliations stay as they are. */
  kept: boolean;
  /** The words a raise's text should avoid; it can be synced all the same. */
  words: string[];
  /** The logo files a raise's tags would use and the site doesn't have. */
  missingLogos: string[];
  /** Its text was last changed on the site, not by a file: this one would replace it. */
  editedOnSite: boolean;
}

export async function checkContent(
  db: Db,
  file: { name: string; text: string },
  round?: VoteManifest,
): Promise<ContentCheck> {
  const out: ContentCheck = {
    error: null,
    title: "",
    type: null,
    status: null,
    existing: null,
    kept: false,
    words: [],
    missingLogos: [],
    editedOnSite: false,
  };
  try {
    if (!file.name.endsWith(".md") || file.name === "README.md") {
      throw new Error("The text must be an .md file, named after the initiative.");
    }
    const slug = slugFromFilename(file.name);
    if (!slug) throw new Error("filename makes an empty slug");
    if (file.text.length > CONTENT_FILE_CHARS) {
      throw new Error(`The file is over ${CONTENT_FILE_CHARS.toLocaleString("en-US")} characters.`);
    }
    const fields = parseInitiativeFile(file.text);
    const stored = await db.initiatives.bySourceSlug(slug);
    out.title = fields.title;
    out.type = fields.type;
    out.status = fields.status;
    if (stored) {
      out.existing = { slug: stored.slug, title: stored.title, status: stored.status };
      out.kept = ballotSlot(round, stored) >= 0;
      const last = await db.revisions.get(stored.id, stored.revision);
      out.editedOnSite = last?.source === "admin";
    }
    if (fields.raiseBody) {
      out.words = avoidedWords(file.text);
      const body = await withTagLogos(
        fields.raiseBody,
        stored?.raiseBody,
        async (name) => (await db.logos.get(name))?.cid ?? null,
      );
      out.missingLogos = [
        ...new Set(budgetTags(body).flatMap((t) => t.logoCid ? [] : tagLogoName(t.name) ?? [])),
      ];
    }
  } catch (e) {
    out.error = (e as Error).message;
  }
  return out;
}

/** Publish the complete content batch together, or return errors without changes. */
export async function syncContent(
  db: Db,
  files: { name: string; text: string }[],
  audit: <T>(name: string, run: () => Promise<T>) => Promise<T> = (_name, run) => run(),
  /** The production round: a ballot initiative's goal, type and affiliations stay. */
  round?: VoteManifest,
): Promise<SyncResult> {
  try {
    return await stageDataset(
      db.kv,
      async () => {
        const out = await syncStaged(db, files, audit, round);
        if (out.errors.length) {
          throw new DatasetAbort({ ...out, created: 0, updated: 0, backers: 0 });
        }
        return out;
      },
      [],
      db.now,
    );
  } catch (e) {
    if (e instanceof DatasetAbort) return e.result;
    throw e;
  }
}
async function syncStaged(
  db: Db,
  files: { name: string; text: string }[],
  audit: <T>(name: string, run: () => Promise<T>) => Promise<T>,
  round: VoteManifest | undefined,
): Promise<SyncResult> {
  const out: SyncResult = {
    created: 0,
    updated: 0,
    backers: 0,
    errors: [],
    kept: [],
    warnings: [],
  };
  for (const f of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!f.name.endsWith(".md") || f.name === "README.md") continue;
    const slug = slugFromFilename(f.name);
    try {
      await audit(f.name, async () => {
        if (!slug) throw new Error("filename makes an empty slug");
        const fields = parseInitiativeFile(f.text);
        if (fields.raiseBody) {
          const words = avoidedWords(f.text);
          if (words.length) {
            out.warnings.push(`${f.name}: words the site avoids for a raise: ${words.join(", ")}`);
          }
          const stored = await db.initiatives.bySourceSlug(slug);
          fields.raiseBody = await withTagLogos(
            fields.raiseBody,
            stored?.raiseBody,
            async (name) => (await db.logos.get(name))?.cid ?? null,
          );
        }
        // Matched by the row the file updates (its Safe), never by the file's slug.
        let kept = false;
        const r = await db.initiatives.upsertContent(slug, fields, {
          keep: (row) => (kept = ballotSlot(round, row) >= 0),
        });
        if (kept) out.kept.push(slug);
        if (r.action === "created") out.created++;
        else out.updated++;
        out.backers += await syncBackers(db, r.id, fields.backers, undefined, round);
      });
    } catch (e) {
      out.errors.push(`${f.name}: ${(e as Error).message}`);
    }
  }
  return out;
}
