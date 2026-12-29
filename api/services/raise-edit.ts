/** A raise through the routes every initiative has (routes/initiatives.ts): what only a raise
 * has is read here, by the rules of its content file. Only admins get this far. */
import { HttpError } from "../lib/errors.ts";
import { assertSameRevision } from "../lib/initiative-identity.ts";
import { assertFields } from "../lib/body.ts";
import { capped, parseGoal } from "../lib/validate.ts";
import { MAX_SUMMARY, MAX_TITLE } from "../config.ts";
import type { Db } from "../db/mod.ts";
import type { Initiative } from "../db/types.ts";
import { readCategories } from "../../shared/categories.ts";
import { parseRaiseBody, type RaiseBody } from "../../shared/raise-body.ts";
import {
  capOf,
  marksError,
  type Raise,
  RAISE_NOTE_CHARS,
  type RaiseMark,
} from "../../shared/raise.ts";
import { parseInitiativeFile, withTagLogos } from "./content.ts";

/** What an edit of a raise may carry beside its title, summary and categories. */
export const RAISE_FIELDS = ["draft", "notes", "body", "closesAt", "marks"] as const;

/** A closing time further off than this is a slip, such as milliseconds. */
const CLOSES_WITHIN_SECS = 10 * 366 * 86_400;

const NOTE_KEYS = [
  "goal",
  "goalReached",
  "pledge",
  "pledgeReached",
  "donate",
  "donateReached",
] as const;

function text(raw: unknown, what: string): string {
  if (typeof raw !== "string") throw new HttpError(400, `Send ${what} as text.`);
  return raw.trim();
}
/** The same on one line, as a content file has it. */
const line = (raw: unknown, what: string) => text(raw, what).replace(/\s+/g, " ");

function readNotes(raw: unknown): Raise["notes"] {
  if (!raw || typeof raw !== "object") throw new HttpError(400, "Send the notes.");
  assertFields(raw, [...NOTE_KEYS], "notes.");
  const sent = raw as Record<string, unknown>;
  return Object.fromEntries(
    NOTE_KEYS.map((k) => [k, capped(line(sent[k], "every note"), RAISE_NOTE_CHARS, "A note")]),
  ) as Raise["notes"];
}

function assertOpen({ status }: Pick<Initiative, "status">) {
  if (status !== "pending" && status !== "approved") {
    throw new HttpError(403, "This initiative is no longer open for edits.");
  }
}

/** Marks as sent, labels trimmed and amounts in whole cents; 400 when they can't be a raise's. */
function readMarks(raw: unknown): RaiseMark[] {
  if (!Array.isArray(raw)) throw new HttpError(400, "Send the marks as a list.");
  const marks = raw.map((m) => {
    if (typeof m?.usd !== "number" || typeof m.label !== "string") {
      throw new HttpError(400, "Every mark needs an amount and a label.");
    }
    assertFields(m, ["usd", "label"], "marks.");
    return { usd: Math.round(m.usd * 100) / 100, label: m.label.trim() };
  });
  const problem = marksError(marks) ?? parseGoal(marks.at(-1)!.usd)[1];
  if (problem) throw new HttpError(400, problem);
  return marks;
}

type RaiseRow = Pick<Initiative, "status"> & { raise: Raise };

/** The closing time and the marks as sent, checked: what they make of a row, which throws
 * when it can't change them any more. Null when neither was sent. */
