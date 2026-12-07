/** `quiet`: an event that changed money and moved nothing on TheDAO's ballot is a change
 * too, for the change log (a pledge to an initiative in no tier). */
import { expect, it } from "vitest";
import { changesSince } from "./changes";
import { type ChainState, genesis, type Receipt, type ReplayInput } from "./quiet-ending";

const T = 10_000;
const X = 255;
const at = (time: number, asks: bigint[], o: Partial<ChainState> = {}): ChainState => ({
  block: time,
  timestamp: time,
  asks,
  poolUsd: 400n,
  poolInitialized: true,
  withdrawn: [],
  event: time > 0,
  ...o,
});
const ballot = (tokenId: string, time: number, b: number[]): Receipt => ({
  tokenId,
  nonce: 1,
  ballot: Uint8Array.from(b),
  block: time,
  timestamp: time,
});
const round = (states: ChainState[], receipts: Receipt[]): ReplayInput => ({
  schedule: {
    opensAt: 0,
    firstTallyAt: [T, T + 6300, T + 12_600],
    initialWindow: 3600,
    maxWindows: 3,
  },
  m: 3,
  states,
  receipts,
});
// Two badges rank project 0 alone (the second moves nothing); project 2 is in no tier.
const voted = [ballot("a", 1, [1, X, X]), ballot("b", 2, [1, X, X])];
const run = (states: ChainState[], quiet: boolean, receipts = voted) =>
  changesSince(genesis(), round(states, receipts), 0, new Map(), 5000, { quiet }).changes;

it("a pledge to an initiative in no tier is a change of its own, with quiet only", () => {
  const states = [at(0, [150n, 150n, 900n]), at(100, [150n, 150n, 500n])];
  expect(run(states, false).map((c) => c.moment)).toEqual([2]);
  const all = run(states, true);
  expect(all.map((c) => c.moment)).toEqual([2, 101]);
  expect(all.at(-1)).toMatchObject({
    moment: 101,
    at: 100,
    moved: [],
    amounts: [],
    causes: [{ kind: "ask", project: 2, from: 900n, to: 500n }],
  });
  // It keeps the ballot as it was: the next change starts from the same picture.
  expect(all.at(-1)!.picture).toEqual(all.at(-2)!.picture);
});

it("the pool and a withdrawal that move nothing are quiet changes too", () => {
  const pool = run(
    [at(0, [150n, 150n, 900n]), at(100, [150n, 150n, 900n], { poolUsd: 401n })],
    true,
  );
  expect(pool.at(-1)).toMatchObject({
    moment: 101,
    causes: [{ kind: "pool", from: 400n, to: 401n }],
  });
  const gone = run(
    [at(0, [150n, 150n, 900n]), at(100, [150n, 150n, 900n], { withdrawn: [false, false, true] })],
    true,
  );
  expect(gone.at(-1)).toMatchObject({
    moment: 101,
    causes: [{ kind: "withdrawn", project: 2, withdrawn: true }],
  });
});

it("a ballot that moves nothing, a state without an event, and an event that changed nothing are no change", () => {
  const states = [
    at(0, [150n, 150n, 900n]),
    at(100, [150n, 150n, 800n], { event: false }),
    at(200, [150n, 150n, 800n]),
  ];
  const again = [...voted, { ...ballot("a", 300, [1, X, X]), nonce: 2 }];
  expect(run(states, true, again).map((c) => c.moment)).toEqual([2]);
});
