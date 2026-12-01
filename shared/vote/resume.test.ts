import { describe, expect, it, vi } from "vitest";
import fixtures from "./fixtures/scheduled-replay.json";
import {
  advance,
  type ChainState,
  type Fold,
  genesis,
  type Receipt,
  replay,
  type ReplayInput,
  type RoundState,
  type Schedule,
  view,
} from "./quiet-ending";

// Every round quiet-ending.test.ts builds, as its own tests run below, is cut too: `replay`
// is the real one, with every cut of the same input checked against its result.
const checked = vi.hoisted(() => ({ cuts: 0 }));
vi.mock("./quiet-ending", async (original) => {
  const real = await original<typeof import("./quiet-ending")>();
  return {
    ...real,
    replay: (input: ReplayInput, now: number) => {
      const whole = real.replay(input, now);
      cutEverywhere(input, now, whole);
      return whole;
    },
  };
});

const T = 10_000;
const X = 255;
const schedule: Schedule = {
  opensAt: 0,
  firstTallyAt: [T, T + 6300, T + 12600],
  initialWindow: 3600,
  maxWindows: 3,
};
/** One block a second: a receipt's block is its timestamp. */
const r = (tokenId: string, timestamp: number, ballot: number[] | null): Receipt => ({
  tokenId,
  nonce: timestamp,
  ballot: ballot && Uint8Array.from(ballot),
  block: timestamp,
  timestamp,
});
const at = (time: number, asks: bigint[], poolUsd: bigint, out: number[] = []): ChainState => ({
  block: time,
  timestamp: time,
  asks,
  poolUsd,
  poolInitialized: true,
  withdrawn: asks.map((_, c) => out.includes(c)),
  event: time > 0,
});
/** Two voters, pool 200 (100 each), two proposals needing 150: both on 0 funds it. */
const base = () => [r("a", 1, [1, X]), r("b", 2, [1, X])];
const round = (receipts: Receipt[], extra: Partial<ReplayInput> = {}): ReplayInput => ({
  schedule,
  m: 2,
  states: [at(0, [150n, 150n], 200n)],
  receipts,
  ...extra,
});

/** What is stamped before `time`. */
const upTo = (input: ReplayInput, time: number): ReplayInput => ({
  ...input,
  states: input.states.filter((x) => x.timestamp < time),
  receipts: input.receipts.filter((x) => x.timestamp < time),
});
/** What a resumed run reads: the last state before the cut, then everything after it. */
const after = (input: ReplayInput, time: number): ReplayInput => ({
  ...input,
  states: [
    ...input.states.filter((x) => x.timestamp < time).slice(-1)
      .map((x) => ({ ...x, event: false })),
    ...input.states.filter((x) => x.timestamp >= time),
  ],
  receipts: input.receipts.filter((x) => x.timestamp >= time),
});
const cut = (input: ReplayInput, time: number): Fold => advance(genesis(), upTo(input, time), time);
const resumed = (input: ReplayInput, time: number, now: number): RoundState =>
  view(cut(input, time), after(input, time), now);
/** The time right after every block of `input` that is past at `now`. */
const cuts = (input: ReplayInput, now: number): number[] =>
  [...new Set([...input.states, ...input.receipts].map((x) => x.timestamp + 1))]
    .filter((time) => time <= now).sort((a, b) => a - b);
function cutEverywhere(input: ReplayInput, now: number, whole: RoundState) {
  for (const time of cuts(input, now)) {
    expect(resumed(input, time, now), `cut at ${time}`).toEqual(whole);
    checked.cuts++;
  }
}
/** Any write to `x` or anything in it throws, its maps and sets included. */
function deepFreeze<T>(x: T): T {
  const refuse = () => {
    throw new Error("the fold was changed");
  };
  if (x instanceof Map || x instanceof Set) {
    for (const [k, v] of x.entries()) {
      deepFreeze(k);
      deepFreeze(v);
    }
    Object.assign(x, { set: refuse, add: refuse, delete: refuse, clear: refuse });
  } else if (typeof x === "object" && x !== null) Object.values(x).forEach(deepFreeze);
  return Object.freeze(x);
}

