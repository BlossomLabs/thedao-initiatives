/** Admin actions on an initiative that go beyond its text and status: which existing Safe
 * its donations go to, its address on the site and, for a raise, its preview password, its
 * settings and its result. */
import { Hono } from "hono";
import type { Deps, Vars } from "../middleware/context.ts";
import { requireAdmin, requireRecentAuth } from "../middleware/auth.ts";
import { auditContext } from "../services/audit.ts";
import { initiativeOr404 } from "../lib/initiative-identity.ts";
import { assertFields, jsonBody } from "../lib/body.ts";
import { HttpError } from "../lib/errors.ts";
import { capped, parseGoal } from "../lib/validate.ts";
import { MAX_SUMMARY, MAX_TITLE } from "../config.ts";
import { readCategories } from "../../shared/categories.ts";
import { withTagLogos } from "../services/content.ts";
import { parseRaiseBody, type RaiseBody } from "../../shared/raise-body.ts";
import { raiseJson } from "../lib/json.ts";
import { isPrivate, previewLock } from "../lib/preview-lock.ts";
import { raiseMoney } from "../services/raise-money.ts";
import {
  capOf,
  marksError,
  type Raise,
  RAISE_NOTE_CHARS,
  type RaiseMark,
} from "../../shared/raise.ts";
import type { Initiative } from "../db/types.ts";
import {
  CHANGED_AGAIN,
  checkChosenSafe,
  checkSafe,
  readSigners,
  sameSigners,
} from "../services/existing-safe.ts";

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

