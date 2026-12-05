import { describe, expect, it } from "vitest";
import { type Change, changesSince } from "./changes";
import type { Picture } from "./checkpoint";
import fixtures from "./fixtures/scheduled-replay.json";
import { ballotOf, lastChange } from "./last-change";
import {
  advance,
  type ChainState,
  type Fold,
  genesis,
  type Receipt,
  replay,
  type ReplayInput,
  type Schedule,
} from "./quiet-ending";

const T = 10_000;
const X = 255;
const END = T + 30_000;
const schedule: Schedule = {
  opensAt: 0,
  firstTallyAt: [T, T + 6300, T + 12600],
  initialWindow: 3600,
  maxWindows: 3,
};
/** A block's number is its time, plus a million for telling them apart. */
const blockAt = (time: number) => 1_000_000 + time;
const r = (tokenId: string, timestamp: number, ballot: number[] | null, nonce = 1): Receipt => ({
  tokenId,
  nonce,
  ballot: ballot && Uint8Array.from(ballot),
  block: blockAt(timestamp),
  timestamp,
});
const at = (
  time: number,
  asks: bigint[],
  poolUsd = 200n,
  extra: Partial<ChainState> = {},
): ChainState => ({
  block: blockAt(time),
  timestamp: time,
  asks,
  poolUsd,
  poolInitialized: true,
  withdrawn: [],
  event: true,
  ...extra,
});
const drift = { event: false };
const flat = [at(0, [150n, 150n], 200n, drift)];
const round = (receipts: Receipt[], states: ChainState[] = flat): ReplayInput => ({
  schedule,
  m: 2,
  states,
  receipts,
});
const pictureAt = (input: ReplayInput, time: number): Picture => ballotOf(replay(input, time));
/** Every change in (after, now], from the beginning of the round. */
const run = (input: ReplayInput, after: number, now: number) =>
  changesSince(genesis(), input, after, pictureAt(input, after), now);

/** What is stamped before `time`, and what a resumed run reads from there on. */
const upTo = (input: ReplayInput, time: number): ReplayInput => ({
  ...input,
  states: input.states.filter((x) => x.timestamp < time),
  receipts: input.receipts.filter((x) => x.timestamp < time),
});
const tail = (input: ReplayInput, time: number): ReplayInput => ({
  ...input,
  states: [
    ...input.states.filter((x) => x.timestamp < time).slice(-1).map((x) => ({ ...x, ...drift })),
    ...input.states.filter((x) => x.timestamp >= time),
  ],
  receipts: input.receipts.filter((x) => x.timestamp >= time),
});
const cut = (input: ReplayInput, time: number): Fold => advance(genesis(), upTo(input, time), time);

/** The round of one voter for each initiative: 100 each, neither gets its 150. */
const split = () => [r("a", 1, [1, X]), r("b", 2, [X, 1])];
/** Both voters for initiative 0, which gets its 150. */
const both = () => [r("a", 1, [1, X]), r("b", 2, [1, X])];

