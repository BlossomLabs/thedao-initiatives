/** A raise's text: its Markdown body read into parts, checked, and written back. */
import { LIMITS } from "./draft/normalise.ts";
import { usd } from "./draft/amount.ts";
import { tooLong } from "./draft/caps.ts";

/** A team or project named on the budget; the content sync adds its pinned logo. */
export interface BudgetTag {
  name: string;
  logoCid?: string;
}
export interface BudgetItem {
  title: string;
  text: string;
  tags: BudgetTag[];
}
export interface BudgetLine {
  name: string;
  minUsd: number;
  /** The same as `minUsd` for a line with one amount. */
  maxUsd: number;
  /** The range is per team, not for the whole line. */
  each: boolean;
  intro: string;
  tags: BudgetTag[];
  items: BudgetItem[];
}
/** A budget line for what comes above the minimum: it states no amount. */
export interface BeyondLine {
  title: string;
  /** Markdown. */
  text: string;
}
/** How a larger total could be spent: an amount above the minimum, and its own lines. */
export interface BudgetExample {
  usd: number;
  /** Markdown, under its lines; "" for none. */
  note: string;
  budget: BudgetLine[];
}
/** "$1,000 to $2,000", or "$1,000" when the line has one amount. */
export const budgetRange = (l: Pick<BudgetLine, "minUsd" | "maxUsd">): string =>
  l.minUsd === l.maxUsd ? usd(l.minUsd) : `${usd(l.minUsd)} to ${usd(l.maxUsd)}`;

export interface Question {
  question: string;
  /** Markdown. */
  answer: string;
}
export interface RaiseBody {
  intro: string;
  budget: BudgetLine[];
  budgetNote: string;
  /** What comes above the minimum; left out when the file has no such line. */
  beyond?: BeyondLine[];
  /** Left out when the file has none. */
  example?: BudgetExample;
  why: string;
  how: string;
  questions: Question[];
}

/** The `##` headings of a raise, in page order. */
export const RAISE_HEADINGS = {
  intro: "Summary",
  why: "Why fund this",
  budget: "What we're funding",
  how: "How it works",
  questions: "FAQ",
} as const;
export const NOTE = "Note";
/** Where a budget line has its amount, for what comes above the minimum. */
export const ABOVE = "above the minimum";
/** What follows the amount that starts the example: every line after it belongs to it. */
export const EXAMPLE = "example";

/** Every tag a body names, the example's included. */
export const budgetTags = (b: RaiseBody): BudgetTag[] =>
  [...b.budget, ...(b.example?.budget ?? [])]
    .flatMap((l) => [...l.tags, ...l.items.flatMap((i) => i.tags)]);