/** The fixtures of the independent reference; those whose input no replay accepts apart. */
const histories = fixtures.filter((f) => !("error" in f)).map((f) => ({
  name: f.name,
  now: f.history.now,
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
/** Past the latest cutoff, so every tier settles whatever the fixture's own `now`. */
const closedAt = (input: ReplayInput) =>
  input.schedule.firstTallyAt[2] + 2 * input.schedule.initialWindow + 1;

describe("cut at every block and resumed equals the full replay", () => {
  for (const { name, input, now } of histories) {
    it(name, () => {
      cutEverywhere(input, now, replay(input, now));
      const end = closedAt(input);
      const whole = replay(input, end);
      expect(whole.closed).toBe(true);
      cutEverywhere(input, end, whole);
    });
  }
  describe("in the rounds of quiet-ending.test.ts", async () => {
    await import("./quiet-ending.test");
    it("were cut", () => expect(checked.cuts).toBeGreaterThan(200));
  });
});

describe("a fold", () => {
  const extends_ = round([
    ...base(),
    r("b", T + 100, [X, 1]),
    r("b", T + 3700, [1, X]),
    r("b", T + 3700, [X, 1]),
    r("a", T + 6000, [1, 2]),
  ]);

  it("advancing in two steps equals one", () => {
    for (const { input, now } of histories) {
      const times = cuts(input, now);
      const one = cut(input, now);
      for (const time of times) {
        expect(advance(cut(input, time), after(input, time), now), `cut at ${time}`).toEqual(one);
      }
      // All the cuts, one after another.
      let f = genesis();
      let from = 0;
      for (const time of [...times, now]) {
        f = advance(f, upTo(after(input, from), time), time);
        from = time;
      }
      expect(f).toEqual(one);
    }
  });

  it("advance leaves its fold unchanged", { timeout: 30_000 }, () => {
    for (const { input } of histories) {
      const end = closedAt(input);
      for (const time of cuts(input, end)) {
        const f = deepFreeze(cut(input, time));
        advance(f, after(input, time), end);
        const st = view(f, after(input, time), end);
        // Nor do the result's own collections reach it.
        st.accepted.clear();
        st.acceptedNonces.clear();
        st.acceptedLengths.clear();
        st.rejected.splice(0);
        st.settleInputs.splice(0);
      }
    }
  });

  it("a time before the fold's own is refused", () => {
    const f = cut(extends_, T + 101);
    expect(() => advance(f, after(extends_, T + 101), T + 100)).toThrow(/past/);
    expect(() => view(f, after(extends_, T + 101), T + 100)).toThrow(/past/);
    expect(advance(f, after(extends_, T + 101), T + 101)).toEqual(f);
  });

  it("input before the fold's time is not applied again", () => {
    for (const time of cuts(extends_, T + 6001)) {
      expect(view(cut(extends_, time), extends_, T + 6001)).toEqual(replay(extends_, T + 6001));
    }
  });

  it("no pool yet: no tally passes; initialized after the first tally: refused", () => {
    const waiting = { ...at(0, [150n, 150n], 0n), poolInitialized: false };
    const late = round(base(), { states: [waiting, at(T + 5, [150n, 150n], 200n)] });
    const f = cut(late, T + 5);
    expect(f.open).toEqual({ tier: 0, window: 1, baseline: null, quiet: true });
    expect(() => advance(f, after(late, T + 5), T + 10)).toThrow(/initialized after/);
  });

  it("a cut inside a window keeps its baseline and quiet", () => {
    const settled = { funded: [0], covered: [], withdrawn: [] };
    expect(cut(extends_, T - 1).open)
      .toEqual({ tier: 0, window: 1, baseline: null, quiet: true });
    for (const time of [T, T + 100]) {
      expect(cut(extends_, time).open)
        .toEqual({ tier: 0, window: 1, baseline: settled, quiet: true });
    }
    const loud = cut(extends_, T + 101);
    expect(loud.open).toEqual({ tier: 0, window: 1, baseline: settled, quiet: false });
    // b moving back before the cutoff doesn't make the window quiet again.
    const back = round([...base(), r("b", T + 100, [X, 1]), r("b", T + 200, [1, X])]);
    expect(resumed(back, T + 101, T + 3600).tiers[0])
      .toMatchObject({ status: "settling", window: 2 });
    expect(cut(extends_, T + 3700).open)
      .toEqual({ tier: 0, window: 2, baseline: { ...settled, funded: [] }, quiet: true });
    expect(cut(extends_, T + 20_000).open).toBeNull();
  });

  it("a cut at the second before, at and after a cutoff", { timeout: 30_000 }, () => {
    const input = round([
      ...base(),
      r("b", T + 3599, [1, 2]),
      r("a", T + 3600, [X, 1]),
      r("c", T + 3601, [1, X]),
    ]);
    expect(cut(input, T + 3599).settled).toEqual([]);
    expect(cut(input, T + 3600).settled[0]).toMatchObject({ tier: "S", at: T + 3600 });
    const points = input.schedule.firstTallyAt.flatMap((t) =>
      [t, t + 3600, t + 5400, t + 6300].flatMap((p) => [p - 1, p, p + 1])
    );
    for (const round of [input, extends_]) {
      for (const now of [...points, T + 20_000]) {
        for (const time of points.filter((p) => p <= now)) {
          expect(resumed(round, time, now), `cut at ${time}, read at ${now}`)
            .toEqual(replay(round, now));
        }
      }
    }
  });

  it("a revocation after the cut", () => {
    // Before S-Tier settles the badge leaves the roll; after, its vote comes too late.
    const before = round([...base(), r("b", T + 50, null), r("b", T + 3700, [1, X])]);
    expect(resumed(before, T + 1, T + 3800).accepted.has("b")).toBe(false);
    expect(resumed(before, T + 1, T + 3800)).toEqual(replay(before, T + 3800));
    const late = round([...base(), r("b", T + 3700, null), r("b", T + 3800, [1, X])]);
    expect(resumed(late, T + 3601, T + 3900).accepted.has("b")).toBe(false);
    expect(resumed(late, T + 3601, T + 3900).rejected)
      .toEqual([{ tokenId: "b", nonce: T + 3800, reason: "registration_closed" }]);
    expect(resumed(late, T + 3601, T + 3900)).toEqual(replay(late, T + 3900));
  });

  it("a withdrawal undone after the cut", () => {
    const input = round([r("a", 1, [1, 2]), r("b", 2, [1, 2])], {
      states: [
        at(0, [150n, 150n], 200n),
        at(T - 100, [150n, 150n], 200n, [0]),
        at(T + 7000, [150n, 150n], 200n),
      ],
    });
    const st = resumed(input, T + 3700, T + 20_000);
    expect(st.tiers[0]).toMatchObject({ status: "settled", funded: [], withdrawn: [0] });
    expect(st.tiers[1]).toMatchObject({ status: "settled", funded: [0] });
    expect(st).toEqual(replay(input, T + 20_000));
  });

  it("a ballot that lists fewer projects than m", () => {
    const input = round([
      r("a", 1, [1]),
      r("b", 2, [1]),
      r("a", T + 3700, [1]),
      r("b", T + 3800, [X, 1]),
    ]);
    const st = resumed(input, 3, T + 3900);
    expect([...st.accepted.get("a")!]).toEqual([1, X]);
    expect(st.acceptedLengths.get("b")).toBe(1);
    expect(st.rejected).toEqual([{ tokenId: "b", nonce: T + 3800, reason: "tier_settled" }]);
    expect(st).toEqual(replay(input, T + 3900));
  });

  it("with states only up to the first tally, view before it equals replay", () => {
    for (const { input } of histories) {
      const start = input.schedule.firstTallyAt[0];
      const early = { ...input, states: input.states.filter((x) => x.timestamp < start) };
      for (const time of cuts(early, start - 1)) {
        expect(resumed(early, time, start - 1)).toEqual(replay(input, start - 1));
      }
    }
  });
});

describe("badges minted back", () => {
  const back = (tokenId: string, timestamp: number): Receipt => ({
    ...r(tokenId, timestamp, null),
    back: true,
  });
  /** S-Tier settles at T + 3600, A-Tier's first tally is T + 6300. */
  const S_AT = T + 3600;
  const END = T + 20_000;
  const voters = () => ["a", "b", "c"].map((t, i) => r(t, i + 1, [1, 2]));
  const states = [at(0, [90n, 90n], 300n)];
  const rounds: Record<string, Receipt[]> = {
    "in the block of the burn": [r("c", T + 10, null), back("c", T + 10)],
    "in the next block": [r("c", T + 10, null), back("c", T + 11)],
    "before S-Tier settles": [r("c", 50, null), back("c", T + 20)],
    "at S-Tier's cutoff": [r("c", T + 10, null), back("c", S_AT)],
    "after S-Tier settled, burned before": [r("c", T + 10, null), back("c", S_AT + 10)],
    "after S-Tier settled, burned after": [r("c", S_AT + 5, null), back("c", S_AT + 10)],
    "after A-Tier settled": [r("c", S_AT + 5, null), back("c", T + 9901)],
    "after B-Tier settled": [r("c", T + 12_000, null), back("c", T + 19_000)],
    "twice": [
      r("c", T + 10, null),
      back("c", T + 20),
      r("c", S_AT + 5, null),
      back("c", S_AT + 10),
    ],
    "after a new ballot": [
      r("c", T + 10, null),
      r("c", T + 20, [2, 1]),
      r("c", T + 30, null),
      back("c", T + 40),
    ],
    "to another wallet in between": [
      r("c", T + 10, null),
      r("c", T + 30, null),
      back("c", T + 40),
    ],
    "then voting again": [r("c", T + 10, null), back("c", T + 20), r("c", T + 30, [2, 1])],
  };

  it.each(Object.entries(rounds))("%s: cut at every block", (_name, moves) => {
    const input = round([...voters(), ...moves], { states });
    for (const now of [T + 15, T + 25, S_AT, S_AT + 20, T + 7000, T + 9902, END]) {
      cutEverywhere(input, now, replay(input, now));
    }
    for (const time of cuts(input, END)) {
      const f = deepFreeze(cut(input, time));
      advance(f, after(input, time), END);
      // Two steps equal one.
      expect(advance(f, after(input, time), END), `cut at ${time}`).toEqual(cut(input, END));
    }
  });

  it("the fold keeps the ballot a burn took until it is returned or voted anew", () => {
    const taken = (
      name: string,
      time: number,
    ) => [...cut(round([...voters(), ...rounds[name]], { states }), time).taken];
    const c = ["c", { ballot: [1, 2], nonce: 3, length: 2 }];
    expect(taken("before S-Tier settles", 51)).toEqual([c]);
    expect(taken("before S-Tier settles", T + 21)).toEqual([]);
    expect(taken("then voting again", T + 31)).toEqual([]);
    expect(taken("after a new ballot", T + 21)).toEqual([]);
    expect(taken("after a new ballot", T + 31))
      .toEqual([["c", { ballot: [2, 1], nonce: T + 20, length: 2 }]]);
    expect(taken("to another wallet in between", T + 31)).toEqual([]);
    // Refused: it stays taken.
    expect(taken("after S-Tier settled, burned before", END)).toEqual([c]);
  });

  it("a badge minted back isn't gone, whether or not its ballot returns", () => {
    for (const [name, moves] of Object.entries(rounds)) {
      for (const time of cuts(round([...voters(), ...moves], { states }), END)) {
        const last = moves.filter((x) => x.timestamp < time).at(-1);
        const gone = last && last.ballot === null && !last.back ? ["c"] : [];
        expect([...cut(round([...voters(), ...moves], { states }), time).gone], `${name}, ${time}`)
          .toEqual(gone);
      }
    }
  });
});