describe("what caused a change", () => {
  it("a badge's first ballot", () => {
    // "a" alone funds 0; "b" halves its share and backs 1: 0 drops out.
    const { changes, reached } = run(round([r("a", 1, [1, X]), r("b", 5, [X, 1])]), 2, 10);
    expect(changes).toEqual([{
      moment: 6,
      at: 5,
      block: blockAt(5),
      causes: [{ kind: "ballot", tokenId: "b", first: true }],
      moved: [{ project: 0, from: "S", to: null }],
      amounts: [],
      picture: new Map(),
    }]);
    expect(reached).toBe(6);
  });

  it("a revised ballot", () => {
    const { changes } = run(round([...split(), r("b", T + 5, [1, X], 2)]), 3, T + 10);
    expect(changes).toEqual([{
      moment: T + 6,
      at: T + 5,
      block: blockAt(T + 5),
      causes: [{ kind: "ballot", tokenId: "b", first: false }],
      moved: [{ project: 0, from: null, to: "S" }],
      amounts: [],
      picture: new Map([[0, { tier: "S", award: 150n }]]),
    }]);
  });

  it("a ballot taken back", () => {
    const { changes } = run(round([...split(), r("b", 50, null)]), 3, 60);
    expect(changes).toMatchObject([{
      moment: 51,
      at: 50,
      causes: [{ kind: "revoked", tokenId: "b" }],
      moved: [{ project: 0, from: null, to: "S" }],
    }]);
  });

  it("an ask down", () => {
    const states = [...flat, at(T + 50, [150n, 100n])];
    expect(run(round(split(), states), 3, T + 60).changes).toMatchObject([{
      at: T + 50,
      block: blockAt(T + 50),
      causes: [{ kind: "ask", project: 1, from: 150n, to: 100n }],
      moved: [{ project: 1, from: null, to: "S" }],
    }]);
  });

  it("an ask up", () => {
    const states = [at(0, [150n, 100n], 200n, drift), at(T + 50, [150n, 150n])];
    expect(run(round(split(), states), 3, T + 60).changes).toMatchObject([{
      at: T + 50,
      causes: [{ kind: "ask", project: 1, from: 100n, to: 150n }],
      moved: [{ project: 1, from: "S", to: null }],
    }]);
  });

  it("a pool change", () => {
    const states = [...flat, at(T + 50, [150n, 150n], 300n)];
    expect(run(round(split(), states), 3, T + 60).changes).toMatchObject([{
      causes: [{ kind: "pool", from: 200n, to: 300n }],
      moved: [{ project: 0, from: null, to: "S" }, { project: 1, from: null, to: "S" }],
    }]);
  });

  it("withdrawn, then brought back", () => {
    const states = [
      ...flat,
      at(50, [150n, 150n], 200n, { withdrawn: [true, false] }),
      at(70, [150n, 150n], 200n, { withdrawn: [false, false] }),
    ];
    expect(run(round(both(), states), 3, 80).changes).toMatchObject([
      {
        at: 50,
        causes: [{ kind: "withdrawn", project: 0, withdrawn: true }],
        moved: [{ project: 0, from: "S", to: null }],
      },
      {
        at: 70,
        causes: [{ kind: "withdrawn", project: 0, withdrawn: false }],
        moved: [{ project: 0, from: null, to: "S" }],
      },
    ]);
  });

  it("a tier settling, also when nothing moves", () => {
    const { changes, reached } = run(round(both()), 3, END);
    const picture = new Map([[0, { tier: "S", award: 150n }]]);
    const entry = { block: blockAt(0), moved: [], amounts: [], picture };
    const [s, a, b] = [T + 3600, T + 9900, T + 16200];
    expect(changes).toEqual([
      { ...entry, moment: s, at: s, causes: [{ kind: "settled", tier: "S" }] },
      { ...entry, moment: a, at: a, causes: [{ kind: "settled", tier: "A" }] },
      { ...entry, moment: b, at: b, causes: [{ kind: "settled", tier: "B" }] },
    ]);
    expect(reached).toBe(b);
  });

  it("a cutoff no tier settled at is no moment", () => {
    // "b" leaves 0 inside the first window, so S-Tier settles at the second cutoff. At the
    // first one a price has drifted; it shows at the second.
    const states = [...flat, at(T + 3500, [100n, 150n], 200n, drift)];
    const input = round([...both(), r("b", T + 100, [X, 1], 2)], states);
    expect(run(input, T + 101, T + 5399)).toEqual({ changes: [], reached: T + 101 });
    expect(run(input, T + 101, T + 5400)).toMatchObject({
      changes: [{
        moment: T + 5400,
        at: T + 5400,
        block: blockAt(T + 3500),
        since: blockAt(0),
        causes: [{ kind: "ask", project: 0, from: 150n, to: 100n }, { kind: "settled", tier: "S" }],
        moved: [{ project: 0, from: null, to: "S" }],
      }],
      reached: T + 5400,
    });
  });

  it("a settlement and a ballot in the second before it are one entry with both causes", () => {
    const input = round([...both(), r("b", T + 3599, [1, 2], 2)]);
    expect(run(input, 3, T + 3600).changes).toMatchObject([{
      moment: T + 3600,
      at: T + 3599,
      block: blockAt(T + 3599),
      causes: [
        { kind: "ballot", tokenId: "b", first: false },
        { kind: "settled", tier: "S" },
      ],
    }]);
  });
});

