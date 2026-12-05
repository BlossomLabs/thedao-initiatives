import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import ShareSplit, { tierList } from "./ShareSplit";

afterEach(cleanup);

const part = (key: string) => document.querySelector(`[data-share-part="${key}"]`) as HTMLElement;

it("names tiers in full", () => {
  expect(tierList(["S"])).toBe("S-Tier");
  expect(tierList(["A", "B"])).toBe("A-Tier and B-Tier");
  expect(tierList(["S", "A", "B"])).toBe("S-Tier, A-Tier and B-Tier");
});

it("during the vote: paid, would pay, and what would go back to TheDAO", () => {
  render(
    <ShareSplit
      share={25_000}
      shareFinal
      paid={4_361}
      wouldPay={20_301}
      settled={["S"]}
      open={["A", "B"]}
    />,
  );
  const box = screen.getByRole("region", { name: "Where your share goes" });
  expect(box).toHaveTextContent("Your $25,000 share, if the vote ended now");
  expect(part("paid")).toHaveTextContent("Paid$4,361S-Tier, settled");
  expect(part("would")).toHaveTextContent("Would pay$20,301A-Tier and B-Tier");
  expect(part("back")).toHaveTextContent("Back to TheDAO$338when B-Tier settles");
  expect(within(box).getByRole("img")).toHaveAccessibleName(
    "$25,000: Paid: $4,361, Would pay: $20,301, Back to TheDAO: $338.",
  );
});

it("before S-Tier settles: an estimated share, nothing paid yet", () => {
  render(
    <ShareSplit
      share={25_000}
      shareFinal={false}
      paid={0}
      wouldPay={21_000}
      settled={[]}
      open={["S", "A", "B"]}
    />,
  );
  expect(screen.getByText(/Your about \$25,000 share/)).toBeInTheDocument();
  expect(part("paid")).toBeNull();
  expect(part("back")).toHaveTextContent("$4,000");
});

it("after the close: what went back, final", () => {
  render(
    <ShareSplit
      share={25_000}
      shareFinal
      paid={24_662}
      wouldPay={0}
      settled={["S", "A", "B"]}
      open={[]}
    />,
  );
  const box = screen.getByRole("region", { name: "Where your share goes" });
  expect(box).toHaveTextContent(/^Your \$25,000 share(?!,)/);
  expect(part("would")).toBeNull();
  expect(part("paid")).toHaveTextContent("S-Tier, A-Tier and B-Tier, settled");
  expect(part("back")).toHaveTextContent("$338when B-Tier settled");
});

it("never says a negative amount goes back", () => {
  render(
    <ShareSplit share={100} shareFinal paid={60} wouldPay={41} settled={["S"]} open={["A"]} />,
  );
  expect(part("back")).toHaveTextContent("$0");
});
