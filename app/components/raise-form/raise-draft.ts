/** The part of the form's draft only a raise has, and the whole draft as the raise's content
 * file and back: the server and this form read its text with the same parser. */
import { type Finding, type Findings, LIMITS, tooLong, usd } from "@shared/draft/mod";
import {
  closesText,
  marksError,
  type Raise,
  RAISE_NOTE_CHARS,
  type RaiseMark,
  readCloses,
} from "@shared/raise";
import {
  ABOVE,
  type BudgetLine,
  budgetLineText,
  budgetRange,
  type BudgetTag,
  budgetTags,
  EXAMPLE,
  NOTE,
  parseRaiseBody,
  RAISE_HEADINGS,
  type RaiseBody,
  readUsd,
} from "@shared/raise-body";
import { readFrontMatter } from "@shared/front-matter";
import { avoidedWords } from "@shared/raise-words";
import type { Draft } from "~/components/initiative-form/types";
import { emptyDraft } from "~/components/initiative-form/useDraft";
import { normaliseCategories } from "~/lib/categories";
import { fromLocalInput, localInput } from "~/lib/local-input";
import type { Initiative, PageRaise } from "~/lib/api-types";

/** One line of a budget. */
export interface LineRow {
  id: string;
  name: string;
  /** "$1,000", "$1,000 to $2,000", or `ABOVE`. */
  amount: string;
  each: boolean;
  /** Teams shown with their logos: "a, b". */
  tags: string;
  text: string;
}
export interface QuestionRow {
  id: string;
  question: string;
  answer: string;
}
/** One goal of the raise. */
export interface MarkRow {
  id: string;
  amount: string;
  label: string;
}
type Notes = Raise["notes"];

/** What a raise has in place of a goal, sections and milestones. A part that can't change any
 * more is null: the form doesn't show it, and nothing pasted fills it. */
export interface RaisePart {
  /** The banner, until the raise is approved. */
  draft: string | null;
  /** The goals, until it is approved. */
  marks: MarkRow[] | null;
  /** The closing time as the date input has it, and the one it started from, whose seconds the
   * input can't show; until the raise is closed for good. */
  closes: { text: string; at: number | null } | null;
  notes: Notes;
  intro: string;
  why: string;
  how: string;
  budget: LineRow[];
  budgetNote: string;
  example: { on: boolean; usd: string; note: string; budget: LineRow[] };
  questions: QuestionRow[];
  /** The logos the page has now, by team. */
  logos: Record<string, string>;
  /** Lines of a pasted file the form has no field for, sent along with a new raise. */
  keep: Record<string, string> | null;
}

/** What the server takes for an edit. Left out, a part stays as it is. */
export interface RaisePayload {
  title: string;
  summary: string;
  categories: string[];
  draft?: string;
  marks?: RaiseMark[];
  closesAt?: number;
  notes: Notes;
  body: string;
}

let last = 0;
const newId = () => `row-${++last}`;
export const emptyLine = (): LineRow => ({
  id: newId(),
  name: "",
  amount: "",
  each: false,
  tags: "",
  text: "",
});
export const emptyQuestion = (): QuestionRow => ({ id: newId(), question: "", answer: "" });

const lineRow = (l: BudgetLine): LineRow => ({
  id: newId(),
  name: l.name,
  amount: budgetRange(l),
  each: l.each,
  tags: l.tags.map((t) => t.name).join(", "),
  text: budgetLineText(l),
});

export const emptyMark = (label = ""): MarkRow => ({ id: newId(), amount: "", label });

const NO_NOTES: Notes = {
  goal: "",
  goalReached: "",
  pledge: "",
  pledgeReached: "",
  donate: "",
  donateReached: "",
};

export const emptyRaise = (): RaisePart => ({
  draft: "",
  marks: [emptyMark("Minimum"), emptyMark("Maximum")],
  closes: { text: "", at: null },
  notes: { ...NO_NOTES },
  intro: "",
  why: "",
  how: "",
  budget: [emptyLine()],
  budgetNote: "",
  example: { on: false, usd: "", note: "", budget: [] },
  questions: [emptyQuestion()],
  logos: {},
  keep: {},
});

/** The text of a body, as the form's fields. */
const bodyFields = (body: RaiseBody) => ({
  intro: body.intro,
  why: body.why,
  how: body.how,
  budget: [
    ...body.budget.map(lineRow),
    ...(body.beyond ?? []).map((x) => ({
      ...emptyLine(),
      name: x.title,
      amount: ABOVE,
      text: x.text,
    })),
  ],
  budgetNote: body.budgetNote,
  example: {
    on: Boolean(body.example),
    usd: body.example ? usd(body.example.usd) : "",
    note: body.example?.note ?? "",
    budget: (body.example?.budget ?? []).map(lineRow),
  },
  questions: body.questions.map((q) => ({ id: newId(), ...q })),
});