describe("a badge burned", () => {
  it("is a change, caused by a ballot taken back, wherever it lands", () => {
    const burns: [number, object][] = [
      [T - 5, { kind: "revoked", tokenId: "b" }],
      [T + 5, { kind: "revoked", tokenId: "b" }],
    ];
    for (const [time, cause] of burns) {
      const { changes } = run(round([...split(), r("b", time, null, 0)]), 3, time + 10);
      expect(changes).toMatchObject([{
        moment: time + 1,
        at: time,
        block: blockAt(time),
        causes: [cause],
        moved: [{ project: 0, from: null, to: "S" }],
      }]);
    }
  });

  it("after S-Tier settled takes its ballot out of A-Tier; after B-Tier it is no change", () => {
    const input = (time: number) =>
      round(
        [...["a", "b", "c"].map((t, i) => r(t, i + 1, [1, 2])), r("c", time, null, 0)],
        [at(0, [150n, 140n], 300n, drift)],
      );
    const late = run(input(T + 5000), T + 4000, T + 5001);
    expect(late.changes).toMatchObject([{
      at: T + 5000,
      causes: [{ kind: "revoked", tokenId: "c" }],
      moved: [{ project: 1, from: "A", to: null }],
    }]);
    const closed = run(input(END - 10), END - 100, END);
    expect(closed).toEqual({ changes: [], reached: END - 9 });
  });

  it("and minted again: its next ballot is not its first, also resumed between them", () => {
    const input = round([
      ...split(),
      r("b", 50, null, 0),
      r("b", 60, [X, 1], 2),
      r("b", 70, null, 0),
      r("b", 80, [X, 1], 3),
    ]);
    const whole = run(input, 3, 90).changes;
    expect(whole.map((c) => c.causes)).toEqual([
      [{ kind: "revoked", tokenId: "b" }],
      [{ kind: "ballot", tokenId: "b", first: false }],
      [{ kind: "revoked", tokenId: "b" }],
      [{ kind: "ballot", tokenId: "b", first: false }],
    ]);
    for (const time of [3, 51, 61, 71]) {
      const { changes } = changesSince(
        cut(input, time),
        tail(input, time),
        time,
        pictureAt(input, time),
        90,
      );
      expect(changes, `cut at ${time}`).toEqual(whole.filter((c) => c.moment > time));
    }
  });
});

describe("a badge minted back", () => {
  const back = (tokenId: string, time: number) => ({
    ...r(tokenId, time, null, 0),
    back: true as const,
  });

  it("is a change, caused by a ballot back, also resumed between the burn and it", () => {
    const input = round([...split(), r("b", 50, null, 0), back("b", 60)]);
    const whole = run(input, 3, 70).changes;
    expect(whole).toMatchObject([
      { moment: 51, at: 50, causes: [{ kind: "revoked", tokenId: "b" }] },
      {
        moment: 61,
        at: 60,
        block: blockAt(60),
        causes: [{ kind: "back", tokenId: "b" }],
        moved: [{ project: 0, from: "S", to: null }],
      },
    ]);
    for (const time of [3, 51, 60]) {
      const { changes } = changesSince(
        cut(input, time),
        tail(input, time),
        time,
        pictureAt(input, time),
        70,
      );
      expect(changes, `cut at ${time}`).toEqual(whole.filter((c) => c.moment > time));
    }
  });

  it("that returns nothing is no change", () => {
    // Burned again with no ballot since, as after a mint to another wallet.
    const input = round([...split(), r("b", 50, null, 0), r("b", 55, null, 0), back("b", 60)]);
    expect(run(input, 3, 70).changes.map((c) => c.at)).toEqual([50]);
  });
});

