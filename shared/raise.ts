/** The state of a raise, worked out here once for the API, the pages and the admin. */
import { usd } from "./draft/amount.ts";

export interface RaiseMark {
  usd: number;
  label: string;
}

export interface Raise {
  /** Ascending: the first is the minimum, the last the cap. */
  marks: RaiseMark[];
  /** Unix seconds. */
  closesAt: number;
  /** Banner text, "" for none. */
  draft: string;
  notes: { pledge: string; pledgeReached: string; donate: string; donateReached: string };
  /** From the content file; only fills in the admin form. */
  proposedSafe: string;
  minimumReachedAt: number | null;
  /** The highest mark reached, as an index; -1 for none. Never goes down. */
  topMark: number;
  final: { at: number; totalUsd: number; reached: boolean } | null;
}

export type RaiseState = "open" | "reached" | "full" | "closing" | "closed" | "missed";

export const minimumOf = (r: Raise): number => r.marks[0].usd;
export const capOf = (r: Raise): number => r.marks[r.marks.length - 1].usd;

export function raiseState(r: Raise, totalUsd: number, now: number): RaiseState {
  if (r.final) return r.final.reached ? "closed" : "missed";
  if (now >= r.closesAt) return "closing";
  if (totalUsd >= capOf(r)) return "full";
  return r.minimumReachedAt === null ? "open" : "reached";
}

export const takesMoney = (s: RaiseState): boolean => s === "open" || s === "reached";

export const needsConfirming = (r: Raise, totalUsd: number): boolean =>
  totalUsd >= minimumOf(r) && r.minimumReachedAt === null && !r.final;

/** The highest mark reached, as an index; -1 until the minimum is confirmed. A total that dips takes none back. */
export function reachedMark(r: Raise, totalUsd: number): number {
  if (r.minimumReachedAt === null) return -1;
  const passed = r.marks.filter((m) => m.usd <= totalUsd).length - 1;
  return Math.max(r.topMark, passed, 0);
}

/**
 * The stage being raised now; its bar runs from 0 to `endUsd`, and `startUsd` is
 * where the stage before it ended. Marks in a row with one label make one stage.
 */
export function currentStage(
  r: Raise,
  totalUsd: number,
): { startUsd: number; endUsd: number; marks: number[] } {
  const reached = reachedMark(r, totalUsd);
  const ends = r.marks.flatMap((m, i) => m.label === r.marks[i + 1]?.label ? [] : [i]);
  const next = ends.findIndex((i) => i > reached);
  const stage = next < 0 ? ends.length - 1 : next;
  return {
    startUsd: stage ? r.marks[ends[stage - 1]].usd : 0,
    endUsd: r.marks[ends[stage]].usd,
    marks: r.marks.slice(0, ends[stage] + 1).map((m) => m.usd),
  };
}

/** What follows the total: "raised of $1,000", "raised. Next goal: $3,000". */
export function goalText(r: Raise, totalUsd: number, state: RaiseState): string {
  if (!takesMoney(state)) return "raised";
  const last = r.marks.length - 1;
  const next = Math.min(reachedMark(r, totalUsd) + 1, last);
  const goal = usd(r.marks[next].usd);
  if (next === 0) return `raised of ${goal}`;
  return `raised. ${next === last ? "Maximum" : "Next goal"}: ${goal}`;
}

/** How far adding `addUsd` would go past the cap, to the cent; 0 when it fits. */
export function overCapBy(r: Raise, totalUsd: number, addUsd: number): number {
  const cents = (n: number) => Math.round(n * 100);
  return Math.max(0, cents(totalUsd) + cents(addUsd) - cents(capOf(r))) / 100;
}

/** Why these marks can't be a raise's, or null when they can. */
export function marksError(marks: RaiseMark[]): string | null {
  if (marks.length < 2 || marks.length > 6) return "A raise has 2 to 6 marks.";
  if (marks.some((m) => !Number.isFinite(m.usd) || m.usd <= 0)) {
    return "Every mark needs an amount above zero.";
  }
  if (marks.some((m, i) => i > 0 && m.usd <= marks[i - 1].usd)) {
    return "Each mark must be higher than the one before.";
  }
  if (marks.some((m) => !m.label.trim() || m.label.length > 40)) {
    return "Every mark needs a label of 1 to 40 characters.";
  }
  return null;
}