/** "$150,000", "150000" or "1,234.50" as a number; null for anything else, "150,00" included. */
export function readUsd(raw: string): number | null {
  const s = raw.trim();
  return /^\$?(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(s) ? Number(s.replace(/[$,]/g, "")) : null;
}

/** Cut at the headings of one level: the text before the first, then each with its text.
 * Lines in a code block are never headings; `open` is a code block that never ends. */
function cut(
  md: string,
  level: number,
): { lead: string; blocks: { title: string; text: string }[]; open: boolean } {
  const heading = new RegExp(`^ {0,3}#{${level}}(?:[ \\t]+(.*?))?[ \\t]*$`);
  const lead: string[] = [];
  const blocks: { title: string; lines: string[] }[] = [];
  let fence = "";
  for (const line of md.split("\n")) {
    const [, mark = "", rest = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    const h = fence || mark ? null : heading.exec(line);
    // As CommonMark: closed by at least as many of the same mark with nothing after them;
    // a line with more backticks after the first ones opens nothing.
    if (fence) {
      if (mark.startsWith(fence) && !rest.trim()) fence = "";
    } else if (mark[0] === "~" || !rest.includes("`")) fence = mark;
    if (h) blocks.push({ title: (h[1] ?? "").trim(), lines: [] });
    else (blocks.at(-1)?.lines ?? lead).push(line);
  }
  return {
    lead: lead.join("\n").trim(),
    blocks: blocks.map((b) => ({ title: b.title, text: b.lines.join("\n").trim() })),
    open: fence !== "",
  };
}

/** A line meant as tags, "Tags: a, b" or close to it. */
const TAGS_LIKE = /^\s*(?:[-*+]\s+)?[*_]*tags?[*_]*\s*:/i;

const excerpt = (s: string) => s.slice(0, 80).replace(/\n/g, " / ");

/** Read the body; throws with every reason it can't be a raise's. */
export function parseRaiseBody(md: string): RaiseBody {
  const reasons: string[] = [];

  /** Take the "Tags: a, b" line out of a text. */
  const takeTags = (raw: string, where: string): { text: string; tags: BudgetTag[] } => {
    const lines = raw.split("\n");
    const rows = lines.filter((l) => l.startsWith("Tags:"));
    // Left alone it would be shown on the page as text.
    const near = lines.find((l) => TAGS_LIKE.test(l) && !l.startsWith("Tags:"));
    if (near) reasons.push(`${where}: write the tags as "Tags: a, b", got "${near}"`);
    if (!rows.length) return { text: raw, tags: [] };
    const names = rows[0].slice("Tags:".length).split(",").map((n) => n.trim()).filter(Boolean);
    if (rows.length > 1) reasons.push(`${where}: only one Tags line`);
    if (!names.length) reasons.push(`${where}: the Tags line is empty`);
    if (new Set(names).size !== names.length) reasons.push(`${where}: a tag is listed twice`);
    return {
      text: lines.filter((l) => !l.startsWith("Tags:")).join("\n").trim(),
      tags: names.map((name) => ({ name })),
    };
  };

  const readLine = (title: string, raw: string): BudgetLine => {
    const [name, range = "", each, ...rest] = title.split("|").map((c) => c.trim());
    if (!name) reasons.push("a budget line has no name");
    const where = name || "budget line";
    const ends = /^(\$\S+)(?: to (\$\S+))?$/.exec(range);
    const min = ends && readUsd(ends[1]);
    const max = ends && readUsd(ends[2] ?? ends[1]);
    if (min === null || max === null) {
      reasons.push(
        `${where}: needs an amount like "$1,000" or "$1,000 to $2,000", or "${ABOVE}", got "${range}"`,
      );
    } else if (max <= 0 || min > max) {
      reasons.push(
        max <= 0 ? `${where}: the amount is $0` : `${where}: the range ${range} goes the wrong way`,
      );
    }
    if ((each !== undefined && each !== "each") || rest.length) {
      reasons.push(`${where}: only "each" can follow the range`);
    }
    const { lead, blocks } = cut(raw, 4);
    const intro = takeTags(lead, where);
    return {
      name,
      minUsd: min ?? 0,
      maxUsd: max ?? 0,
      each: each === "each",
      intro: intro.text,
      tags: intro.tags,
      items: blocks.map((b) => {
        if (!b.title) reasons.push(`${where}: an item has no title`);
        return { title: b.title, ...takeTags(b.text, b.title || where) };
      }),
    };
  };

  const { lead, blocks, open } = cut(md.replace(/\r\n/g, "\n"), 2);
  if (open) reasons.push("a code block is never closed");
  if (lead) reasons.push(`text before the first heading: ${excerpt(lead)}`);
  const known = Object.values(RAISE_HEADINGS) as string[];
  const texts = new Map<string, string>();
  for (const b of blocks) {
    if (!known.includes(b.title)) reasons.push(`unknown heading: ${b.title}`);
    else if (texts.has(b.title)) reasons.push(`listed twice: ${b.title}`);
    else texts.set(b.title, b.text);
  }
  const missing = known.filter((h) => !texts.get(h));
  if (missing.length) reasons.push(`missing: ${missing.join(", ")}`);
  const text = (k: keyof typeof RAISE_HEADINGS) => texts.get(RAISE_HEADINGS[k]) ?? "";

  const money = cut(text("budget"), 3);
  if (money.lead) reasons.push(`text before the first budget line: ${excerpt(money.lead)}`);
  const notes = money.blocks.filter((b) => b.title === NOTE);
  if (notes.length > 1) reasons.push(`listed twice: ${NOTE}`);
  if (notes.some((n) => n.text.split("\n").some((l) => TAGS_LIKE.test(l)))) {
    reasons.push(`${NOTE}: tags go under a budget line or item`);
  }
  const all = money.blocks.filter((b) => b.title !== NOTE);
  const second = (b: { title: string }) => b.title.split("|").slice(1).join("|").trim();
  const above = (b: { title: string }) => second(b) === ABOVE;
  const at = all.findIndex((b) => second(b) === EXAMPLE);
  const lines = at < 0 ? all : all.slice(0, at);
  const budget = lines.filter((b) => !above(b)).map((b) => readLine(b.title, b.text));
  if (text("budget") && !budget.length) reasons.push("no budget lines");

  const beyond = lines.filter(above)
    .map((b) => ({ title: b.title.split("|")[0].trim(), text: b.text }));
  for (const b of beyond) {
    if (!b.title) reasons.push("a budget line has no name");
    else if (!b.text) reasons.push(`${b.title}: needs a text`);
    if (b.text.split("\n").some((l) => TAGS_LIKE.test(l))) {
      reasons.push(`${b.title || ABOVE}: tags go under a line with an amount`);
    }
  }

  const readExample = (): BudgetExample => {
    const [head, ...rest] = all.slice(at);
    const amount = head.title.split("|")[0].trim();
    const usd = readUsd(amount);
    if (!usd) reasons.push(`the example needs an amount like "$1,000", got "${amount}"`);
    if (head.text.split("\n").some((l) => TAGS_LIKE.test(l))) {
      reasons.push(`${EXAMPLE}: tags go under a budget line or item`);
    }
    if (!rest.length) reasons.push("the example has no budget lines");
    if (rest.some((b) => second(b) === EXAMPLE)) reasons.push("only one example");
    return {
      usd: usd ?? 0,
      note: head.text,
      budget: rest.filter((b) => second(b) !== EXAMPLE).map((b) => readLine(b.title, b.text)),
    };
  };
  const example = at < 0 ? null : readExample();

  const asked = cut(text("questions"), 3);
  if (asked.lead) reasons.push(`text before the first question: ${excerpt(asked.lead)}`);
  if (text("questions") && !asked.blocks.length) reasons.push("no questions");
  for (const q of asked.blocks) {
    if (!q.title) reasons.push("a question is empty");
    else if (!q.text) reasons.push(`no answer: ${q.title}`);
  }

  const body: RaiseBody = {
    intro: text("intro"),
    budget,
    budgetNote: notes[0]?.text ?? "",
    ...(beyond.length ? { beyond } : {}),
    ...(example ? { example } : {}),
    why: text("why"),
    how: text("how"),
    questions: asked.blocks.map((q) => ({ question: q.title, answer: q.text })),
  };
  reasons.push(...lengthReasons(body));
  if (reasons.length) throw new Error("not a raise: " + reasons.join("; "));
  return body;
}

/** Never cut a file's text: a part past its cap is a sync error to fix in the file. */
function lengthReasons(b: RaiseBody): string[] {
  const parts: [string, string][] = [
    [RAISE_HEADINGS.intro, b.intro],
    [NOTE, b.budgetNote],
    [RAISE_HEADINGS.why, b.why],
    [RAISE_HEADINGS.how, b.how],
    [EXAMPLE, b.example?.note ?? ""],
    ...[...b.budget, ...(b.example?.budget ?? [])].flatMap((l): [string, string][] => [
      [l.name, l.intro],
      ...l.items.map((i): [string, string] => [i.title, i.text]),
    ]),
    ...(b.beyond ?? []).map((x): [string, string] => [x.title, x.text]),
    ...b.questions.map((q): [string, string] => [q.question, q.answer]),
  ];
  const out = parts.filter(([, t]) => t.length > LIMITS.SECTION_CHARS)
    .map(([label]) => tooLong(label, LIMITS.SECTION_CHARS));
  if (new TextEncoder().encode(JSON.stringify(b)).length > LIMITS.STRUCTURED_BYTES) {
    out.push(tooLong("The text of the raise", LIMITS.STRUCTURED_BYTES));
  }
  return out;
}

const tagLine = (tags: BudgetTag[]) =>
  tags.length ? `Tags: ${tags.map((t) => t.name).join(", ")}` : "";

/** What a budget line has under its heading, without its own tags. */
export const budgetLineText = (l: Pick<BudgetLine, "intro" | "items">): string =>
  [l.intro, ...l.items.flatMap((i) => [`#### ${i.title}`, i.text, tagLine(i.tags)])]
    .filter(Boolean).join("\n\n");

/** The body as Markdown, in page order. Logos are not part of it. */
export function renderRaiseMd(b: RaiseBody): string {
  const lines = (budget: BudgetLine[]) =>
    budget.flatMap((l) => [
      `### ${l.name} | ${budgetRange(l)}${l.each ? " | each" : ""}`,
      l.intro,
      tagLine(l.tags),
      ...l.items.flatMap((i) => [`#### ${i.title}`, i.text, tagLine(i.tags)]),
    ]);
  return [
    `## ${RAISE_HEADINGS.intro}`,
    b.intro,
    `## ${RAISE_HEADINGS.why}`,
    b.why,
    `## ${RAISE_HEADINGS.budget}`,
    ...lines(b.budget),
    ...(b.beyond ?? []).flatMap((x) => [`### ${x.title} | ${ABOVE}`, x.text]),
    ...(b.example
      ? [`### ${usd(b.example.usd)} | ${EXAMPLE}`, b.example.note, ...lines(b.example.budget)]
      : []),
    ...(b.budgetNote ? [`### ${NOTE}`, b.budgetNote] : []),
    `## ${RAISE_HEADINGS.how}`,
    b.how,
    `## ${RAISE_HEADINGS.questions}`,
    ...b.questions.flatMap((q) => [`### ${q.question}`, q.answer]),
  ].filter(Boolean).join("\n\n");
}

/** The same text, with the same logos. */
export const sameRaiseBody = (a?: RaiseBody, b?: RaiseBody): boolean =>
  JSON.stringify(a) === JSON.stringify(b);