describe("the moments looked at", () => {
  it("several changes between two runs, oldest first", () => {
    // The input out of order: a donation between two ballots.
    const states = [...flat, at(T + 50, [150n, 100n])];
    const input = round(
      [
        ...split(),
        r("a", T + 10, [X, 1], 2),
        r("a", T + 90, [1, X], 3),
        r("b", T + 90, [1, X], 2),
      ],
      states,
    );
    const { changes, reached } = run(input, 3, T + 100);
    expect(changes.map((c) => c.at)).toEqual([T + 10, T + 50, T + 90]);
    expect(changes.map((c) => [c.moved, c.amounts])).toEqual([
      [[{ project: 1, from: null, to: "S" }], []],
      [[], [1]],
      [[{ project: 0, from: null, to: "S" }, { project: 1, from: "S", to: null }], []],
    ]);
    expect(reached).toBe(T + 91);
  });

  it("a moment with only tier-to-tier moves", () => {
    const states = [at(0, [150n, 150n], 400n, drift)];
    const input = round([r("a", 1, [1, 2]), r("a", 50, [2, 1], 2)], states);
    expect(run(input, 2, 60).changes).toMatchObject([{
      at: 50,
      moved: [{ project: 0, from: "S", to: "A" }, { project: 1, from: "A", to: "S" }],
      amounts: [],
      picture: new Map([[0, { tier: "A", award: 150n }], [1, { tier: "S", award: 150n }]]),
    }]);
  });

  it("a moment with only awards", () => {
    const states = [...flat, at(50, [120n, 150n])];
    expect(run(round(both(), states), 3, 60).changes).toMatchObject([{
      at: 50,
      moved: [],
      amounts: [0],
      picture: new Map([[0, { tier: "S", award: 120n }]]),
    }]);
  });

  it("nothing changed: no entry", () => {
    const states = [...flat, at(50, [150n, 149n])];
    expect(run(round([...both(), r("b", 60, [1, X], 2)], states), 3, 70))
      .toEqual({ changes: [], reached: 61 });
    expect(run(round(both()), 3, 70)).toEqual({ changes: [], reached: 3 });
  });

  it("only those after `after` and up to `now`", () => {
    const input = round([...split(), r("b", 50, [1, X], 2), r("b", 60, [X, 1], 3)]);
    expect(run(input, 50, 60).changes.map((c) => c.at)).toEqual([50]);
    expect(run(input, 51, 61).changes.map((c) => c.at)).toEqual([60]);
    expect(run(input, 51, 60)).toEqual({ changes: [], reached: 51 });
  });

  it("a donation before S-Tier's first tally", () => {
    const states = [...flat, at(500, [150n, 100n])];
    expect(run(round(split(), states), 3, T - 1).changes).toMatchObject([{
      at: 500,
      causes: [{ kind: "ask", project: 1, from: 150n, to: 100n }],
      moved: [{ project: 1, from: null, to: "S" }],
    }]);
  });

  it("from the beginning, a moment before the first chain state is none", () => {
    const states = [at(100, [150n, 150n], 200n, drift)];
    const input = round([...both(), r("b", 150, [X, 1], 2)], states);
    expect(changesSince(genesis(), input, 0, new Map(), 200)).toMatchObject({
      // Both initiatives short of their 150 from there on: the same empty ballot.
      changes: [],
      reached: 151,
    });
    const funded = changesSince(
      genesis(),
      round([...both(), r("b", 150, [1, X], 2)], states),
      0,
      new Map(),
      200,
    );
    expect(funded.changes.map((c) => c.at)).toEqual([150]);
  });

  it("a price drift shows at the next moment, not at the resume point", () => {
    // The drifted state is the one the run resumes from.
    const states = [...flat, at(T + 50, [150n, 100n], 200n, drift)];
    const input = round([...split(), r("a", T + 100, [1, X], 2)], states);
    const before = pictureAt(input, T + 50);
    expect(before).toEqual(new Map());
    const fold = cut(input, T + 60);
    expect(changesSince(fold, tail(input, T + 60), T + 60, before, T + 100))
      .toEqual({ changes: [], reached: T + 60 });
    expect(changesSince(fold, tail(input, T + 60), T + 60, before, T + 200).changes)
      .toMatchObject([{
        at: T + 100,
        causes: [{ kind: "ballot", tokenId: "a", first: false }],
        moved: [{ project: 1, from: null, to: "S" }],
      }]);
  });

  it("a drift between two moments is the later one's, where lastChange names the earlier", () => {
    const states = [...flat, at(T + 50, [150n, 100n], 200n, drift)];
    // Neither ballot changes anything by itself.
    const receipts = [...split(), r("a", T + 20, [1, X], 2), r("a", T + 100, [1, X], 3)];
    const input = round(receipts, states);
    const { changes } = run(input, 3, T + 200);
    expect(changes.map((c) => c.at)).toEqual([T + 100]);
    expect(lastChange(input, T + 200, replay(input, T + 200))!.at).toBe(T + 20);
    expect(changes[0].moved).toEqual([{ project: 1, from: null, to: "S" }]);
  });
});