export function raiseAdminRoutes(deps: Deps) {
  const r = new Hono<Vars>();
  const { db, chain } = deps;
  const recent = requireRecentAuth(deps.now);
  const lock = previewLock(deps);
  const money = raiseMoney(deps);
  r.use("*", requireAdmin);

  /** The closing time and the marks as sent, checked: what they make of a row, which throws
   * when it can't change them any more. Null when neither was sent. */
  function readSettings({ closesAt, marks: sent }: Record<string, unknown>) {
    if (closesAt === undefined && sent === undefined) return null;
    if (closesAt !== undefined) {
      if (typeof closesAt !== "number" || !Number.isInteger(closesAt)) {
        throw new HttpError(400, "Send the closing time in Unix seconds.");
      }
      if (closesAt <= deps.now()) {
        throw new HttpError(400, "The closing time must be in the future.");
      }
      if (closesAt > deps.now() + CLOSES_WITHIN_SECS) {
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

  /** A Safe as it is on-chain now, for an admin to look at before choosing it. Without an
   * address: the existing Safe the initiative has. */
  r.get("/initiatives/:id/safe-facts", async (c) => {
    const initiative = await initiativeOr404(db, c.req.param("id"));
    const address = c.req.query("address");
    return c.json(
      address === undefined
        ? await checkChosenSafe(chain, initiative)
        : await checkSafe(chain, address.trim()),
    );
  });

  /** Use an existing Safe. It is read again here: the threshold and owners sent only say
   * what the admin saw and agreed to. */
  r.post("/initiatives/:id/safe", recent, async (c) => {
    const { address, threshold, owners } = await jsonBody(c, ["address", "threshold", "owners"]);
    const initiative = await initiativeOr404(db, c.req.param("id"), true);
    auditContext(c, { target: initiative.id });
    const seen = readSigners({ threshold, owners });
    const { facts, problem } = await checkSafe(chain, address);
    if (problem) throw new HttpError(400, problem);
    if (!sameSigners(facts, seen)) throw new HttpError(409, CHANGED_AGAIN);
    const safe = {
      version: facts.version!,
      threshold: facts.threshold,
      owners: facts.owners,
      creationVerified: true,
    };
    const next = await db.initiatives.bindSafe(initiative.id, facts.address, safe);
    auditContext(c, { safe });
    return c.json({ safeAddress: next.safeAddress, safe });
  });

  /** Its page moves to /<slug>, and the address it had leads there. */
  r.put("/initiatives/:id/slug", recent, async (c) => {
    const { slug } = await jsonBody(c, ["slug"]);
    const initiative = await initiativeOr404(db, c.req.param("id"), true);
    auditContext(c, { target: initiative.id });
    if (typeof slug !== "string") throw new HttpError(400, "Send the address as text.");
    const next = await db.initiatives.setSlug(initiative.id, slug.trim());
    return c.json({ slug: next.slug, rootPath: true });
  });

  /** A new preview password: access with the old one ends. It is in no answer and no log. */
  r.put("/initiatives/:id/preview-password", recent, async (c) => {
    c.header("Cache-Control", "no-store");
    const { password } = await jsonBody(c, ["password"]);
    const initiative = await raiseOr400(c.req.param("id"));
    auditContext(c, { target: initiative.id });
    if (!isPrivate(initiative)) {
      throw new HttpError(409, "Only a raise that isn't approved yet has a preview password.");
    }
    if (typeof password !== "string") throw new HttpError(400, "Send a password.");
    await lock.set(initiative.id, password);
    return c.json(await lock.status(initiative.id));
  });

  /** The closing time, until the raise is closed for good, and the marks, until it is
   * approved. Its goal is always the last mark. */
  r.patch("/initiatives/:id/raise", recent, async (c) => {
    const body = await jsonBody(c, ["closesAt", "marks"]);
    const initiative = await raiseOr400(c.req.param("id"));
    auditContext(c, { target: initiative.id });
    const settings = readSettings(body);
    if (!settings) throw new HttpError(400, "Send a closing time or marks.");
    const next = await db.initiatives.changeRaise(initiative.id, (row) => settings(row));
    return c.json(await raiseAnswer(next!));
  });

  /** What the edit page has: the title, the categories, the text and the notes, read as a
   * content file's are, and the goals and closing time when they changed. The text is a new
   * revision; `revision` is the one the admin started from. */
  r.put("/initiatives/:id/raise/text", recent, async (c) => {
    const body = await jsonBody(c, [
      "revision",
      "title",
      "summary",
      "categories",
      "draft",
      "notes",
      "body",
      "closesAt",
      "marks",
    ]);
    const initiative = await raiseOr400(c.req.param("id"));
    auditContext(c, { target: initiative.id });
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
      async (name) => (await db.logos.get(name))?.cid ?? null,
    );
    const [categories, categoryErr] = body.categories === undefined
      ? [undefined, null]
      : readCategories(body.categories);
    if (categoryErr) throw new HttpError(400, categoryErr);
    const settings = readSettings(body);
    // Refused here too, so what can't change any more doesn't leave the text half saved.
    settings?.(initiative as RaiseRow);
    const { revision } = await db.initiatives.revise(
      initiative.id,
      { title, summary, details: "", raiseBody, ...(categories ? { categories } : {}) },
      { author: c.var.user!.address, source: "admin" },
      (row) => {
        assertOpen(row);
        if (row.revision !== body.revision) {
          throw new HttpError(
            409,
            "Someone else changed this text after you opened it. Copy what you wrote, reload the page and make your edit again.",
          );
        }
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
    return c.json({ revision: revision?.n ?? initiative.revision });
  });

  /** The minimum was reached: pledges come due. `totalUsd` is what the admin saw, and
   * `seen` the ids of the `possibleDoubles` shown with it. */
  r.post("/initiatives/:id/raise/confirm-minimum", recent, async (c) => {
    const { totalUsd, seen } = await jsonBody(c, ["totalUsd", "seen"]);
    const initiative = await raiseOr400(c.req.param("id"));
    auditContext(c, { target: initiative.id });
    const saw = { totalUsd: readTotal(totalUsd), doubles: readSeen(seen) };
    return c.json(await raiseAnswer(await money.confirmMinimum(initiative, saw)));
  });

  /** Close it for good, at the total and with the result the admin saw. */
  r.post("/initiatives/:id/raise/close", recent, async (c) => {
    const { totalUsd, reached, seen } = await jsonBody(c, ["totalUsd", "reached", "seen"]);
    const initiative = await raiseOr400(c.req.param("id"));
    auditContext(c, { target: initiative.id });
    if (typeof reached !== "boolean") {
      throw new HttpError(400, "Say whether the raise reached its minimum.");
    }
    const saw = { totalUsd: readTotal(totalUsd), doubles: readSeen(seen) };
    return c.json(await raiseAnswer(await money.close(initiative, saw, reached)));
  });

  async function raiseOr400(id: string): Promise<Initiative> {
    const initiative = await initiativeOr404(db, id, true);
    if (initiative.type !== "raise") throw new HttpError(400, "Not a raise.");
    return initiative;
  }

  function readTotal(totalUsd: unknown): number {
    if (typeof totalUsd !== "number" || !(totalUsd >= 0)) {
      throw new HttpError(400, "Send the total you saw.");
    }
    return totalUsd;
  }

  function readSeen(seen: unknown): string[] {
    if (seen === undefined) return [];
    if (!Array.isArray(seen) || !seen.every((x) => typeof x === "string")) {
      throw new HttpError(400, "Send the ids of the possible doubles you saw.");
    }
    return seen;
  }

  const raiseAnswer = async (r: Initiative) => ({
    goalUsd: r.goalUsd,
    raise: raiseJson(r, (await deps.funding.summary(r)).total, deps.now()),
  });

  return r;
}
