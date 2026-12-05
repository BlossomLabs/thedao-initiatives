/** Whether an initiative that left the tiers left them because donations cover it. */
import { expect, it } from "vitest";
import { changesSince } from "./changes";
import { type ChainState, genesis, type Receipt, type ReplayInput } from "./quiet-ending";

const T = 10_000;
const X = 255;
const at = (time: number, asks: bigint[], withdrawn: boolean[] = []): ChainState => ({
  block: time,
  timestamp: time,
  asks,
  poolUsd: 400n,
  poolInitialized: true,
  withdrawn,
  event: time > 0,
});
const ballot = (tokenId: string, time: number, b: number[]): Receipt => ({
  tokenId,
  nonce: 1,
  ballot: Uint8Array.from(b),
  block: time,
  timestamp: time,
});
const round = (states: ChainState[]): ReplayInput => ({
  schedule: {
    opensAt: 0,
    firstTallyAt: [T, T + 6300, T + 12_600],
    initialWindow: 3600,
    maxWindows: 3,
  },
  m: 2,
  states,
  receipts: [ballot("a", 1, [1, X]), ballot("b", 2, [1, X])],
});
const changes = (states: ChainState[], now = 5000) =>
  changesSince(genesis(), round(states), 0, new Map(), now).changes;
const left = (cs: ReturnType<typeof changes>) =>
  cs.filter((c) => c.moved.some((x) => x.project === 0 && x.to === null));

it("an initiative covered by donations left the tiers as covered", () => {
  const cs = changes([at(0, [150n, 150n]), at(100, [0n, 150n])]);
  expect(left(cs)).toMatchObject([{ moment: 101, covered: [0] }]);
});

it("one that left for another reason is not covered, nor one that is withdrawn", () => {
  const raised = changes([at(0, [150n, 150n]), at(100, [900n, 150n])]);
  expect(left(raised)).toHaveLength(1);
  expect(left(raised)[0]).not.toHaveProperty("covered");
  const gone = changes([at(0, [150n, 150n]), at(100, [0n, 150n], [true, false])]);
  expect(left(gone)).toHaveLength(1);
  expect(left(gone)[0]).not.toHaveProperty("covered");
});

it("one covered from before, in no tier, is not flagged on another's change", () => {
  const cs = changes([at(0, [150n, 0n]), at(100, [900n, 0n])]);
  expect(left(cs)[0]).not.toHaveProperty("covered");
  expect(cs.every((c) => !("covered" in c))).toBe(true);
});

it("covered at S-Tier's settlement and after it", () => {
  const cs = changes([at(0, [150n, 150n]), at(T + 100, [0n, 150n])], T + 30_000);
  expect(left(cs)).toMatchObject([{ moment: T + 101, covered: [0] }]);
  expect(cs.filter((c) => c.causes.some((x) => x.kind === "settled")).length).toBeGreaterThan(0);
});

it("covered by a price alone, at the cutoff its tier settles at", () => {
  // The last block before a cutoff is a state without an event.
  const quiet = (time: number, asks: bigint[]) => ({ ...at(time, asks), event: false });
  const cs = changes([
    at(0, [150n, 150n]),
    quiet(T - 1, [150n, 150n]),
    quiet(T + 3599, [0n, 150n]),
  ], T + 3600);
  expect(cs.at(-1)).toMatchObject({
    moment: T + 3600,
    // The price that covered it is told: the ask, against the state before.
    causes: [{ kind: "ask", project: 0, from: 150n, to: 0n }, { kind: "settled", tier: "S" }],
    moved: [{ project: 0, from: "S", to: null }],
    covered: [0],
  });
});