describe("whether a ballot is the badge's first, resumed after", () => {
  const first = (input: ReplayInput, cutAt: number, now: number) => {
    const { changes } = changesSince(
      cut(input, cutAt),
      tail(input, cutAt),
      cutAt,
      pictureAt(input, cutAt),
      now,
    );
    expect(changes).toEqual(run(input, cutAt, now).changes);
    return changes.map((c) => c.causes);
  };
  it("its first ballot", () => {
    expect(first(round([...split(), r("b", 50, [1, X], 2)]), 10, 60))
      .toEqual([[{ kind: "ballot", tokenId: "b", first: false }]]);
  });
  it("its ballot was taken back", () => {
    const input = round([...split(), r("b", 10, null), r("b", 50, [X, 1], 1)]);
    expect(cut(input, 20).accepted.has("b")).toBe(false);
    expect(first(input, 20, 60)).toEqual([[{ kind: "ballot", tokenId: "b", first: false }]]);
  });
  it("its first ballot was refused", () => {
    const input = round([r("a", 1, [1, X]), r("b", 2, [9, 9]), r("b", 50, [X, 1], 2)]);
    expect(cut(input, 10).rejected).toMatchObject([{ tokenId: "b" }]);
    expect(first(input, 10, 60)).toEqual([[{ kind: "ballot", tokenId: "b", first: false }]]);
  });
  it("another badge's ballot", () => {
    expect(first(round([r("a", 1, [1, X]), r("b", 50, [X, 1])]), 10, 60))
      .toEqual([[{ kind: "ballot", tokenId: "b", first: true }]]);
  });
});

describe("the fold it goes on from", () => {
  const input = round([...split(), r("b", 50, [1, X], 2), r("b", 60, [X, 1], 3)]);
  it("at the first moment wanted is fine", () => {
    const picture = pictureAt(input, 50);
    expect(changesSince(cut(input, 51), input, 50, picture, 70)).toEqual(run(input, 50, 70));
    expect(changesSince(cut(input, 51), input, 50, picture, 70).changes).toHaveLength(2);
  });
  it("past a ballot or a settlement wanted is an error", () => {
    expect(() => changesSince(cut(input, 52), input, 50, new Map(), 70)).toThrow(/past/);
    const settles = round(both());
    const fold = cut(settles, T + 3700);
    expect(() => changesSince(fold, tail(settles, T + 3700), T + 3599, new Map(), END))
      .toThrow(/past/);
    expect(changesSince(fold, tail(settles, T + 3700), T + 3600, new Map(), T + 4000).changes)
      .toEqual([]);
  });
  it("past nothing wanted is fine", () => {
    expect(changesSince(cut(input, 55), tail(input, 55), 51, pictureAt(input, 51), 70).changes)
      .toEqual(run(input, 51, 70).changes);
  });
  it("without the chain state in force at its time: an error", () => {
    const missing = { ...tail(input, 55), states: [] };
    expect(() => changesSince(cut(input, 55), missing, 55, new Map(), 70)).toThrow(/state/);
  });
});