/** A raise from the API as a draft (the edit page). */
export function fromRaise(
  r: Pick<Initiative, "title" | "summary" | "categories" | "status" | "approvedAt">,
  raise: PageRaise,
  body: RaiseBody,
): Draft {
  const d = emptyDraft();
  const logos = budgetTags(body).flatMap((t) => t.logoCid ? [[t.name, t.logoCid]] : []);
  return {
    ...d,
    asRaise: true,
    categories: normaliseCategories(r.categories ?? []),
    page: { ...d.page, title: r.title, summary: r.summary },
    raise: {
      ...bodyFields(body),
      draft: r.status !== "approved" && !r.approvedAt ? raise.draft : null,
      marks: r.status === "pending"
        ? raise.marks.map((m) => ({ id: newId(), amount: usd(m.usd), label: m.label }))
        : null,
      closes: raise.final ? null : { text: localInput(raise.closesAt), at: raise.closesAt },
      notes: { ...raise.notes },
      logos: Object.fromEntries(logos),
      keep: null,
    },
  };
}

/** The raise part of a draft that is one. */
export const raiseOf = (d: Draft): RaisePart => d.raise ?? emptyRaise();

/** Whether anything was typed into it. */
export function hasRaiseText(p: RaisePart): boolean {
  const rows = (ls: LineRow[]) => ls.flatMap((l) => [l.name, l.amount, l.tags, l.text]);
  return [
    p.draft ?? "",
    p.closes?.text ?? "",
    p.intro,
    p.why,
    p.how,
    p.budgetNote,
    p.example.usd,
    p.example.note,
    ...Object.values(p.notes),
    ...(p.marks ?? []).map((m) => m.amount),
    ...rows(p.budget),
    ...rows(p.example.budget),
    ...p.questions.flatMap((q) => [q.question, q.answer]),
  ].some((v) => v.trim());
}

/** An autosaved part, with fresh ids; what isn't there is as in an empty one. */
export function reviveRaise(raw: unknown): RaisePart | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Partial<Record<keyof RaisePart, unknown>>;
  const base = emptyRaise();
  const str = (v: unknown) => typeof v === "string" ? v : "";
  const rec = (v: unknown) => (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const rows = <T>(v: unknown, make: (r: Record<string, unknown>) => T): T[] =>
    Array.isArray(v) ? v.map((r) => make(rec(r))) : [];
  const line = (r: Record<string, unknown>): LineRow => ({
    id: newId(),
    name: str(r.name),
    amount: str(r.amount),
    each: Boolean(r.each),
    tags: str(r.tags),
    text: str(r.text),
  });
  const strings = (v: unknown) =>
    Object.fromEntries(Object.entries(rec(v)).map(([k, x]) => [k, str(x)]));
  const example = rec(s.example);
  const marks = rows(s.marks, (r) => ({ ...emptyMark(str(r.label)), amount: str(r.amount) }));
  return {
    draft: str(s.draft),
    marks: marks.length ? marks : base.marks,
    closes: { text: str(rec(s.closes).text), at: null },
    notes: mapNotes({ ...NO_NOTES, ...strings(s.notes) }, (v) => v),
    intro: str(s.intro),
    why: str(s.why),
    how: str(s.how),
    budget: rows(s.budget, line),
    budgetNote: str(s.budgetNote),
    example: {
      on: Boolean(example.on),
      usd: str(example.usd),
      note: str(example.note),
      budget: rows(example.budget, line),
    },
    questions: rows(s.questions, (r) => ({
      id: newId(),
      question: str(r.question),
      answer: str(r.answer),
    })),
    logos: {},
    keep: strings(s.keep),
  };
}

/** "150000 to 200,000" as the file writes it, "$150,000 to $200,000"; as typed when it is
 * no amount, for the parser to refuse. */
export function tidyAmount(raw: string): string {
  const ends = raw.trim().split(/\s+to\s+/i).map(readUsd);
  if (ends.length > 2 || ends.some((n) => n === null)) return raw.trim();
  return (ends as number[]).map(usd).join(" to ");
}

const lineMd = (l: LineRow) => [
  `### ${l.name.trim()} | ${tidyAmount(l.amount)}${l.each ? " | each" : ""}`,
  l.tags.trim() ? `Tags: ${l.tags.trim()}` : "",
  l.text.trim(),
];

