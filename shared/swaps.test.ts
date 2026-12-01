import { expect, it } from "vitest";
import { groupSwaps, type SwapRow } from "./swaps.ts";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const row = (block: number, o: Partial<SwapRow["swap"]> = {}, token = "DAI"): SwapRow => ({
  txHash: `0x${block}`,
  tokenAddress: token,
  swap: { soldToken: WETH, soldRaw: "161", block, validTo: block * 12, ...o },
});
const shape = (rows: SwapRow[]) => groupSwaps(rows).map((g) => g.map((x) => x.swap.block));

it("puts the parts of one TWAP in one group, newest group first, parts in order", () => {
  expect(shape([row(600), row(300), row(900), row(100, { soldRaw: "5" })])).toEqual([
    [300, 600, 900],
    [100],
  ]);
});

it("keeps a TWAP together when a part never filled", () => {
  expect(shape([row(300), row(600), row(1200)])).toEqual([[300, 600, 1200]]);
  expect(shape([row(300), row(900), row(1200)])).toEqual([[300, 900, 1200]]);
});

it("keeps swaps of another amount, pair or kind apart, however close in time", () => {
  expect(shape([
    row(300),
    row(301, { soldRaw: "162" }),
    row(302, { soldToken: "0xother" }),
    row(303, {}, "USDC"),
    row(304, { validTo: undefined }),
    row(305, { validTo: undefined }),
  ])).toEqual([[305], [304], [303], [302], [301], [300]]);
});

it("keeps an order of the same amount off the TWAP's schedule apart", () => {
  expect(shape([row(300), row(600), row(757), row(900)])).toEqual([[300, 600, 900], [757]]);
});

it("keeps swaps whose sold amount is unknown apart", () => {
  expect(shape([row(300, { soldRaw: "" }), row(600, { soldRaw: "" })])).toEqual([[600], [300]]);
});
