import { assertEquals } from "@std/assert";
import {
  capOf,
  endedText,
  goalNote,
  goalText,
  markReachedText,
  marksError,
  minimumOf,
  needsConfirming,
  nextMark,
  overCapBy,
  type Raise,
  type RaiseMark,
  raiseSentence,
  raiseState,
  reachedMark,
  shortMark,
  shownTotal,
  shownUsd,
  takesMoney,
} from "../../shared/raise.ts";

const C = Date.UTC(2028, 2, 20, 18) / 1000;
const RAISE: Raise = {
  marks: [
    { usd: 1e6, label: "Minimum" },
    { usd: 3e6, label: "Our target" },
    { usd: 6e6, label: "Our target" },
    { usd: 9e6, label: "Maximum" },
  ],
  closesAt: C,
  draft: "",
  notes: {
    goal: "",
    goalReached: "",
    pledge: "",
    pledgeReached: "",
    donate: "",
    donateReached: "",
  },
  proposedSafe: "",
  minimumReachedAt: null,
  topMark: -1,
  final: null,
};
const OK: Raise = { ...RAISE, minimumReachedAt: 1 };
const TWO: Raise = {
  ...RAISE,
  marks: [{ usd: 1000, label: "Minimum" }, { usd: 3000, label: "Maximum" }],
};

const at = (total: number, now = C - 1, over: Partial<Raise> = {}) =>
  raiseState({ ...RAISE, ...over }, total, now);

Deno.test("the minimum is the first mark and the cap the last", () => {
  assertEquals(minimumOf(RAISE), 1e6);
  assertEquals(capOf(RAISE), 9e6);
});

Deno.test("a raise is open until it is confirmed, full, past its date or final", () => {
  for (const t of [0, 999_999, 1_000_000, 3_000_000, 6_000_000, 8_999_999]) {
    assertEquals(at(t), "open");
  }
  assertEquals(at(8_999_999.99), "open");
  assertEquals(at(9_000_000), "full");
  assertEquals(at(1_000_000, C - 1, { minimumReachedAt: 1 }), "reached");
  assertEquals(at(750_000, C - 1, { minimumReachedAt: 1 }), "reached"); // fell back after confirmation
  assertEquals(at(2_000_000, C), "closing");
  assertEquals(at(9_000_000, C), "closing");
  assertEquals(at(0, C + 9, { final: { at: C, totalUsd: 2e6, reached: true } }), "closed");
  assertEquals(at(5e6, C + 9, { final: { at: C, totalUsd: 5e5, reached: false } }), "missed");
});

Deno.test("only an open or reached raise takes money", () => {
  assertEquals(takesMoney("open"), true);
  assertEquals(takesMoney("reached"), true);
  for (const s of ["full", "closing", "closed", "missed"] as const) {
    assertEquals(takesMoney(s), false);
  }
});

Deno.test("a total at the minimum waits for confirmation once", () => {
  assertEquals(needsConfirming(RAISE, 999_999), false);
  assertEquals(needsConfirming(RAISE, 999_999.99), false);
  assertEquals(needsConfirming(RAISE, 1_000_000), true);
  assertEquals(needsConfirming(OK, 2_000_000), false);
  assertEquals(
    needsConfirming({ ...RAISE, final: { at: C, totalUsd: 2e6, reached: false } }, 2e6),
    false,
  );
});

Deno.test("marks count once the minimum is confirmed and are never taken back", () => {
  assertEquals(reachedMark(RAISE, 1_100_000), -1); // not confirmed
  assertEquals(reachedMark(OK, 3_000_000), 1);
  assertEquals(reachedMark(OK, 2_999_999.99), 0);
  assertEquals(reachedMark(OK, 750_000), 0);
  assertEquals(reachedMark({ ...OK, topMark: 1 }, 2_900_000), 1); // a price dip takes nothing back
});

Deno.test("the goal it is at: the first one not reached, and the maximum at the end", () => {
  assertEquals(nextMark(RAISE, 1_100_000).usd, 1e6); // not confirmed
  assertEquals(nextMark(OK, 1_100_000).usd, 3e6);
  assertEquals(nextMark(OK, 5_999_999).usd, 6e6);
  assertEquals(nextMark(OK, 6_000_000).usd, 9e6);
  assertEquals(nextMark(OK, 10_000_000).usd, 9e6);
  assertEquals(nextMark({ ...OK, topMark: 2 }, 5_900_000).usd, 9e6); // a price dip goes back no goal
});

