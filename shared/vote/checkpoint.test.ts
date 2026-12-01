import { describe, expect, it } from "vitest";
import { keccak256, stringToHex } from "viem";
import {
  type Checkpoint,
  checkpointKey,
  decodeCheckpoint,
  encodeCheckpoint,
  ENGINE_VERSION,
  sameCheckpoint,
} from "./checkpoint";
import fixtures from "./fixtures/scheduled-replay.json";
import type { VoteManifest } from "./manifest";
import {
  advance,
  type ChainState,
  genesis,
  type Receipt,
  replay,
  type ReplayInput,
  type Schedule,
  windowEnds,
} from "./quiet-ending";
import { type TranscriptEvent, transcriptOf } from "./transcript";

const T = 10_000;
const W = 3600;
const schedule: Schedule = {
  opensAt: 0,
  firstTallyAt: [T, T + 6300, T + 12600],
  initialWindow: W,
  maxWindows: 3,
};
const r = (tokenId: string, timestamp: number, ballot: number[] | null): Receipt => ({
  tokenId,
  nonce: 0,
  ballot: ballot && Uint8Array.from(ballot),
  block: timestamp,
  timestamp,
});
const at = (time: number, asks: bigint[], poolUsd: bigint, event = true): ChainState => ({
  block: time,
  timestamp: time,
  asks,
  poolUsd,
  poolInitialized: true,
  withdrawn: [],
  event,
});

/** A round of four initiatives (S-Tier: 0, A-Tier: 1, B-Tier: 2 and 3) and three voters.
 * Initiative 0 asks too much for a moment inside S-Tier's first window, so S-Tier settles
 * in its second; initiative 1 does the same in each of A-Tier's three windows, so A-Tier
 * settles `forced` at its last; B-Tier's first window changes what it funds and its second
 * is quiet, with something funded. */
function longRound(): ReplayInput {
  const asks = (p0: bigint, p1: bigint, p2: bigint) => [p0, p1, p2, 100n];
  const [lo, hi] = [100n, 9000n];
  return {
    schedule,
    m: 4,
    states: [
      at(0, asks(lo, lo, lo), 1000n, false),
      at(T + 500, asks(hi, lo, lo), 1000n),
      at(T + 1000, asks(lo, lo, lo), 1000n),
      at(T + 7000, asks(lo, hi, lo), 1000n),
      at(T + 8000, asks(lo, lo, lo), 1000n),
      at(T + 9500, asks(lo, hi, lo), 1000n),
      at(T + 10000, asks(lo, lo, lo), 1000n),
      at(T + 11800, asks(lo, hi, lo), 1000n),
      at(T + 12000, asks(lo, lo, lo), 1000n),
      at(T + 13000, asks(lo, lo, hi), 1000n),
      at(T + 13500, asks(lo, lo, lo), 1000n),
    ],
    receipts: [
      r("a", 1, [1, 2, 3, 3]),
      r("b", 2, [1, 2, 3, 3]),
      r("c", 3, [1, 2, 3, 3]),
      r("a", 4, [1, 2, 3, 255]),
    ],
  };
}

const END = T + 12600 + W + 10_000;