/** The text alone, "## Summary" on. */
export function draftMd(d: RaisePart): string {
  return [
    `## ${RAISE_HEADINGS.intro}`,
    d.intro.trim(),
    `## ${RAISE_HEADINGS.why}`,
    d.why.trim(),
    `## ${RAISE_HEADINGS.budget}`,
    ...d.budget.flatMap(lineMd),
    ...(d.example.on
      ? [
        `### ${tidyAmount(d.example.usd)} | ${EXAMPLE}`,
        d.example.note.trim(),
        ...d.example.budget.flatMap(lineMd),
      ]
      : []),
    ...(d.budgetNote.trim() ? [`### ${NOTE}`, d.budgetNote.trim()] : []),
    `## ${RAISE_HEADINGS.how}`,
    d.how.trim(),
    `## ${RAISE_HEADINGS.questions}`,
    ...d.questions.flatMap((q) => [`### ${q.question.trim()}`, q.answer.trim()]),
  ].filter(Boolean).join("\n\n");
}

const mapNotes = (n: Notes, f: (v: string) => string) =>
  Object.fromEntries(Object.entries(n).map(([k, v]) => [k, f(v)])) as Notes;

/** The banner and the notes are one line each. */
const oneLine = (v: string) => v.replace(/\s+/g, " ").trim();

/** The goals as numbers; NaN for what is no amount. */
export const marksOf = (rows: MarkRow[]): RaiseMark[] =>
  rows.map((m) => ({ usd: readUsd(m.amount) ?? NaN, label: m.label.trim() }));

/** The closing time in unix seconds; null for none. */
export const closesAtOf = ({ text, at }: NonNullable<RaisePart["closes"]>): number | null =>
  text === localInput(at) ? at : fromLocalInput(text);

/** `from`: the draft the form started with. The goals and the closing time go only when they
 * changed. */
export function raisePayload(d: Draft, from?: Draft): RaisePayload {
  const p = raiseOf(d);
  const was = from?.raise;
  const marks = p.marks && marksOf(p.marks);
  const closesAt = p.closes && closesAtOf(p.closes);
  const same = was?.marks && JSON.stringify(marksOf(was.marks)) === JSON.stringify(marks);
  return {
    title: d.page.title.trim(),
    summary: d.page.summary.trim(),
    categories: [...d.categories],
    ...(p.draft === null ? {} : { draft: oneLine(p.draft) }),
    ...(marks && !same ? { marks } : {}),
    ...(closesAt !== null && closesAt !== was?.closes?.at ? { closesAt } : {}),
    notes: mapNotes(p.notes, oneLine),
    body: draftMd(p),
  };
}

/** The body the draft makes, or why it makes none. A heading typed inside a text can read as
 * a new line or question: the parts must come back as they went in. */
export function readDraft(d: RaisePart): { body: RaiseBody | null; error: string } {
  try {
    const body = parseRaiseBody(draftMd(d));
    const same = body.questions.length === d.questions.length &&
      body.budget.length + (body.beyond?.length ?? 0) === d.budget.length &&
      (body.example?.budget.length ?? -1) === (d.example.on ? d.example.budget.length : -1);
    return same ? { body, error: "" } : { body: null, error: HEADING };
  } catch (e) {
    return { body: null, error: (e as Error).message.replace(/^not a raise: /, "") };
  }
}

/** The body with the logos the page has now; a new team's comes with the save. */
export function withLogos(body: RaiseBody, logos: Record<string, string>): RaiseBody {
  const add = <T extends { tags: BudgetTag[] }>(x: T): T => ({
    ...x,
    tags: x.tags.map(({ name }) => ({ name, logoCid: logos[name] })),
  });
  const lines = (b: RaiseBody["budget"]) => b.map((l) => ({ ...add(l), items: l.items.map(add) }));
  return {
    ...body,
    budget: lines(body.budget),
    ...(body.example ? { example: { ...body.example, budget: lines(body.example.budget) } } : {}),
  };
}

/** Each note's line in the content file. */
const NOTE_LINES: Record<keyof Notes, string> = {
  goal: "goal_note",
  goalReached: "goal_note_reached",
  pledge: "pledge_note",
  pledgeReached: "pledge_note_reached",
  donate: "donate_note",
  donateReached: "donate_note_reached",
};

/** Lines of a file the form has no field for. */
const KEPT = ["slug", "safe", "forum", "pin", "videos", "video_thumbnail"];

