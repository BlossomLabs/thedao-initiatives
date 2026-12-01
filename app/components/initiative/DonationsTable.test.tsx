import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import DonationsTable from "./DonationsTable";
import type { Donation, SwapGroup } from "~/lib/api-types";

afterEach(cleanup);
const NOV = Date.UTC(2026, 10, 28, 12) / 1000;
const donation = (at: number): Donation => ({
  txHash: `0xd${at}`,
  tokenSymbol: "USDC",
  tokenAddress: "0xusdc",
  amount: 69,
  amountRaw: "69000000",
  amountUsd: 69,
  donor: "",
  status: "confirmed",
  detail: "",
  source: "tx",
  createdAt: at,
  confirmedAt: at,
});
const part = (n: number, sold: number | null = 1.5) => ({
  txHash: `0x${String(n).repeat(64)}`,
  at: NOV + n * 3600,
  sold,
  amount: 2660,
});
const twap: SwapGroup = {
  soldToken: "WETH",
  token: "DAI",
  sold: 3,
  amount: 5320,
  parts: [part(1), part(2)],
};

it("shows a TWAP as one row, its trades behind a button", () => {
  render(<DonationsTable donations={[donation(NOV)]} swaps={[twap]} />);
  expect(screen.getAllByRole("row")).toHaveLength(3); // the head, the swap, the donation
  expect(screen.getByText("Swapped 3 WETH for 5,320 DAI")).toBeTruthy();
  const open = screen.getByRole("button", { name: "2 trades" });
  expect(open.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(open);
  expect(open.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getAllByText("1.5 WETH for 2,660 DAI")).toHaveLength(2);
});

it("links a single swap to its transaction and counts no swap as a donation", () => {
  const one = { ...twap, sold: 1.5, amount: 2660, parts: [part(1)] };
  render(<DonationsTable donations={[donation(NOV)]} swaps={[one]} />);
  expect(screen.queryByRole("button")).toBeNull();
  expect(document.querySelector(`a[href$="${one.parts[0].txHash}"]`)).toBeTruthy();
  expect(screen.getByRole("heading").textContent).toMatch(/donations\(1\)$/);
});

it("says what came in when what was sold is unknown", () => {
  const one = { ...twap, sold: null, soldToken: null, parts: [part(1, null)] };
  render(<DonationsTable donations={[]} swaps={[one]} />);
  expect(screen.getByText("Swapped for 5,320 DAI")).toBeTruthy();
});

it("places swaps among the donations by date, newest first", () => {
  render(
    <DonationsTable donations={[donation(NOV + 9e5), donation(NOV - 9e5)]} swaps={[twap]} />,
  );
  expect(screen.getAllByRole("row").slice(1).map((r) => /Swapped/.test(r.textContent!)))
    .toEqual([false, true, false]);
});