describe("the checkpoint's form", () => {
  const full = (): Checkpoint => {
    const input = longRound();
    const time = T + 8000;
    const fold = advance(genesis(), input, time);
    const events: TranscriptEvent[] = [
      {
        tokenId: "1",
        voter: "0x7F1d642DbfD62aD4A8fA9810eA619707d09825D0",
        nonce: 1n,
        ballot: "0x0102ff",
      },
      { tokenId: "2", revoked: true },
    ];
    return {
      block: { block: 77, timestamp: time - 1, hash: `0x${"ab".repeat(32)}` },
      fold,
      transcript: transcriptOf(events),
      legacy: false,
      projects: 3,
      lastState: {
        ...at(5, [1n, 2n, 3n], 2n ** 70n),
        valuation: { available: true, issues: [{ project: 1, currency: 2, flags: 3 }] },
      },
      settlementValuations: { "0": { available: false, issues: [] } },
      picture: new Map([[2, { tier: "S", award: 10n ** 20n }], [0, { tier: "A", award: 0n }]]),
      lastChange: {
        at: 5,
        causes: [{ kind: "ask", project: 1, from: 5n, to: 2n ** 65n }, {
          kind: "settled",
          tier: "S",
        }],
        moved: [{ project: 0, from: null, to: "S" }],
        amounts: [1],
      },
    };
  };

  it("encode then decode is the same checkpoint", () => {
    const c = full();
    expect(c.fold.settled.length).toBeGreaterThan(0);
    const back = decodeCheckpoint(encodeCheckpoint(c));
    expect(back).toEqual(c);
    expect([...back.picture.keys()]).toEqual([2, 0]);
    expect(back.fold.settled[0].awards).toBeInstanceOf(Map);
    expect(encodeCheckpoint(back)).toBe(encodeCheckpoint(c));
    // Another decode shares nothing with this one.
    const again = decodeCheckpoint(encodeCheckpoint(c));
    expect(again.fold.accepted).not.toBe(back.fold.accepted);
    expect(again.transcript.lastHash).not.toBe(back.transcript.lastHash);
  });

  it("a null baseline, a null change and a closed round survive", () => {
    const c = full();
    const fresh = { ...c, fold: genesis(), lastChange: null, picture: new Map() };
    expect(decodeCheckpoint(encodeCheckpoint(fresh))).toEqual(fresh);
    const closed = { ...c, fold: advance(genesis(), longRound(), END) };
    expect(closed.fold.open).toBeNull();
    expect(decodeCheckpoint(encodeCheckpoint(closed))).toEqual(closed);
  });

  it("decode refuses another shape", () => {
    const c = full();
    const text = encodeCheckpoint(c);
    const json = JSON.parse(text);
    const bad = (f: (j: any) => void) => {
      const j = JSON.parse(text);
      f(j);
      expect(() => decodeCheckpoint(JSON.stringify(j))).toThrow();
    };
    expect(() => decodeCheckpoint("not json")).toThrow();
    expect(() => decodeCheckpoint("null")).toThrow();
    expect(() => decodeCheckpoint("[]")).toThrow();
    bad((j) => j.version = 2);
    bad((j) => delete j.version);
    bad((j) => delete j.fold);
    bad((j) => j.block = { ...j.block, hash: 5 });
    bad((j) => j.block = { ...j.block, block: "7" });
    bad((j) => j.legacy = "no");
    bad((j) => j.projects = "3");
    bad((j) => j.transcript.count = "2");
    bad((j) => j.fold.time = "x");
    bad((j) => j.lastState.poolUsd = { $bigint: "1.5" });
    bad((j) => j.lastState.poolUsd = { $bigint: "0x10" });
    bad((j) => j.lastState.poolUsd = { $bigint: " 1" });
    bad((j) => j.lastState.poolUsd = { $bigint: "" });
    bad((j) => j.lastState.poolUsd = 5);
    bad((j) => j.picture = { $map: [[1, { tier: "Z", award: { $bigint: "1" } }]] });
    bad((j) => j.fold.open = { tier: 3, window: 1, baseline: null, quiet: true });
    bad((j) => j.lastChange = { at: 1 });
    expect(json.version).toBe(1);
  });

  it("transcriptOf from a state equals from the start", () => {
    const events: TranscriptEvent[] = [];
    const voter = "0x5793e629c061e7FD642ab6A1b4d552CeC0e2D606" as const;
    for (let i = 0; i < 20; i++) {
      const tokenId = String(i % 4);
      if (i % 5 === 4) events.push({ tokenId, revoked: true });
      else {events.push({
          tokenId,
          voter,
          nonce: BigInt(i),
          ballot: `0x01${(i + 16).toString(16)}`,
        });}
    }
    for (const legacy of [false, true]) {
      const whole = transcriptOf(events, legacy);
      for (let k = 0; k <= events.length; k++) {
        const head = transcriptOf(events.slice(0, k), legacy);
        const frozen = encodeCheckpointState(head);
        expect(transcriptOf(events.slice(k), legacy, head)).toEqual(whole);
        expect(encodeCheckpointState(head)).toBe(frozen); // the state passed in is left alone
      }
    }
  });

  const manifest = (): VoteManifest => ({
    kind: "real",
    chainId: 1,
    contract: "0x00000000000000000000000000000000000000aa",
    deployBlock: 1,
    configRevision: "4",
    configAnchor: { block: 9, hash: `0x${"11".repeat(32)}` },
    opensAt: 0,
    closesAt: 1,
    schedule,
    poolUsd: "0",
    slugs: ["a", "b", "c"],
    projects: [],
    groups: [],
    independentTiers: 1,
  });

  it("each part of the key changes it", () => {
    const base = checkpointKey(manifest());
    expect(checkpointKey(manifest())).toBe(base);
    const changes: ((m: VoteManifest) => void)[] = [
      (m) => m.contract = "0x00000000000000000000000000000000000000ab",
      (m) => m.schedule = { ...m.schedule, opensAt: 1 },
      (m) => m.schedule = { ...m.schedule, firstTallyAt: [T, T + 6300, T + 12601] },
      (m) => m.schedule = { ...m.schedule, initialWindow: W + 1 },
      (m) => m.schedule = { ...m.schedule, maxWindows: 4 },
      (m) => m.slugs = ["a", "b"],
      (m) => m.configRevision = "5",
      (m) => m.configAnchor = { block: 9, hash: `0x${"22".repeat(32)}` },
    ];
    const keys = new Set([base]);
    for (const change of changes) {
      const m = manifest();
      change(m);
      keys.add(checkpointKey(m));
    }
    expect(keys.size).toBe(changes.length + 1);
    expect(checkpointKey(manifest())).toContain(`${ENGINE_VERSION}`);
  });

  it("sameCheckpoint sees one changed share", () => {
    const a = full();
    const b = decodeCheckpoint(encodeCheckpoint(a));
    expect(sameCheckpoint(a, b)).toBe(true);
    b.lastChange = null; // the change log is left out
    expect(sameCheckpoint(a, b)).toBe(true);
    const s = b.fold.settled[0];
    const [project, paid] = [...s.shares][0];
    const [badge, amount] = [...paid][0];
    paid.set(badge, amount + 1n);
    expect(project).toBeGreaterThanOrEqual(0);
    expect(sameCheckpoint(a, b)).toBe(false);
  });

  it("keeps the badges gone, refuses a fold without them, and sees one more", () => {
    const c = full();
    const gone = { ...c, fold: { ...c.fold, gone: new Set(["b", "a"]) } };
    const text = encodeCheckpoint(gone);
    expect([...decodeCheckpoint(text).fold.gone]).toEqual(["b", "a"]);
    expect(sameCheckpoint(gone, decodeCheckpoint(text))).toBe(true);
    expect(sameCheckpoint(gone, c)).toBe(false);
    const none: unknown = undefined;
    for (const x of [none, null, ["a"], { $map: [] }, { $set: [1] }, { $set: "a" }]) {
      const j = JSON.parse(text);
      j.fold.gone = x;
      expect(() => decodeCheckpoint(JSON.stringify(j)), JSON.stringify(x)).toThrow("checkpoint:");
    }
  });
});