/** The draft as the raise's content file: what the paste box shows, and what adds a new raise. */
export function raiseFile(d: Draft): string {
  const p = raiseOf(d);
  const at = p.closes && closesAtOf(p.closes);
  const block = (rows: string[]) => rows.map((r) => `\n  ${r}`).join("");
  const head: [string, string | null][] = [
    ["title", oneLine(d.page.title)],
    ["type", "raise"],
    ["status", "pending"],
    ["summary", oneLine(d.page.summary)],
    ["categories", d.categories.join(", ")],
    [
      "marks",
      p.marks &&
      block(p.marks.map((m) => `${tidyAmount(m.amount)} | ${oneLine(m.label)}`)),
    ],
    ["closes", at ? closesText(at) : null],
    ["draft", p.draft && oneLine(p.draft)],
    ...Object.entries(NOTE_LINES).map(([k, line]): [string, string] => [
      line,
      oneLine(p.notes[k as keyof Notes]),
    ]),
    ...Object.entries(p.keep ?? {}).map(([k, v]): [string, string] => [
      k,
      v.includes("\n") ? block(v.split("\n").filter(Boolean)) : v,
    ]),
  ];
  const lines = head.flatMap(([k, v]) =>
    v ? [v.startsWith("\n") ? `${k}:${v}` : `${k}: ${v}`] : []
  );
  return ["---", ...lines, "---", "", draftMd(p)].join("\n");
}

/** The draft a whole text makes: a raise's content file, or its text alone, which leaves the
 * lines at the top as they are. Throws with why it can't be read. */
export function pasteRaise(text: string, d: Draft): Draft {
  const clean = text.replace(/\r\n/g, "\n").trim();
  const file = readFrontMatter(clean);
  if (!file && clean.startsWith("---")) {
    throw new Error("the lines at the top have no closing ---");
  }
  const f = file?.fields;
  if (f?.type && f.type.toLowerCase() !== "raise") {
    throw new Error(`it is the file of another type, "${f.type}"`);
  }
  let body: RaiseBody;
  try {
    body = parseRaiseBody(file ? file.body : clean);
  } catch (e) {
    throw new Error((e as Error).message.replace(/^not a raise: /, ""));
  }
  const had = raiseOf(d);
  const p: RaisePart = { ...had, ...bodyFields(body) };
  if (!f) return { ...d, raise: p };
  if (had.marks && f.marks) {
    p.marks = f.marks.split("\n").filter(Boolean).map((row) => {
      const [amount, ...label] = row.split("|");
      return { id: newId(), amount: tidyAmount(amount), label: label.join("|").trim() };
    });
  }
  if (had.closes && f.closes) {
    const at = readCloses(f.closes);
    if (at === null) {
      throw new Error(`closes needs a time like "2028-03-20 18:00 UTC", got "${f.closes}"`);
    }
    // The file has no seconds: the same minute is the same time.
    const same = had.closes.at !== null && closesText(had.closes.at) === closesText(at);
    p.closes = same
      ? { text: localInput(had.closes.at), at: had.closes.at }
      : { text: localInput(at), at: had.closes.at };
  }
  // As an upload does: a note or a banner the file doesn't have is taken off.
  if (had.draft !== null) p.draft = f.draft ?? "";
  p.notes = Object.fromEntries(
    Object.entries(NOTE_LINES).map(([k, line]) => [k, f[line] ?? ""]),
  ) as Notes;
  if (had.keep) p.keep = Object.fromEntries(KEPT.flatMap((k) => f[k] ? [[k, f[k]]] : []));
  return {
    ...d,
    categories: f.categories
      ? normaliseCategories(f.categories.split(",").map((c) => c.trim()))
      : d.categories,
    page: { ...d.page, title: f.title || d.page.title, summary: f.summary || d.page.summary },
    raise: p,
  };
}

export const HEADING = "A line that starts with ## or ### would start a new part of the page. " +
  "Use bold, or #### for a smaller heading.";
export const AMOUNT = `Write an amount like "$1,000", or "$1,000 to $2,000".`;

const NOTE_KEYS = Object.keys(NOTE_LINES) as (keyof Notes)[];

/** Every rule for a raise, in the form's order, and the questions it must answer. The
 * categories have their own (useChecks). */