Deno.test("the sentence under the progress: before the minimum, up to the last goal, then none", () => {
  const notes = { ...RAISE.notes, goal: "first", goalReached: "next" };
  const says = (r: Raise, total: number) =>
    goalNote({ ...r, notes }, total, raiseState(r, total, C - 1));
  assertEquals([says(RAISE, 0), says(RAISE, 1_100_000)], ["first", "first"]); // not confirmed
  assertEquals([says(OK, 1_000_000), says(OK, 5_999_999)], ["next", "next"]);
  assertEquals([says(OK, 6_000_000), says(OK, 9_000_000)], ["", ""]);
  assertEquals(says({ ...OK, topMark: 2 }, 5_900_000), ""); // a price dip doesn't bring it back
  assertEquals(goalNote({ ...OK, notes }, 2e6, "closing"), "");
});

Deno.test("the goal text names the next goal", () => {
  assertEquals(goalText(RAISE, 1_100_000, "open"), "raised of $1,000,000");
  assertEquals(goalText(OK, 1_100_000, "reached"), "raised. Next goal: $3,000,000");
  assertEquals(goalText(OK, 6_100_000, "reached"), "raised. Maximum: $9,000,000");
  for (const s of ["full", "closing", "closed", "missed"] as const) {
    assertEquals(goalText(RAISE, 9_000_000, s), "raised");
  }
});

Deno.test("the goal text does not go back after a dip", () => {
  assertEquals(
    goalText({ ...OK, topMark: 1 }, 2_900_000, "reached"),
    "raised. Next goal: $6,000,000",
  );
  assertEquals(goalText(OK, 750_000, "reached"), "raised. Next goal: $3,000,000");
  assertEquals(
    goalText({ ...OK, topMark: 3 }, 8_900_000, "reached"),
    "raised. Maximum: $9,000,000",
  );
});

Deno.test("a mark with cents is named to the cent", () => {
  const marks = [{ usd: 1000.5, label: "Minimum" }, { usd: 3000.25, label: "Maximum" }];
  assertEquals(goalText({ ...TWO, marks }, 500, "open"), "raised of $1,000.50");
  assertEquals(
    goalText({ ...TWO, marks, minimumReachedAt: 1 }, 1200, "reached"),
    "raised. Maximum: $3,000.25",
  );
});

Deno.test("a raise with only a minimum and a maximum", () => {
  const ok = { ...TWO, minimumReachedAt: 1 };
  assertEquals(goalText(TWO, 500, "open"), "raised of $1,000");
  assertEquals(goalText(ok, 1200, "reached"), "raised. Maximum: $3,000");
});

Deno.test("the amount over the cap is exact to the cent", () => {
  assertEquals(overCapBy(RAISE, 8_900_000, 250_000), 150_000);
  assertEquals(overCapBy(RAISE, 8_900_000, 100_000), 0);
  assertEquals(overCapBy(RAISE, 8_999_999.9, 0.1), 0);
  assertEquals(overCapBy(RAISE, 8_999_999.9, 0.11), 0.01);
});

Deno.test("marks are 2 to 6, positive, ascending and labelled", () => {
  const marks = (...usd: number[]): RaiseMark[] => usd.map((n) => ({ usd: n, label: "Goal" }));
  const count = "A raise has 2 to 6 marks.";
  const amount = "Every mark needs an amount above zero.";
  const order = "Each mark must be higher than the one before.";
  const label = "Every mark needs a label of 1 to 40 characters.";
  assertEquals(marksError(RAISE.marks), null);
  assertEquals(marksError(marks(1, 2)), null);
  assertEquals(marksError(marks(1, 2, 3, 4, 5, 6)), null);
  assertEquals(marksError(marks(1)), count);
  assertEquals(marksError(marks(1, 2, 3, 4, 5, 6, 7)), count);
  assertEquals(marksError(marks(0, 2)), amount);
  assertEquals(marksError(marks(-1, 2)), amount);
  assertEquals(marksError(marks(1, NaN)), amount);
  assertEquals(marksError(marks(1, Infinity)), amount);
  assertEquals(marksError(marks(2, 2)), order);
  assertEquals(marksError(marks(3, 2)), order);
  const labelled = (text: string) => [{ usd: 1, label: text }, { usd: 2, label: "Goal" }];
  assertEquals(marksError(labelled("x".repeat(40))), null);
  assertEquals(marksError(labelled("x".repeat(41))), label);
  assertEquals(marksError(labelled("")), label);
  assertEquals(marksError(labelled("  ")), label);
  // Its file has one mark per line, "amount | label".
  const plain = "A label can't have a | or a line break.";
  assertEquals(marksError(labelled("Low | high")), plain);
  assertEquals(marksError(labelled("Low\nhigh")), plain);
});