/** The fixtures of the independent reference, without those no replay accepts. */
const histories = fixtures.filter((f) => !("error" in f)).map((f) => ({
  name: f.name,
  input: {
    schedule: f.history.schedule as Schedule,
    m: f.history.m,
    states: f.history.states.map((s) => ({
      ...s,
      asks: s.asks.map(BigInt),
      poolUsd: BigInt(s.poolUsd),
      poolInitialized: true,
    })),
    receipts: f.history.receipts.map((x) => ({
      ...x,
      ballot: x.ballot === null ? null : Uint8Array.from(x.ballot),
    } as Receipt)),
  } satisfies ReplayInput,
}));
const START = 1;
const endOf = (input: ReplayInput) =>
  input.schedule.firstTallyAt[2] + 2 * input.schedule.initialWindow + 1;
const firstPicture = (input: ReplayInput) => pictureAt(input, START);
/** Right after every block, and every second around the cutoffs. */
const momentsOf = (input: ReplayInput) =>
  [
    ...new Set([
      ...[...input.states, ...input.receipts].map((x) => x.timestamp + 1),
      ...input.schedule.firstTallyAt.flatMap((t) =>
        [0, 100, 150, 175].flatMap((d) => [t + d - 1, t + d, t + d + 1])
      ),
    ]),
  ].filter((t) => t > START && t <= endOf(input)).sort((a, b) => a - b);

/** Any write to `x` or anything in it throws, its maps and sets included. */
function deepFreeze<T>(x: T): T {
  const refuse = () => {
    throw new Error("changed in place");
  };
  if (ArrayBuffer.isView(x) || Object.isFrozen(x)) return x;
  if (x instanceof Map || x instanceof Set) {
    for (const [k, v] of x.entries()) {
      deepFreeze(k);
      deepFreeze(v);
    }
    Object.assign(x, { set: refuse, add: refuse, delete: refuse, clear: refuse });
  } else if (typeof x === "object" && x !== null) Object.values(x).forEach(deepFreeze);
  return Object.freeze(x);
}

/** A fixture walked whole, and cut at each moment: the changes up to it and those after
 * it, everything given frozen. Walked once, by the first test that needs it. */
type Walk = {
  name: string;
  input: ReplayInput;
  whole: ReturnType<typeof run>;
  cuts: { time: number; fold: Fold; head: Change[]; picture: Picture; rest: Change[] }[];
};
let walked: Walk[] | undefined;
const walks = () =>
  walked ??= histories.map((h): Walk => {
    const input = deepFreeze(structuredClone(h.input));
    const end = endOf(input);
    const first = deepFreeze(firstPicture(input));
    const whole = changesSince(deepFreeze(genesis()), input, START, first, end);
    const cuts: Walk["cuts"] = [];
    let last = { time: START, fold: deepFreeze(genesis()), head: [] as Change[], picture: first };
    for (const time of momentsOf(input)) {
      // What came before this cut: the last one's, and the stretch from there, read alone.
      const stretch = upTo(last.time === START ? input : tail(input, last.time), time);
      const head = [
        ...last.head,
        ...changesSince(last.fold, stretch, last.time, last.picture, time).changes,
      ];
      const fold = deepFreeze(cut(input, time));
      const picture = deepFreeze(head.at(-1)?.picture ?? first);
      const rest = changesSince(fold, tail(input, time), time, picture, end).changes;
      last = { time, fold, head, picture };
      cuts.push({ ...last, rest });
    }
    return { name: h.name, input, whole, cuts };
  });
/** The walks take a second or two on their own, and whichever test is first does them. */
const SLOW = 30_000;

