import { describe, expect, it } from "vitest";
import { changesSince, tellsFunded } from "./changes";
import { ballotOf } from "./last-change";
import {
  advance,
  type ChainState,
  type Fold,
  genesis,
  type Receipt,
  replay,
  type ReplayInput,
} from "./quiet-ending";

const T = 10_000;
const X = 255;
const blockAt = (time: number) => 1_000_000 + time;
const r = (tokenId: string, timestamp: number, ballot: number[]): Receipt => ({
  tokenId,
  nonce: 1,
  ballot: Uint8Array.from(ballot),
  block: blockAt(timestamp),
  timestamp,
});
const at = (time: number, asks: bigint[], event = true): ChainState => ({
  block: blockAt(time),
  timestamp: time,
  asks,
  poolUsd: 200n,
  poolInitialized: true,
  withdrawn: [],
  event,
});
const round = (states: ChainState[]): ReplayInput => ({
  schedule: {
    opensAt: 0,
    firstTallyAt: [T, T + 6300, T + 12600],
    initialWindow: 3600,
    maxWindows: 3,
  },
  m: 2,
  states,
  receipts: [r("a", 1, [1, X]), r("b", 2, [X, 1])],
});
const run = (input: ReplayInput, after: number, now: number) =>
  changesSince(genesis(), input, after, ballotOf(replay(input, after)), now).changes;

describe("the state an ask cause starts from", () => {
  it("is the one sampled before the change's, a ballot's included", () => {
    // A ballot's state (not an event) holds a price that moved since the first.
    const input = round([
      at(0, [150n, 150n], false),
      at(T + 20, [150n, 150n], false),
      at(T + 50, [150n, 100n]),
    ]);
    expect(run(input, 3, T + 60)).toMatchObject([{ at: T + 50, since: blockAt(T + 20) }]);
  });

  it("is absent without an ask cause", () => {
    const input = {
      ...round([at(0, [150n, 150n], false)]),
      receipts: [r("a", 1, [1, X]), r("b", 5, [X, 1])],
    };
    const changes = run(input, 2, 10);
    expect(changes.length).toBe(1);
    expect("since" in changes[0]).toBe(false);
  });
});

describe("whether asks would fund others in the settling tier", () => {
  /** Both voters back 0, which S-Tier funds at 150 of the 200 pool, until its ask rises. */
  const input = (time: number, ask: bigint) => ({
    ...round([at(0, [150n, 150n], false), at(time, [ask, 150n])]),
    receipts: [r("a", 1, [1, X]), r("b", 2, [1, X])],
  });
  const prior = (x: ReplayInput, time: number) => {
    const folds = new Map<number, Fold>();
    changesSince(genesis(), x, 3, ballotOf(replay(x, 3)), time + 1, {
      from: (m, f) => folds.set(m, f),
    });
    return folds.get(time + 1)!;
  };

  it("yes, where the ask's rise took the initiative out of S-Tier", () => {
    const x = input(T + 50, 250n);
    expect(tellsFunded(prior(x, T + 50), x, T + 51, new Map([[0, 150n]]))).toBe(true);
    // Short of the rise, still out: the same funded set.
    expect(tellsFunded(prior(x, T + 50), x, T + 51, new Map([[0, 240n]]))).toBe(false);
  });

  it("no, before S-Tier's first tally: no tier is settling", () => {
    const x = input(500, 250n);
    expect(tellsFunded(prior(x, 500), x, 501, new Map([[0, 150n]]))).toBe(false);
  });
});

describe("a price read first at a ballot's or a cutoff's block", () => {
  // One voter each: neither initiative's 150 is met until 1's ask falls to 100.
  const at2 = (time: number, asks: bigint[]) => at(time, asks, false);

  it("is told at the ballot whose block it was read at", () => {
    const input = {
      ...round([at2(0, [150n, 150n]), at2(T + 50, [150n, 100n])]),
      receipts: [r("a", 1, [1, X]), r("b", 2, [X, 1]), r("a", T + 50, [1, X])],
    };
    expect(run(input, 3, T + 60)).toMatchObject([{
      at: T + 50,
      since: blockAt(0),
      causes: [
        { kind: "ballot", tokenId: "a", first: false },
        { kind: "ask", project: 1, from: 150n, to: 100n },
      ],
      moved: [{ project: 1, from: null, to: "S" }],
    }]);
  });

  it("isn't told again at a cutoff whose last block was that ballot's", () => {
    const input = {
      ...round([at2(0, [150n, 150n]), at2(T + 3500, [150n, 100n])]),
      receipts: [r("a", 1, [1, X]), r("b", 2, [X, 1]), r("a", T + 3500, [1, X])],
    };
    // The move extends S-Tier's window: it settles at the next cutoff, the same state read.
    const changes = run(input, 3, T + 5400);
    expect(changes.map((c) => [c.moment, c.causes.map((x) => x.kind)])).toEqual([
      [T + 3501, ["ballot", "ask"]],
      [T + 5400, ["settled"]],
    ]);
  });
});

describe("resumed at the last block before a cutoff", () => {
  it("tells the price at the settlement as a replay from the beginning does", () => {
    // The checkpoint's block B is the cutoff's last block, no event's: the tail holds the
    // checkpoint's last state L, then B (as statesFrom samples it), stamped before the resume.
    const [L, B] = [at(T + 3000, [150n, 150n], false), at(T + 3590, [160n, 150n], false)];
    const input = {
      ...round([at(0, [150n, 150n], false), L, B]),
      receipts: [r("a", 1, [1, X]), r("b", 2, [1, X])],
    };
    const full = run(input, 3, T + 3600);
    expect(full).toMatchObject([{
      moment: T + 3600,
      since: blockAt(T + 3000),
      causes: [{ kind: "ask", project: 0, from: 150n, to: 160n }, { kind: "settled", tier: "S" }],
    }]);
    const resume = T + 3591;
    const fold = advance(
      genesis(),
      { ...input, states: [at(0, [150n, 150n], false), L, B] },
      resume,
    );
    const tail = { ...input, states: [L, B], receipts: [] };
    // The log's head: the ballot after its last entry, none since 3.
    const picture = ballotOf(replay(input, 3));
    expect(changesSince(fold, tail, resume, picture, T + 3600).changes).toEqual(full);
  });
});
