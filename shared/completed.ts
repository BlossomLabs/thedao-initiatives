/** The milestones an admin marked completed: one line per milestone in the admin's box
 * ("- [x] Compiler support | https://…"), kept apart from the initiative's text so that no
 * edit of it wipes a mark. A mark finds its milestone by name. */
import type { Milestone } from "./draft/types.ts";

export interface Completed {
  name: string;
  /** https link, or "". */
  link: string;
  /** Which of the milestones with this name, from 0; absent for the first. */
  nth?: number;
  /** How many had this name when it was marked; absent for one. With another number of them
   * now, nobody can tell which it was, and the mark matches none. */
  of?: number;
}

const LINE = /^(?:[-*+]\s*)?\[([ xX]?)\]\s*(.+)$/;
const plain = (name: string) => name.trim().replace(/\s+/g, " ");
const markKey = (name: string, nth = 0, of = 1) => `${nth}/${of}:${plain(name)}`;

/** Each milestone with its key: its name, which of that name it is, and of how many. */
function keyed(milestones: Milestone[]) {
  const names = milestones.map((m) => plain(m.name));
  return milestones.map((m, i) => {
    const nth = names.slice(0, i).filter((n) => n === names[i]).length;
    const of = names.filter((n) => n === names[i]).length;
    return { m, nth, of, key: markKey(m.name, nth, of) };
  });
}

const byKey = (completed: readonly Completed[]) =>
  new Map(completed.map((c) => [markKey(c.name, c.nth, c.of), c]));

/** The box as marks, or an Error that says which line is wrong. A milestone without a line is
 * not completed. The links are as typed: the API checks them. */
export function parseCompleted(
  raw: string,
  milestones: Milestone[],
  topup: boolean,
): Completed[] {
  const rows = keyed(milestones);
  const count = (name: string) => rows.filter((r) => plain(r.m.name) === plain(name)).length;
  const lines = new Map<string, number>();
  const marks = new Map<string, string>();
  for (const line of raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const found = LINE.exec(line);
    if (!found) {
      throw new Error(
        `Milestones: each line is like “- [x] Name | https://…”. Got “${line.slice(0, 80)}”.`,
      );
    }
    const ticked = found[1].toLowerCase() === "x";
    let name = plain(found[2]);
    let link = "";
    // A name may have a | of its own.
    const bar = found[2].lastIndexOf("|");
    if (!count(name) && bar >= 0) {
      name = plain(found[2].slice(0, bar));
      link = found[2].slice(bar + 1).trim();
    }
    if (!count(name)) {
      throw new Error(`Milestones: no milestone is called “${name.slice(0, 150)}”.`);
    }
    const nth = lines.get(name) ?? 0;
    if (nth >= count(name)) throw new Error(`Milestones: “${name}” is listed twice.`);
    lines.set(name, nth + 1);
    if (link && !ticked) throw new Error(`Milestones: “${name}” has a link but no x.`);
    if (ticked) marks.set(markKey(name, nth, count(name)), link);
  }
  return rows.flatMap(({ m, nth, of, key }) => {
    const link = marks.get(key);
    if (topup && m.done) {
      if (link === undefined || (!link && m.link)) {
        throw new Error(
          `Milestones: “${m.name}” is marked done in the text. Change it on the edit page.`,
        );
      }
      // The text says it already.
      if (link === m.link) return [];
    }
    return link === undefined
      ? []
      : [{ name: m.name, link, ...(nth ? { nth } : {}), ...(of > 1 ? { of } : {}) }];
  });
}

/** The milestones as readers see them: done when an admin marked them, or, on a top-up, when
 * the text says so. The mark's link wins over the text's. */
export function withCompleted(
  milestones: Milestone[],
  completed: readonly Completed[],
  topup: boolean,
): Milestone[] {
  const marks = byKey(completed);
  return keyed(milestones).map(({ m, key }) => {
    const mark = marks.get(key);
    const inText = topup && m.done;
    return {
      ...m,
      done: inText || Boolean(mark),
      link: mark?.link || (inText ? m.link : ""),
    };
  });
}

/** The marks whose milestone is still in the text under that name. */
export function matchedCompleted(
  milestones: Milestone[],
  completed: readonly Completed[],
): Completed[] {
  const keys = new Set(keyed(milestones).map((r) => r.key));
  return completed.filter((c) => keys.has(markKey(c.name, c.nth, c.of)));
}

const lineOf = (done: boolean, name: string, link: string) =>
  `- [${done ? "x" : " "}] ${plain(name)}${link ? ` | ${link}` : ""}`;

/** The box: every milestone in order, then the marks that lost theirs to a new name. */
export function completedLines(
  milestones: Milestone[],
  completed: readonly Completed[],
  topup: boolean,
): string[] {
  const matched = new Set(matchedCompleted(milestones, completed));
  return [
    ...withCompleted(milestones, completed, topup).map((m) => lineOf(m.done, m.name, m.link)),
    ...completed.filter((c) => !matched.has(c)).map((c) => lineOf(true, c.name, c.link)),
  ];
}
