/** The state of a raise, worked out here once for the API, the pages and the admin. */
import { usd } from "./draft/amount.ts";

export interface RaiseMark {
  usd: number;
  label: string;
}

/** The longest the draft banner and each note can be. */
export const RAISE_NOTE_CHARS = 500;

export interface Raise {
  /** Ascending: the first is the minimum, the last the cap. */
  marks: RaiseMark[];
  /** Unix seconds. */
  closesAt: number;
  /** Banner text, "" for none. */
  draft: string;
  /** What the page says, each with its text once the minimum is reached: `goal` is at the foot of
   * the progress box, the others by their buttons. */
  notes: {
    goal: string;
    goalReached: string;
    pledge: string;
    pledgeReached: string;
    donate: string;
    donateReached: string;
  };
  /** From the content file; only fills in the admin form. */
  proposedSafe: string;
  minimumReachedAt: number | null;
  /** The highest mark reached, as an index; -1 for none. Never goes down. */
  topMark: number;
  final: { at: number; totalUsd: number; reached: boolean } | null;
}

/** What a page gets: everything but the proposed Safe, which only the admins see. */
export type RaiseFacts = Omit<Raise, "proposedSafe">;

export type RaiseState = "open" | "reached" | "full" | "closing" | "closed" | "missed";

/** A closing time as a content file has it: "2028-03-20 18:00 UTC". */
export const closesText = (secs: number): string =>
  new Date(secs * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** The same back as unix seconds; null for anything else. */
export function readCloses(raw: string): number | null {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC$/.exec(raw);
  const at = m ? Date.parse(`${m[1]}T${m[2]}:00Z`) : NaN;
  // Date.parse rolls February 30 over into March.
  if (Number.isNaN(at) || !new Date(at).toISOString().startsWith(`${m![1]}T${m![2]}`)) return null;
  return at / 1000;
}

export const minimumOf = (r: RaiseFacts): number => r.marks[0].usd;
export const capOf = (r: RaiseFacts): number => r.marks[r.marks.length - 1].usd;

export function raiseState(r: RaiseFacts, totalUsd: number, now: number): RaiseState {
  if (r.final) return r.final.reached ? "closed" : "missed";
  if (now >= r.closesAt) return "closing";
  if (totalUsd >= capOf(r)) return "full";
  return r.minimumReachedAt === null ? "open" : "reached";
}

export const takesMoney = (s: RaiseState): boolean => s === "open" || s === "reached";

export const needsConfirming = (r: RaiseFacts, totalUsd: number): boolean =>
  totalUsd >= minimumOf(r) && r.minimumReachedAt === null && !r.final;

/** The highest mark reached, as an index; -1 until the minimum is confirmed. A total that dips takes none back. */
export function reachedMark(r: RaiseFacts, totalUsd: number): number {
  if (r.minimumReachedAt === null) return -1;
  const passed = r.marks.filter((m) => m.usd <= totalUsd).length - 1;
  return Math.max(r.topMark, passed, 0);
}

/** The goal a raise is at: the first one not reached yet, or the last once all are. */
export const nextMark = (r: RaiseFacts, totalUsd: number): RaiseMark =>
  r.marks[Math.min(reachedMark(r, totalUsd) + 1, r.marks.length - 1)];

/** The sentence under a raise's progress: until its minimum is confirmed, then another one
 * until it reaches its last goal before the maximum; "" for none. */
export function goalNote(r: RaiseFacts, totalUsd: number, state: RaiseState): string {
  if (state === "open") return r.notes.goal;
  if (state !== "reached") return "";
  return reachedMark(r, totalUsd) < r.marks.length - 2 ? r.notes.goalReached : "";
}

/** What follows the total: "raised of $1,000", "raised. Next goal: $3,000". */
export function goalText(r: RaiseFacts, totalUsd: number, state: RaiseState): string {
  if (!takesMoney(state)) return "raised";
  const next = nextMark(r, totalUsd);
  const goal = usd(next.usd);
  if (next === r.marks[0]) return `raised of ${goal}`;
  return `raised. ${next === r.marks.at(-1) ? "Maximum" : "Next goal"}: ${goal}`;
}

/** A raise's money as shown: rounded down, so it never reads as a goal it has not met.
 * Whole dollars, and cents under $1,000. */
export const shownUsd = (n: number): number =>
  n >= 1000 ? Math.floor(n) : Math.floor(n * 100 + 1e-6) / 100;

/** A mark in a few characters, never rounded: "$1M", "$1.25M", "$750k", "$1,234.50". */
export function shortMark(n: number): string {
  if (n >= 1_000_000 && n % 10_000 === 0) return `$${n / 1_000_000}M`;
  return n >= 1000 && n < 1_000_000 && n % 1000 === 0 ? `$${n / 1000}k` : usd(n);
}

/** "$1M minimum goal reached." (`short`), "$1,000,000 minimum goal reached."; the last
 * mark: "This raise reached its maximum." */
export function markReachedText(r: RaiseFacts, i: number, short = true): string {
  if (i === r.marks.length - 1) return "This raise reached its maximum.";
  const { usd: amount, label } = r.marks[i];
  const kind = label.toLowerCase().replace(/^our /, "");
  return `${short ? shortMark(amount) : usd(amount)} ${kind} goal reached.`;
}

/** The total a raise shows. Once it closed as reached, the one that was confirmed, whatever
 * the ETH price does later. */
export const shownTotal = (r: RaiseFacts, totalUsd: number, state: RaiseState): number =>
  state === "closed" && r.final ? r.final.totalUsd : totalUsd;

/** What a board card adds to a sum of money raised. A raise closed as reached adds its
 * confirmed total: its pledges are in the Safe too while they are being paid. */
export const countedTotal = (
  c: { summary: { total: number }; raise?: RaiseFacts & { state: RaiseState } },
): number => c.raise ? shownTotal(c.raise, c.summary.total, c.raise.state) : c.summary.total;

/** What is said once a raise takes no more money; null while it does, and at a maximum whose
 * minimum nobody confirmed yet. */
export function endedText(r: RaiseFacts, totalUsd: number, state: RaiseState): string | null {
  switch (state) {
    case "full":
      return reachedMark(r, totalUsd) < 0 ? null : markReachedText(r, r.marks.length - 1);
    case "closing":
      return "Closed. We're confirming the final total.";
    case "closed":
      return `This raise closed with ${usd(shownUsd(shownTotal(r, totalUsd, state)))}.`;
    case "missed":
      return `This raise closed under ${shortMark(minimumOf(r))}. No pledge comes due.`;
    default:
      return null;
  }
}

/** The bar in one sentence, for screen readers. */
export function raiseSentence(r: RaiseFacts, totalUsd: number, state: RaiseState): string {
  const reached = reachedMark(r, totalUsd);
  const total = usd(shownUsd(totalUsd));
  const goal = goalText(r, totalUsd, state);
  if (reached < 0) return `${total} ${goal}.`;
  const [raised, next] = goal.split(". ");
  return [`${total} ${raised}.`, markReachedText(r, reached, false), next && `${next}.`]
    .filter(Boolean).join(" ");
}

/** How far adding `addUsd` would go past the cap, to the cent; 0 when it fits. */
export function overCapBy(r: RaiseFacts, totalUsd: number, addUsd: number): number {
  const cents = (n: number) => Math.round(n * 100);
  return Math.max(0, cents(totalUsd) + cents(addUsd) - cents(capOf(r))) / 100;
}

/** Said to the team when adding `addUsd` would go past the maximum; null when it fits. */
export function overCapText(r: RaiseFacts, totalUsd: number, addUsd: number): string | null {
  const over = addUsd > 0 ? overCapBy(r, totalUsd, addUsd) : 0;
  return over ? `This would pass the ${shortMark(capOf(r))} maximum by ${usd(over)}.` : null;
}

/** Why a raise can't go on the site as it is, or null when it can. One that closed for good
 * can go back on it. */
export function approvalError(
  raise: RaiseFacts | null | undefined,
  goalUsd: number,
  now: number,
): string | null {
  if (!raise) return "This raise has no goals or closing time.";
  if (raise.final) return null;
  const bad = marksError(raise.marks);
  if (bad) return bad;
  if (goalUsd !== capOf(raise)) return "The goal must be the highest mark.";
  if (raise.closesAt <= now) return "Its closing time has passed. Set a later one first.";
  return null;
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
  // A raise's file has one mark per line, "amount | label".
  if (marks.some((m) => /[|\r\n]/.test(m.label))) {
    return "A label can't have a | or a line break.";
  }
  return null;
}
