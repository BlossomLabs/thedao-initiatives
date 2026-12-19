import { expect, it } from "vitest";
import type { Card } from "./api-types";
import type { RoundView } from "~/hooks/use-vote";
import { withPayments } from "./vote-results";
import { fundedOrVoted } from "./board-view";

const view = (closed: boolean) =>
  ({
    closed,
    tiers: [{
      tier: "S",
      status: "settled",
      funded: ["a", "b"],
      awards: { a: "35000000000", b: "5000000" },
    }],
  }) as unknown as RoundView;
const cards = [
  { initiative: { slug: "a" }, voteAward: { tier: "S", micro: "30000000000" } },
  { initiative: { slug: "b" }, voteAward: { tier: "S", micro: "5000000", missing: 7 } },
] as unknown as Card[];

it("a closed round shows what TheDAO pays, and which are short", () => {
  expect(withPayments(view(true), cards).tiers[0]).toMatchObject({
    awards: { a: "30000000000", b: "5000000" },
    gaps: { b: 7 },
  });
});

it("an open round, or a board without awards, stays as it is", () => {
  const open = view(false), closed = view(true);
  expect(withPayments(open, cards)).toBe(open);
  expect(withPayments(closed, undefined)).toBe(closed);
});

it("one left short is never funded, though the vote chose it", () => {
  const card = { ...cards[1], summary: { total: 1 } } as Card;
  expect(fundedOrVoted({ ...card, initiative: { ...card.initiative, goalUsd: 10 } }, 50, "S"))
    .toBe(false);
});