describe("on the fixtures", () => {
  it("there is something to see", () => {
    const all = histories.flatMap(({ input }) => run(input, START, endOf(input)).changes);
    expect(all.length).toBeGreaterThan(200);
    expect(all.some((c) => c.causes.length > 1)).toBe(true);
  });

  it("the chain of pictures: all moves in order turn the first picture into the last", () => {
    for (const { name, input } of histories) {
      const { changes } = run(input, START, endOf(input));
      let before = firstPicture(input);
      const tiers = new Map([...before].map(([c, x]) => [c, x.tier]));
      for (const c of changes) {
        for (const x of c.moved) {
          expect(tiers.get(x.project) ?? null, name).toBe(x.from);
          if (x.to) tiers.set(x.project, x.to);
          else tiers.delete(x.project);
        }
        for (const [p, x] of c.picture) {
          const same = before.get(p)?.award === x.award;
          const moved = c.moved.some((y) => y.project === p);
          if (!moved) expect(c.amounts.includes(p), name).toBe(!same);
        }
        expect([...c.picture.keys()]).toEqual([...c.picture.keys()].sort((a, b) => a - b));
        before = c.picture;
      }
      expect([...tiers].sort(), name).toEqual([...before].map(([c, x]) => [c, x.tier]).sort());
      expect(before, name).toEqual(pictureAt(input, endOf(input)));
    }
  });

  it("split at any moment and resumed: the same changes", () => {
    let split = 0;
    for (const { name, input, whole, cuts } of walks()) {
      for (const { time, head, rest } of cuts) {
        expect([...head, ...rest], `${name}, cut at ${time}`).toEqual(whole.changes);
        if (head.length && rest.length) split++;
      }
      // The same stretches, with what comes after each to read as well.
      const pieces = changesSince(
        genesis(),
        input,
        START,
        firstPicture(input),
        cuts[0].time,
      ).changes;
      for (const [i, { time, fold, picture }] of cuts.slice(0, -1).entries()) {
        const to = cuts[i + 1].time;
        pieces.push(...changesSince(fold, tail(input, time), time, picture, to).changes);
      }
      expect(pieces, name).toEqual(whole.changes);
    }
    expect(split).toBeGreaterThan(200);
  }, SLOW);

  it("stopped by until and resumed: the same changes", () => {
    for (const { name, input } of histories) {
      const end = endOf(input);
      const whole = run(input, START, end);
      const out = [];
      let [after, picture] = [START, firstPicture(input)];
      for (let steps = 0;; steps++) {
        expect(steps).toBeLessThan(100);
        // Each run looks at two moments, from the fold of the last one's end.
        let looked = 0;
        const from = after === START ? genesis() : cut(input, after);
        const x = changesSince(
          from,
          after === START ? input : tail(input, after),
          after,
          picture,
          end,
          { until: () => ++looked === 2 },
        );
        expect(looked).toBeLessThanOrEqual(2);
        out.push(...x.changes);
        picture = x.changes.at(-1)?.picture ?? picture;
        if (x.reached === after) break;
        after = x.reached;
      }
      expect(out, name).toEqual(whole.changes);
      expect(after, name).toBe(whole.reached);
    }
  });

  it("the last entry equals lastChange()", () => {
    // lastChange leaves out a settlement that moves nothing and has no moment, block or
    // picture.
    let compared = 0;
    for (const { name, input, cuts } of walks()) {
      // No price drifted on its own: every later state is an event's.
      expect(input.states.slice(1).every((x) => x.event), name).toBe(true);
      for (const { time: now, head } of cuts) {
        const last = head.filter((c) => c.moved.length || c.amounts.length).at(-1);
        const want = lastChange(input, now, replay(input, now), Infinity);
        const got = last &&
          { at: last.at, causes: last.causes, moved: last.moved, amounts: last.amounts };
        expect(got ?? null, `${name}, at ${now}`).toEqual(want);
        if (want) compared++;
      }
    }
    expect(compared).toBeGreaterThan(500);
  }, SLOW);

  it("leaves what it was given unchanged", () => {
    // Everything the walks are given is frozen: a write throws.
    for (const { input, whole, cuts } of walks()) {
      expect(run(structuredClone(input), START, endOf(input))).toEqual(whole);
      for (const { time, picture, rest } of cuts) {
        expect(picture).toEqual(pictureAt(input, time));
        // Nor do the entries reach it, or each other.
        const pictures = [picture, ...rest.map((c) => c.picture)];
        expect(new Set(pictures).size).toBe(pictures.length);
      }
    }
  }, SLOW);
});