function encodeCheckpointState(t: ReturnType<typeof transcriptOf>) {
  return JSON.stringify([
    t.transcript,
    t.count,
    [...t.lastHash],
    [...t.nonces].map(([k, v]) => [k, String(v)]),
  ]);
}

/** The replay's results as text that doesn't depend on engine details: bigints as
 * strings, Maps and Sets as entry arrays, keys sorted. */
function canon(x: unknown): unknown {
  if (typeof x === "bigint") return `${x}n`;
  if (x instanceof Map) return { map: [...x].map(([k, v]) => [canon(k), canon(v)]) };
  if (x instanceof Set) return { set: [...x].map(canon) };
  if (x instanceof Uint8Array) return { bytes: [...x] };
  if (Array.isArray(x)) return x.map(canon);
  if (x && typeof x === "object") {
    return Object.fromEntries(
      Object.entries(x).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : 1)
        .map(([k, v]) => [k, canon(v)]),
    );
  }
  return x;
}

describe("the engine's results", () => {
  it("the engine's results for the fixtures hash to a pinned value", () => {
    const results: unknown[] = [];
    for (const f of fixtures) {
      const h = f.history;
      const input: ReplayInput = {
        schedule: h.schedule as Schedule,
        m: h.m,
        states: h.states.map((s) => ({
          ...s,
          asks: s.asks.map(BigInt),
          poolUsd: BigInt(s.poolUsd),
          poolInitialized: true,
        })),
        receipts: h.receipts.map((x) => ({
          ...x,
          ballot: x.ballot === null ? null : Uint8Array.from(x.ballot),
        })),
      };
      try {
        results.push(canon(replay(input, h.now)));
      } catch (e) {
        results.push({ error: (e as Error).message });
      }
    }
    const long = longRound();
    for (
      const now of [T - 1, T + 4000, T + 8000, T + 12000, T + 14000, T + 16000, T + 21000, END]
    ) {
      results.push(canon(replay(long, now)));
    }
    const closed = replay(long, END);
    // Every tier settled after its first window with something funded, and one was forced.
    closed.tiers.forEach((t, k) => {
      expect(t.status).toBe("settled");
      if (t.status !== "settled") return;
      expect(t.at).toBeGreaterThan(windowEnds(schedule, k)[0]);
      expect(t.funded.length).toBeGreaterThan(0);
    });
    expect(closed.tiers.map((t) => t.status === "settled" && t.forced)).toEqual([
      false,
      true,
      false,
    ]);
    const hash = keccak256(stringToHex(JSON.stringify(results)));
    expect(hash, "The replay's results changed: bump ENGINE_VERSION, then update this hash.")
      .toBe("0x4199d48cd7cb2af35319ff876771c0d22caa31de3698d6f21649e3215b332485");
  });

  it("the engine's results for a round with burns hash to a pinned value", () => {
    const { results, rounds } = burnResults();
    const status = (k: number) => rounds[k].tiers.map((t) => t.status);
    expect(status(0)).toEqual(["settled", "settled", "settled"]);
    // Each burn changed something; the one after B-Tier settled didn't.
    expect(new Set(results.slice(0, 5).map((x) => JSON.stringify(x))).size).toBe(5);
    expect(results[5]).toEqual(results[4]);
    const hash = keccak256(stringToHex(JSON.stringify(results)));
    expect(hash, "The replay's results changed: bump ENGINE_VERSION, then update this hash.")
      .toBe("0x27f9f3390258f4addbcc8421a1bf4316466cc7bc806ea887979918b893e42ed6");
  });
});

