import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import ShareSplit, { type Split, SplitRing, splitSegments, tierList } from "./ShareSplit";

afterEach(cleanup);

const part = (key: string) => document.querySelector(`[data-share-part="${key}"]`) as HTMLElement;

const live: Split = {
  whose: "share",
  total: 25_000,
  paid: 4_361,
  wouldPay: 20_301,
  settled: ["S"],
  open: ["A", "B"],
};

it("names tiers in full", () => {
  expect(tierList(["S"])).toBe("S-Tier");
  expect(tierList(["A", "B"])).toBe("A-Tier and B-Tier");
  expect(tierList(["S", "A", "B"])).toBe("S-Tier, A-Tier and B-Tier");
});

it("during the vote: paid, would pay, and what would go back to TheDAO", () => {
  render(<ShareSplit split={live} />);
  const box = screen.getByRole("region", { name: "Where your share goes" });
  expect(box).toHaveTextContent("Your $25,000 share, if the vote ended now");
  expect(part("paid")).toHaveTextContent("Paid$4,361S-Tier, settled");
  expect(part("would")).toHaveTextContent("Would pay$20,301A-Tier and B-Tier");
  expect(part("back")).toHaveTextContent("Back to TheDAO$338when B-Tier settles");
});

it("the ring draws the same parts end to end, full at the share", () => {
  const segs = splitSegments(live);
  expect(segs.map((s) => s.key)).toEqual(["paid", "would", "back"]);
  expect(segs.map((s) => s.amount)).toEqual([4_361, 20_301, 338]);
  expect(segs[0].from).toBe(0);
  expect(segs[1].from).toBe(segs[0].to);
  expect(segs[2].to).toBeCloseTo(1);
  render(<SplitRing split={live}>avatar</SplitRing>);
  expect(screen.getByRole("meter", { name: "Your share" })).toHaveAttribute(
    "aria-valuenow",
    "24662",
  );
});

it("TheDAO's pool: settled, not paid, under the pool's own name", () => {
  render(
    <ShareSplit
      split={{
        whose: "pool",
        total: 1_000_000,
        poolLabel: "$1,000,000 pool",
        paid: 336_995,
        wouldPay: 582_907,
        settled: ["S"],
        open: ["A", "B"],
      }}
    />,
  );
  const box = screen.getByRole("region", { name: "Where the pool goes" });
  expect(box).toHaveTextContent("The $1,000,000 pool, if the vote ended now");
  expect(part("paid")).toHaveTextContent("Settled$336,995");
  expect(part("back")).toHaveTextContent("$80,098");
});

it("before S-Tier settles: an estimated share, nothing paid yet", () => {
  render(
    <ShareSplit
      split={{
        ...live,
        estimate: true,
        paid: 0,
        wouldPay: 21_000,
        settled: [],
        open: ["S", "A", "B"],
      }}
    />,
  );
  expect(screen.getByText(/Your about \$25,000 share/)).toBeInTheDocument();
  expect(part("paid")).toBeNull();
  expect(part("back")).toHaveTextContent("$4,000");
});

it("after the close: what went back, final", () => {
  render(
    <ShareSplit
      split={{ ...live, paid: 24_662, wouldPay: 0, settled: ["S", "A", "B"], open: [] }}
    />,
  );
  const box = screen.getByRole("region", { name: "Where your share goes" });
  expect(box).toHaveTextContent(/^Your \$25,000 share(?!,)/);
  expect(part("would")).toBeNull();
  expect(part("paid")).toHaveTextContent("S-Tier, A-Tier and B-Tier, settled");
  expect(part("back")).toHaveTextContent("$338when B-Tier settled");
});

it("never says a negative amount goes back", () => {
  render(<ShareSplit split={{ ...live, total: 100, paid: 60, wouldPay: 41, open: ["A"] }} />);
  expect(part("back")).toHaveTextContent("$0");
});