export function checkRaise(d: Draft): Findings & { required: string[] } {
  const p = raiseOf(d);
  const all: Finding[] = [];
  const req: string[] = [];
  const required = (field: string, value: string, msg: string) => {
    req.push(field);
    if (!value.trim()) all.push({ field, msg, kind: "missing" });
  };
  const wrong = (field: string, msg: string) => all.push({ field, msg, kind: "content" });
  const cap = (field: string, label: string, value: string, max: number) => {
    if (value.trim().length > max) all.push({ field, msg: tooLong(label, max), kind: "cap" });
  };
  const texts: [string, string][] = [];
  const text = (field: string, label: string, value: string) => {
    texts.push([field, value]);
    cap(field, label, value, LIMITS.SECTION_CHARS);
  };
  const lines = (rows: LineRow[], prefix: string, above: boolean) => {
    rows.forEach((l, i) => {
      const f = `${prefix}_${i}_`;
      const name = l.name.trim() || `Line ${i + 1}`;
      required(f + "name", l.name, `Line ${i + 1} needs a name.`);
      if (/\|/.test(l.name)) wrong(f + "name", "A name can't have a | in it.");
      required(f + "amount", l.amount, `${name} needs an amount.`);
      const ends = tidyAmount(l.amount).split(" to ").map(readUsd);
      const isAbove = l.amount.trim() === ABOVE;
      if (isAbove && above) {
        required(f + "text", l.text, `${name} needs a text.`);
        if (l.tags.trim() || l.each) wrong(f + "amount", "This line can't have teams or “each”.");
      } else if (l.amount.trim()) {
        if (ends.some((n) => n === null)) wrong(f + "amount", AMOUNT);
        else if (!ends.at(-1) || ends[0]! > ends.at(-1)!) {
          wrong(f + "amount", "The amount must be above $0, the lower one first.");
        }
      }
      text(f + "text", name, l.text);
    });
  };

  const { title, summary } = d.page;
  required("title", title, "Add a title.");
  cap("title", "Title", title, LIMITS.TITLE_CHARS);
  required("summary", summary, "Add the short summary.");
  cap("summary", "Short summary", summary, LIMITS.SUMMARY_CHARS);
  if (p.marks) {
    req.push("marks");
    const blank = !p.marks.some((m) => m.amount.trim());
    const problem = blank ? "Add the goals." : marksError(marksOf(p.marks));
    if (problem) all.push({ field: "marks", msg: problem, kind: blank ? "missing" : "content" });
  }
  if (p.closes) {
    required("closes", p.closes.text, "Set the closing time.");
    const at = closesAtOf(p.closes);
    if (at !== null && at !== p.closes.at && at * 1000 <= Date.now()) {
      wrong("closes", "The closing time must be in the future.");
    }
  }
  cap("draft", "Draft banner", p.draft ?? "", RAISE_NOTE_CHARS);
  required("intro", p.intro, `Write "${RAISE_HEADINGS.intro}".`);
  text("intro", RAISE_HEADINGS.intro, p.intro);
  required("why", p.why, `Write "${RAISE_HEADINGS.why}".`);
  text("why", RAISE_HEADINGS.why, p.why);
  if (!p.budget.some((l) => l.amount.trim() !== ABOVE)) {
    wrong("budget", "Add a budget line with an amount.");
  }
  lines(p.budget, "line", true);
  text("budget_note", NOTE, p.budgetNote);
  if (p.example.on) {
    required("ex_usd", p.example.usd, "The example needs a total.");
    if (p.example.usd.trim() && !readUsd(p.example.usd)) wrong("ex_usd", AMOUNT);
    if (!p.example.budget.length) wrong("example", "Add a line to the example, or remove it.");
    lines(p.example.budget, "ex", false);
    text("ex_note", "The example's note", p.example.note);
  }
  required("how", p.how, `Write "${RAISE_HEADINGS.how}".`);
  text("how", RAISE_HEADINGS.how, p.how);
  if (!p.questions.length) wrong("questions", "Add a question.");
  p.questions.forEach((q, i) => {
    required(`q_${i}_question`, q.question, `Question ${i + 1} is empty.`);
    required(`q_${i}_answer`, q.answer, `Question ${i + 1} needs an answer.`);
    text(`q_${i}_answer`, `The answer to question ${i + 1}`, q.answer);
  });
  for (const k of NOTE_KEYS) cap(`note_${k}`, "This note", p.notes[k], RAISE_NOTE_CHARS);

  if (!all.length) {
    const { body, error } = readDraft(p);
    const at = body ? [] : texts.filter(([, v]) => /^ {0,3}#{2,3}(?:\s|$)/m.test(v));
    for (const [field] of at) wrong(field, HEADING);
    if (!body && !at.length) wrong("", error);
  }
  const words = avoidedWords(
    [title, summary, p.draft ?? "", ...Object.values(p.notes), draftMd(p)].join("\n"),
  );
  return {
    errors: all,
    warnings: words.length
      ? [{ field: "", msg: `Words the site avoids for a raise: ${words.join(", ")}.` }]
      : [],
    required: req,
  };
}