/** longRound with badges burned one after another: before S-Tier settles (and minted again),
 * between S-Tier and A-Tier, between A-Tier and B-Tier, and after B-Tier settled. Each
 * result at the end has one burn more; then the last one's, read as it goes. */
function burnResults() {
  const long = longRound();
  const cut = [...long.receipts, r("d", 5, [1, 2, 3, 3]), r("e", 6, [1, 2, 3, 3])];
  const burns: Receipt[][] = [
    [],
    [r("d", T + 600, null)],
    [r("e", T + 700, null), r("e", T + 800, [1, 2, 3, 255])],
    [r("e", T + 5800, null), r("e", T + 5900, [1, 2, 3, 255])],
    [r("a", T + 12700, null)],
    [r("b", END - 100, null)],
  ];
  const inputs = burns.map((_, k) => ({
    ...long,
    states: long.states.map((x) => ({ ...x, poolUsd: x.poolUsd / 2n })),
    receipts: [...cut, ...burns.slice(0, k + 1).flat()]
      .sort((a, b) => a.timestamp - b.timestamp),
  }));
  const rounds = inputs.map((x) => replay(x, END));
  const last = inputs.at(-1)!;
  const along = [T + 650, T + 4000, T + 5850, T + 8000, T + 12650, T + 14000, END - 150];
  return {
    rounds,
    results: [...rounds, ...along.map((now) => replay(last, now))].map(canon),
  };
}
