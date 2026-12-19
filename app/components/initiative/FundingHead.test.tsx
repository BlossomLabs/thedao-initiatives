import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import FundingHead from "./FundingHead";

const summary = {
  pledged: 60_000,
  received: 0,
  donated: 0,
  total: 60_000,
  live: false,
  ledger: 0,
  paidOut: 0,
};
const now = Math.floor(Date.now() / 1000);
const mount = (qualifyBy: number | null, onBallot = false) =>
  render(
    <FundingHead
      summary={summary}
      goal={240_000}
      pct={25}
      funded={false}
      vote={{ show: true, floorPct: 25, capUsd: 200_000, qualifyBy }}
      onBallot={onBallot}
    />,
  );

it("before the deadline to qualify, it says it qualifies and how", () => {
  mount(now + 3600);
  expect(screen.getByText("Qualified for the vote")).toBeInTheDocument();
  expect(screen.getByText(/qualifies for TheDAO's vote at 25%/)).toBeInTheDocument();
});

it("after it, one not on the ballot is just Open for funding", () => {
  mount(now - 60);
  expect(screen.queryByText("Qualified for the vote")).toBeNull();
  expect(screen.queryByText(/qualif/i)).toBeNull();
});

it("after it, one on the ballot still says so", () => {
  mount(now - 60, true);
  expect(screen.getByText("On the ballot")).toBeInTheDocument();
});

it("funded by the closed vote: funded, the vote's share gold on the bar, the tier chip", () => {
  const { container } = render(
    <FundingHead
      summary={summary}
      goal={240_000}
      pct={25}
      funded={false}
      award={{ tier: "S", usd: 180_000 }}
    />,
  );
  expect(screen.getByText("funded of $240,000")).toBeInTheDocument();
  expect(screen.getAllByText("S-Tier").length).toBeGreaterThan(0);
  expect(container.querySelector("[data-crown='S']")).not.toBeNull();
  expect(container.querySelector("[data-vote-fill]")).not.toBeNull();
  expect(screen.queryByText(/of goal/)).toBeNull();
  expect(screen.queryByText("On the ballot")).toBeNull();
});

it("funded by the vote, the total is said once, on top", () => {
  render(
    <FundingHead
      summary={{ ...summary, pledged: 30_000, total: 30_000 }}
      goal={60_000}
      pct={50}
      funded={false}
      award={{ tier: "S", usd: 30_000 }}
    />,
  );
  expect(screen.getByText("funded of $60,000").parentElement).toHaveTextContent("$60,000 funded");
  expect(screen.queryByText(/raised of/)).toBeNull();
});

it("a cancelled pledge leaves it not funded, with what is missing, without the gold frame", () => {
  const { container } = render(
    <FundingHead
      summary={{ ...summary, pledged: 33_000, total: 33_000 }}
      goal={90_000}
      pct={36.7}
      funded={false}
      award={{ tier: "S", usd: 30_000, missing: 27_000 }}
    />,
  );
  expect(screen.getByText("Not funded · $27,000 missing")).toBeInTheDocument();
  expect(container.querySelector("[data-awarded]")).toBeNull();
});

it("once TheDAO paid it says so, and only admins are given the extra", () => {
  const head = (extra?: number) => (
    <FundingHead
      summary={summary}
      goal={240_000}
      pct={25}
      funded={false}
      award={{ tier: "S", usd: 180_000, paid: true, extra }}
    />
  );
  const { rerender } = render(head());
  expect(screen.getByText(/paid by TheDAO/)).toBeInTheDocument();
  expect(screen.queryByText(/extra in the Safe/)).toBeNull();
  rerender(head(5_000));
  expect(screen.getByText(/extra in the Safe, belongs to TheDAO/)).toHaveTextContent("$5,000");
});