Deno.test("a mark in short is never rounded", () => {
  assertEquals([1e6, 1.25e6, 1_234_000, 750_000, 1500, 1234.5].map(shortMark), [
    "$1M",
    "$1.25M",
    "$1,234,000",
    "$750k",
    "$1,500",
    "$1,234.50",
  ]);
});

Deno.test("the goal reached, and the bar in one sentence", () => {
  assertEquals([0, 1, 2, 3].map((i) => markReachedText(OK, i)), [
    "$1M minimum goal reached.",
    "$3M target goal reached.",
    "$6M target goal reached.",
    "This raise reached its maximum.",
  ]);
  const says = (r: Raise, total: number) => raiseSentence(r, total, raiseState(r, total, C - 1));
  assertEquals(says(RAISE, 0), "$0 raised of $1,000,000.");
  assertEquals(says(RAISE, 1.1e6), "$1,100,000 raised of $1,000,000.");
  assertEquals(
    says(OK, 1.1e6),
    "$1,100,000 raised. $1,000,000 minimum goal reached. Next goal: $3,000,000.",
  );
  assertEquals(
    says(OK, 6.1e6),
    "$6,100,000 raised. $6,000,000 target goal reached. Maximum: $9,000,000.",
  );
  assertEquals(says(OK, 9e6), "$9,000,000 raised. This raise reached its maximum.");
});

Deno.test("a raise's total is rounded down: whole dollars, cents under $1,000", () => {
  for (
    const [n, shown] of [[999_999.6, 999_999], [1e6, 1e6], [999.999, 999.99], [0.29, 0.29], [0, 0]]
  ) assertEquals(shownUsd(n), shown);
  assertEquals(raiseSentence(RAISE, 999_999.6, "open"), "$999,999 raised of $1,000,000.");
});

Deno.test("the goal a raise is at: the next one, and the last once all are reached", () => {
  assertEquals(nextMark(RAISE, 1_100_000).usd, 1e6);
  assertEquals(nextMark(OK, 1_100_000).usd, 3e6);
  assertEquals(nextMark(OK, 9_500_000).usd, 9e6);
});

Deno.test("what is said once a raise takes no more money", () => {
  const final = (reached: boolean) => ({ at: C, totalUsd: 3_100_000.9, reached });
  const said = (r: Raise, total: number, s: Parameters<typeof endedText>[2]) =>
    endedText(r, total, s);
  assertEquals(said(RAISE, 1, "open"), null);
  assertEquals(said(OK, 1_100_000, "reached"), null);
  assertEquals(said(OK, 9_000_000, "full"), "This raise reached its maximum.");
  // No goal counts before the minimum is confirmed.
  assertEquals(said(RAISE, 9_000_000, "full"), null);
  assertEquals(said(OK, 5, "closing"), "Closed. We're confirming the final total.");
  assertEquals(
    said({ ...OK, final: final(true) }, 2_000_000, "closed"),
    "This raise closed with $3,100,000.",
  );
  assertEquals(
    said({ ...RAISE, final: final(false) }, 400_000, "missed"),
    "This raise closed under $1M. No pledge comes due.",
  );
  // Closed: the confirmed total stands, whatever the balance does later.
  assertEquals(shownTotal({ ...OK, final: final(true) }, 2_000_000, "closed"), 3_100_000.9);
  assertEquals(shownTotal({ ...RAISE, final: final(false) }, 400_000, "missed"), 400_000);
  assertEquals(shownTotal(OK, 2_000_000, "reached"), 2_000_000);
});
