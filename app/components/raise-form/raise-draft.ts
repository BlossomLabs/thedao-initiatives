/** A raise's text as the form holds it, and back to the Markdown its file has: the server and
 * this form read it with the same parser. */
import { type Finding, type Findings, LIMITS, tooLong, usd } from "@shared/draft/mod";
import { type Raise, RAISE_NOTE_CHARS } from "@shared/raise";
import {
  ABOVE,
  type BudgetLine,
  budgetLineText,
  budgetRange,
  EXAMPLE,
  NOTE,
  parseRaiseBody,
  RAISE_HEADINGS,
  type RaiseBody,
  readUsd,
} from "@shared/raise-body";
import { readFrontMatter } from "@shared/front-matter";
import { avoidedWords } from "@shared/raise-words";
import type { FieldFindings } from "~/components/initiative-form/useChecks";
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
type Notes = Raise["notes"];
export interface RaiseDraft {
  title: string;
  summary: string;
  /** The banner while it is pending; null once approved, when the page no longer has it. */
  draft: string | null;
  notes: Notes;
  intro: string;
  why: string;
  how: string;
  budget: LineRow[];
  budgetNote: string;
  example: { on: boolean; usd: string; note: string; budget: LineRow[] };
  questions: QuestionRow[];
}

/** What the server takes. */
export interface RaisePayload {
  title: string;
  summary: string;
  /** Left out, it stays as it is. */
  draft?: string;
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

export const fromRaise = (
  r: Pick<Initiative, "title" | "summary" | "status" | "approvedAt">,
  raise: Pick<PageRaise, "draft" | "notes">,
  body: RaiseBody,
): RaiseDraft => ({
  title: r.title,
  summary: r.summary,
  draft: r.status !== "approved" && !r.approvedAt ? raise.draft : null,
  notes: { ...raise.notes },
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

export function draftMd(d: RaiseDraft): string {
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

export const raisePayload = (d: RaiseDraft): RaisePayload => ({
  title: d.title.trim(),
  summary: d.summary.trim(),
  ...(d.draft === null ? {} : { draft: oneLine(d.draft) }),
  notes: mapNotes(d.notes, oneLine),
  body: draftMd(d),
});

/** The body the draft makes, or why it makes none. A heading typed inside a text can read as
 * a new line or question: the parts must come back as they went in. */
export function readDraft(d: RaiseDraft): { body: RaiseBody | null; error: string } {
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

/** Each note's line in the content file. */
const NOTE_LINES: Record<keyof Notes, string> = {
  goal: "goal_note",
  goalReached: "goal_note_reached",
  pledge: "pledge_note",
  pledgeReached: "pledge_note_reached",
  donate: "donate_note",
  donateReached: "donate_note_reached",
};

/** The draft a whole text pasted at once makes: a raise's content file, or its text alone,
 * which leaves the title, the short summary, the banner and the notes. Throws with why it
 * can't be read. */
export function pasteDraft(text: string, d: RaiseDraft): RaiseDraft {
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
  // As an upload does: a note or a banner the file doesn't have is taken off.
  const notes = f
    ? Object.fromEntries(
      Object.entries(NOTE_LINES).map(([k, line]) => [k, f[line] ?? ""]),
    ) as Notes
    : d.notes;
  return {
    ...fromRaise(
      {
        title: f?.title || d.title,
        summary: f?.summary || d.summary,
        status: "pending",
        approvedAt: null,
      },
      { draft: "", notes },
      body,
    ),
    draft: f && d.draft !== null ? f.draft ?? "" : d.draft,
  };
}

export const HEADING = "A line that starts with ## or ### would start a new part of the page. " +
  "Use bold, or #### for a smaller heading.";
export const AMOUNT = `Write an amount like "$1,000", or "$1,000 to $2,000".`;

const NOTE_KEYS = Object.keys(NOTE_LINES) as (keyof Notes)[];

export interface RaiseChecks extends Findings {
  byField: Map<string, FieldFindings>;
  required: { answered: number; total: number };
  /** The page this draft makes; null while something is wrong with it. */
  body: RaiseBody | null;
}

/** Every rule, in the form's order. "missing" ones are left out until the first save. */
export function checkRaise(d: RaiseDraft, submitted: boolean): RaiseChecks {
  const all: Finding[] = [];
  let total = 0, answered = 0;
  const required = (field: string, value: string, msg: string) => {
    total++;
    if (value.trim()) answered++;
    else all.push({ field, msg, kind: "missing" });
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
  const lines = (rows: LineRow[], p: string, above: boolean) => {
    rows.forEach((l, i) => {
      const f = `${p}_${i}_`;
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

  required("title", d.title, "Add a title.");
  cap("title", "Title", d.title, LIMITS.TITLE_CHARS);
  required("summary", d.summary, "Add the short summary.");
  cap("summary", "Short summary", d.summary, LIMITS.SUMMARY_CHARS);
  cap("draft", "Draft banner", d.draft ?? "", RAISE_NOTE_CHARS);
  for (const k of NOTE_KEYS) cap(`note_${k}`, "This note", d.notes[k], RAISE_NOTE_CHARS);
  required("intro", d.intro, `Write "${RAISE_HEADINGS.intro}".`);
  text("intro", RAISE_HEADINGS.intro, d.intro);
  required("why", d.why, `Write "${RAISE_HEADINGS.why}".`);
  text("why", RAISE_HEADINGS.why, d.why);
  if (!d.budget.some((l) => l.amount.trim() !== ABOVE)) {
    wrong("budget", "Add a budget line with an amount.");
  }
  lines(d.budget, "line", true);
  text("budget_note", NOTE, d.budgetNote);
  if (d.example.on) {
    required("ex_usd", d.example.usd, "The example needs a total.");
    if (d.example.usd.trim() && !readUsd(d.example.usd)) wrong("ex_usd", AMOUNT);
    if (!d.example.budget.length) wrong("example", "Add a line to the example, or remove it.");
    lines(d.example.budget, "ex", false);
    text("ex_note", "The example's note", d.example.note);
  }
  required("how", d.how, `Write "${RAISE_HEADINGS.how}".`);
  text("how", RAISE_HEADINGS.how, d.how);
  if (!d.questions.length) wrong("questions", "Add a question.");
  d.questions.forEach((q, i) => {
    required(`q_${i}_question`, q.question, `Question ${i + 1} is empty.`);
    required(`q_${i}_answer`, q.answer, `Question ${i + 1} needs an answer.`);
    text(`q_${i}_answer`, `The answer to question ${i + 1}`, q.answer);
  });

  const { body, error } = readDraft(d);
  if (!all.length && !body) {
    const at = texts.filter(([, v]) => /^ {0,3}#{2,3}(?:\s|$)/m.test(v));
    if (at.length) { for (const [field] of at) wrong(field, HEADING); }
    else wrong("", error);
  }
  const p = raisePayload(d);
  const words = avoidedWords(
    [p.title, p.summary, p.draft ?? "", ...Object.values(p.notes), p.body].join("\n"),
  );
  const warnings: Finding[] = words.length
    ? [{ field: "", msg: `Words the site avoids for a raise: ${words.join(", ")}.` }]
    : [];

  const errors = all.filter((e) => submitted || e.kind !== "missing");
  const byField = new Map<string, FieldFindings>();
  for (const e of errors) {
    const f = byField.get(e.field) ?? { errors: [], warnings: [] };
    f.errors.push(e.msg);
    byField.set(e.field, f);
  }
  return {
    errors,
    warnings,
    byField,
    required: { answered, total },
    body: all.length ? null : body,
  };
}