export function readSettings(
  { closesAt, marks: sent }: Record<string, unknown>,
  now: number,
) {
  if (closesAt === undefined && sent === undefined) return null;
  if (closesAt !== undefined) {
    if (typeof closesAt !== "number" || !Number.isInteger(closesAt)) {
      throw new HttpError(400, "Send the closing time in Unix seconds.");
    }
    if (closesAt <= now) {
      throw new HttpError(400, "The closing time must be in the future.");
    }
    if (closesAt > now + CLOSES_WITHIN_SECS) {
      throw new HttpError(400, "The closing time must be within ten years.");
    }
  }
  const marks = sent === undefined ? undefined : readMarks(sent);
  return ({ status, raise }: RaiseRow) => {
    if (raise.final) throw new HttpError(409, "This raise is closed for good.");
    if (marks && status !== "pending") {
      throw new HttpError(409, "The marks are fixed once a raise is approved.");
    }
    const changed: Raise = {
      ...raise,
      ...(closesAt === undefined ? {} : { closesAt }),
      ...(marks ? { marks } : {}),
    };
    return { raise: changed, ...(marks ? { goalUsd: capOf(changed) } : {}) };
  };
}

const logoOf = (db: Db) => async (name: string) => (await db.logos.get(name))?.cid ?? null;

/** A new raise from its content file's text, private until an admin approves it. */
export async function addRaise(db: Db, text: unknown, author: string): Promise<Initiative> {
  if (typeof text !== "string" || !text.trim()) {
    throw new HttpError(400, "Send the raise's content file as text.");
  }
  try {
    const fields = parseInitiativeFile(text);
    if (fields.type !== "raise") throw new Error("type: this is no raise");
    fields.raiseBody = await withTagLogos(fields.raiseBody!, undefined, logoOf(db));
    return await db.initiatives.addRaise(fields, { author, source: "admin" });
  } catch (e) {
    throw e instanceof HttpError ? e : new HttpError(400, (e as Error).message);
  }
}

/** Everything the edit page has: the title, the categories, the text and the notes, and the
 * goals and closing time when they changed. The text is a new revision; `body.revision` is the
 * one the admin started from. `revision` is null when only the rest changed. */
export async function reviseRaise(
  db: Db,
  initiative: Initiative,
  body: Record<string, unknown>,
  author: string,
) {
  const title = capped(line(body.title, "the title"), MAX_TITLE, "Title");
  const summary = capped(text(body.summary, "the short summary"), MAX_SUMMARY, "Short summary");
  if (!title || !summary) throw new HttpError(400, "A raise needs a title and a short summary.");
  // Left out once the raise is approved: its page has no banner, and it stays as it is.
  const banner = body.draft === undefined
    ? null
    : capped(line(body.draft, "the draft banner"), RAISE_NOTE_CHARS, "Draft banner");
  const notes = readNotes(body.notes);
  let raiseBody: RaiseBody;
  try {
    raiseBody = parseRaiseBody(text(body.body, "the text"));
  } catch (e) {
    throw e instanceof HttpError ? e : new HttpError(400, (e as Error).message);
  }
  raiseBody = await withTagLogos(
    raiseBody,
    initiative.raiseBody,
    logoOf(db),
  );
  const [categories, categoryErr] = body.categories === undefined
    ? [undefined, null]
    : readCategories(body.categories);
  if (categoryErr) throw new HttpError(400, categoryErr);
  const settings = readSettings(body, db.now());
  // Refused here too, so what can't change any more doesn't leave the text half saved.
  settings?.(initiative as RaiseRow);
  const { revision } = await db.initiatives.revise(
    initiative.id,
    { title, summary, details: "", raiseBody, ...(categories ? { categories } : {}) },
    { author, source: "admin" },
    (row) => {
      assertOpen(row);
      assertSameRevision(row, body.revision);
      return false;
    },
  );
  let noted = false;
  await db.initiatives.changeRaise(initiative.id, (row) => {
    assertOpen(row);
    const { raise, ...set } = settings?.(row) ?? { raise: row.raise };
    const draft = banner ?? raise.draft;
    noted = Boolean(settings) || raise.draft !== draft ||
      NOTE_KEYS.some((k) => raise.notes[k] !== notes[k]);
    return noted ? { ...set, raise: { ...raise, draft, notes } } : null;
  });
  if (!revision && !noted) throw new HttpError(400, "Nothing changed.");
  return { revision, initiative: (await db.initiatives.get(initiative.id))! };
}
