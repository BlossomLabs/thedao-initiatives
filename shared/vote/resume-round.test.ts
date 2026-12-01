import { beforeAll, describe, expect, it, vi } from "vitest";
import { type Hex, keccak256, stringToHex, zeroAddress, zeroHash } from "viem";
import { changesSince } from "./changes";
import { type Checkpoint, decodeCheckpoint, encodeCheckpoint, sameCheckpoint } from "./checkpoint";
import type { VoteManifest } from "./manifest";
import { genesis, windowEnds } from "./quiet-ending";
import {
  type BadgeMove,
  type BallotEvent,
  checkpointAt,
  replayRound,
  type Round,
  roundJson,
  type RoundSource,
} from "./replay-round";
import { transcriptOf } from "./transcript";

const VOTER: Hex = "0x1563915e194D8CfBA1943570603F7606A3115508";
/** A block every 12 s: a block's number and its time are never mixed up. */
const ts = (block: number) => 1000 + 12 * block;
const hash = (block: number): Hex => `0x${block.toString(16).padStart(64, "0")}`;
const blockOf = (block: number) => ({ block, timestamp: ts(block), hash: hash(block) });
const END = 190;

/** S-Tier's first tally is stamped like block 100; A-Tier's is a second after block 133,
 * B-Tier's between two blocks. */
const manifest: VoteManifest = {
  kind: "test",
  chainId: 11155111,
  contract: "0x00000000000000000000000000000000000000C0",
  deployBlock: 1,
  opensAt: ts(5),
  closesAt: 4000,
  schedule: {
    opensAt: ts(5),
    firstTallyAt: [ts(100), ts(133) + 1, ts(165) + 5],
    initialWindow: 120,
    maxWindows: 3,
  },
  poolUsd: "400",
  slugs: ["a", "b", "c", "d"],
  projects: [0, 1, 2, 3].map(() => ({ goalUsd: "150", rfp: false, groups: [] })),
  groups: [],
  independentTiers: 1,
  ballotRules: true,
};
const tallies = manifest.schedule.firstTallyAt.flatMap((
  t,
  i,
) => [t, ...windowEnds(manifest.schedule, i)]);

let nonce = 0;
const vote = (block: number, tokenId: string, ballot: Hex): BallotEvent => ({
  tokenId,
  ballot,
  voter: VOTER,
  nonce: ++nonce,
  timestamp: ts(block),
  block,
  logIndex: 1,
});
const revoke = (block: number, tokenId: string): BallotEvent => ({
  tokenId,
  revoked: true,
  timestamp: ts(block),
  block,
});
const BALLOTS: BallotEvent[] = [
  vote(30, "1", "0x01ff02"),
  vote(30, "2", "0x01ff02"),
  vote(45, "3", "0x0201ff"),
  vote(70, "9", "0xffffffff"),
  // The last block before S-Tier's first tally.
  vote(99, "4", "0x0102ffff"),
  // Two in one block, then one with a donation in its block.
  vote(103, "3", "0x01ffff02"),
  vote(103, "2", "0x01ff0203"),
  vote(107, "5", "0x01ffff02"),
  vote(112, "5", "0x0102ffff"),
  revoke(114, "4"),
  // After S-Tier settled: too late for a first ballot, and one that changes S-Tier's.
  vote(125, "8", "0x01ffffff"),
  vote(126, "3", "0xff01ffff"),
  vote(128, "1", "0x01ff0203"),
  // In A-Tier's span; block 133 is right before its first tally, 143 before a cutoff.
  vote(133, "5", "0x01ff02ff"),
  vote(138, "2", "0x01ffff02"),
  vote(143, "3", "0x0102ffff"),
  vote(155, "1", "0x0103ff02"),
  revoke(168, "9"),
  vote(170, "2", "0x01ff0302"),
];
/** Withdrawals, donations and pool changes. */
const EVENTS = [10, 20, 50, 66, 105, 112, 140, 145, 171];

type Chain = {
  /** Every ask moves at every block, enough to change what is funded. */
  drift?: boolean;
  legacy?: boolean;
  ballots?: BallotEvent[];
  /** Ballots timed as in production: by the head's time while that is before S-Tier's
   * first tally, unless exact times are asked for from an earlier head. */
  headTimed?: boolean;
  /** Two donations before S-Tier's first tally. */
  donations?: boolean;
};
/** The chain as a node at `head` sees it; `log` is every read, in order. */
function chainAt(head: number, o: Chain = {}) {
  const log: string[] = [];
  const seen = (o.ballots ?? BALLOTS).filter((e) => e.block! <= head);
  const src: RoundSource = {
    blockAt: (b) => (log.push(`blockAt ${b}`), Promise.resolve(blockOf(b))),
    finalized: () => (log.push("finalized"), Promise.resolve(blockOf(Math.max(1, head - 3)))),
    head: () => (log.push("head"), Promise.resolve(blockOf(head))),
    blockBefore: (t) => {
      log.push(`blockBefore ${t}`);
      return Promise.resolve(blockOf(Math.min(head, Math.ceil((t - 1000) / 12) - 1)));
    },
    stateAt: (b) => {
      log.push(`stateAt ${b}`);
      const given = [150n, b >= 112 ? 100n : 140n, 150n, b >= 145 ? 60n : 90n];
      if (o.donations) {
        if (b >= 60) given[0] -= 30n;
        if (b >= 80) given[1] -= 60n;
      }
      const drift = (c: number) => o.drift ? BigInt(((b * 7 + c * 3) % 11) * 9) : 0n;
      return Promise.resolve({
        timestamp: ts(b),
        asks: given.slice(0, b >= 66 ? 4 : 3).map((x, c) => x + drift(c)),
        poolUsd: b >= 171 ? 560n : b >= 112 ? 500n : b >= 50 ? 400n : 300n,
        poolInitialized: b >= 20,
        withdrawn: b >= 105 && b < 140 ? [false, false, true] : [],
        valuation: { available: true, issues: [{ project: 0, currency: 1, flags: b }] },
      });
    },
    accountingEventBlocks: (from, to) => {
      log.push(`events ${from} ${to}`);
      return Promise.resolve(
        [...EVENTS, ...o.donations ? [60, 80] : []].filter((b) => b >= from && b <= to),
      );
    },
    balanceChangeBlocks: () => Promise.resolve([]),
    ballots: (after, exactFrom) => {
      log.push(`ballots ${after}${exactFrom === undefined ? "" : ` ${exactFrom}`}`);
      const inexact = o.headTimed && ts(head) < (exactFrom ?? manifest.schedule.firstTallyAt[0]);
      return Promise.resolve({
        events: seen.filter((e) => e.block! > (after ?? 0))
          .map((e) => inexact ? { ...e, timestamp: ts(head) } : e),
        block: BigInt(head),
      });
    },
    committed: (_block, ids) => {
      log.push(`committed ${ids}`);
      const t = transcriptOf(
        seen.map((e) =>
          "revoked" in e
            ? { tokenId: e.tokenId, revoked: true as const }
            : { tokenId: e.tokenId, voter: e.voter, nonce: BigInt(e.nonce), ballot: e.ballot }
        ),
        o.legacy,
      );
      return Promise.resolve({
        transcript: t.transcript,
        recordCount: BigInt(t.count),
        hashes: ids.map((id) => t.lastHash.get(id.toString()) ?? zeroHash),
      });
    },
    rulesHistory: (after) => {
      log.push(`rulesHistory ${after}`);
      // Three from the deploy, the fourth at block 66; "a" is corrected at block 145.
      const added: [number, number][] = [[0, 2], [1, 2], [2, 2], [3, 66], [0, 145]];
      const addedAt: { block: number; logIndex: number }[] = [];
      for (const [id, block] of added) {
        if (block <= head && block > (after ?? 0)) addedAt[id] ??= { block, logIndex: 0 };
      }
      return Promise.resolve({ addedAt, pool: [] });
    },
  };
  return { src, log };
}
type Run = Chain & { from?: Checkpoint; eventsFrom?: number };
const run = (head: number, { from, eventsFrom, ...o }: Run = {}) =>
  replayRound(manifest, chainAt(head, o).src, { now: ts(head) + 1, from, eventsFrom });

type Json = ReturnType<typeof roundJson>;
/** A round as JSON text, apart from what a resumed one says otherwise. */
const body = (st: Round, o: { lastChange: boolean }) => {
  const { live, tiers, ...rest } = roundJson(st, manifest.slugs) as Json & {
    live: { lastChange?: unknown };
  };
  const { lastChange, ...others } = live;
  return JSON.stringify([
    rest,
    tiers.map((t) => t.status === "settled" ? { ...t, confirmed: null } : t),
    others,
    o.lastChange ? lastChange : null,
    { ...st.transcript, block: String(st.transcript.block) },
  ]);
};
const stored = (c: Checkpoint) => decodeCheckpoint(encodeCheckpoint(c));
const same = (a: Checkpoint, b: Checkpoint, what: string) => {
  if (!sameCheckpoint(a, b)) {
    // Only for the message.
    expect({ ...a, lastChange: null }, what).toEqual({ ...b, lastChange: null });
    expect.unreachable(`${what}: the text differs`);
  }
};

const KINDS: { name: string; first: number; run: Run }[] = [
  { name: "asks drifting at every block", first: 100, run: { drift: true } },
  {
    name: "asks drifting, with the events since the opening",
    first: 30,
    run: { drift: true, eventsFrom: manifest.opensAt },
  },
  { name: "asks changing in event blocks only", first: 100, run: {} },
  {
    name: "pre-Nov 14 entries, with the events since the opening",
    first: 20,
    run: { legacy: true, eventsFrom: manifest.opensAt },
  },
];

describe.each(KINDS)("$name", { timeout: 30_000 }, ({ first, run: kind }) => {
  const full: Round[] = []; // By head.
  const at: Checkpoint[] = []; // By block, from the last replay.
  beforeAll(async () => {
    for (let h = first; h <= END; h++) full[h] = await run(h, kind);
    for (let f = first; f <= END; f++) at[f] = checkpointAt(full[END], blockOf(f));
  });

  it("the round has what it is about", () => {
    const st = full[END];
    expect(st.resumed).toBe(false);
    expect(st.tiers[0].status).toBe("settled");
    expect(st.rejected.map((x) => x.reason)).toContain("registration_closed");
    expect(st.rejected.map((x) => x.reason)).toContain("tier_settled");
  });

  it("from a checkpoint at every finalized block: roundJson equals the full replay's", async () => {
    for (let f = first; f <= END; f++) {
      const heads = [f, f + 1, f + 2, f + 7, f + 20, f + 35, END].filter((h) => h <= END);
      for (const h of new Set(heads)) {
        const st = await run(h, { ...kind, from: stored(at[f]) });
        expect(st.resumed).toBe(true);
        expect(st.input.states[0]).toEqual({ ...at[f].lastState, event: false });
        expect(body(st, { lastChange: false }), `from ${f} at ${h}`)
          .toBe(body(full[h], { lastChange: false }));
        expect(st.settlementValuations).toEqual(full[h].settlementValuations);
      }
    }
  });

  it("the same block from any replay gives an equal checkpoint", async () => {
    for (let f = first; f <= END; f++) {
      // Whatever the head of the full replay was.
      for (const h of [f, f + 1, f + 4, f + 15]) {
        if (full[h]) same(checkpointAt(full[h], blockOf(f)), at[f], `${f} from the head ${h}`);
      }
      // From every checkpoint before it, this block's included.
    }
    for (let f0 = first; f0 <= END; f0++) {
      const st = await run(END, { ...kind, from: stored(at[f0]) });
      for (const f of new Set([f0, f0 + 1, f0 + 2, f0 + 5, f0 + 11, f0 + 24, f0 + 40, END])) {
        if (f <= END) same(checkpointAt(st, blockOf(f)), at[f], `${f} from ${f0}`);
      }
    }
  });

  it("a chain of checkpoints, each from the one before at its own head", async () => {
    let c = at[Math.max(first, 100)];
    for (let f = c.block.block + 1; f <= END; f += 1 + f % 3) {
      c = stored(checkpointAt(await run(f, { ...kind, from: c }), blockOf(f)));
      same(c, at[f], `${f} at its own head`);
    }
  });

  it("only the tail is read", async () => {
    for (let f = first; f <= 180; f += 1) {
      const { src, log } = chainAt(END, kind);
      await replayRound(manifest, src, {
        now: ts(END) + 1,
        from: at[f],
        eventsFrom: kind.eventsFrom,
      });
      const next = tallies.filter((p) => p > ts(f) + 1)[0];
      for (const x of log) {
        const [what, n] = x.split(" ");
        if (what === "ballots" || what === "rulesHistory") expect(n).toBe(String(f));
        // The block itself only where a tally is judged by it.
        if (what === "stateAt" && Number(n) <= f) {
          expect([Number(n), next <= ts(f + 1)]).toEqual([f, true]);
        }
        if (what === "events") expect(Number(n)).toBeGreaterThan(f);
      }
    }
  });
});

describe("the last change", { timeout: 30_000 }, () => {
  it("resumed, is what the full replay finds", async () => {
    const eventsFrom = manifest.opensAt;
    const end = await run(END, { eventsFrom });
    const causes = new Set<string>();
    let found = 0;
    for (let h = 100; h <= END; h += 3) {
      const whole = await run(h, { eventsFrom });
      for (const f of [30, 60, 98, 99, 100, 108, 112, 115, 117, 130, 133, 143, 150, 170]) {
        if (f > h) continue;
        const st = await run(h, { eventsFrom, from: checkpointAt(end, blockOf(f)) });
        expect("lastChange" in st, `from ${f} at ${h}`).toBe("lastChange" in whole);
        if (!whole.lastChange) continue;
        found++;
        whole.lastChange.causes.forEach((x) => causes.add(x.kind));
        expect(st.lastChange, `from ${f} at ${h}`).toEqual(whole.lastChange);
      }
    }
    expect(found).toBeGreaterThan(50);
    expect(causes.size).toBeGreaterThan(2);
  });

  it("the checkpoint's stands where the tail has none, also where the full replay gives up", async () => {
    const eventsFrom = manifest.opensAt;
    // "2" sends its ballot again, block after block: nothing changes for over 24 inputs.
    const again = Array.from({ length: 28 }, (_, i) => vote(71 + i, "2", "0x01ff02"));
    const ballots = [...BALLOTS.filter((e) => e.block! <= 70), ...again];
    const whole = await run(98, { eventsFrom, ballots });
    expect(whole.lastChange).toBeNull();
    const c = checkpointAt(await run(75, { eventsFrom, ballots }), blockOf(75));
    expect(c.lastChange).not.toBeNull();
    const st = await run(98, { eventsFrom, ballots, from: c });
    expect(st.lastChange).toEqual(c.lastChange);
    const next = checkpointAt(st, blockOf(98));
    expect(next.lastChange).toEqual(c.lastChange);
    // In a full replay's own checkpoint it is null, and that is not a difference.
    expect(checkpointAt(whole, blockOf(98)).lastChange).toBeNull();
    same(next, checkpointAt(whole, blockOf(98)), "98");
  });

  it("with drifting asks, is the last change since the checkpoint's picture", async () => {
    const eventsFrom = manifest.opensAt;
    const end = await run(END, { drift: true, eventsFrom });
    const from = checkpointAt(end, blockOf(120));
    const st = await run(150, { drift: true, eventsFrom, from });
    const { changes } = changesSince(from.fold, st.input, ts(120) + 1, from.picture, ts(150) + 1);
    const { at, causes, moved, amounts } = changes.filter((c) => c.moved.length || c.amounts.length)
      .at(-1)!;
    expect(st.lastChange).toEqual({ at, causes, moved, amounts });
  });

  it("a settlement that moves nothing is not one", async () => {
    const end = await run(END);
    const { at } = end.tiers[0] as { at: number };
    const f = Math.ceil((at - 1000) / 12) - 1;
    const [before, head] = [f - 1, f + 1];
    const from = checkpointAt(end, blockOf(before));
    const st = await run(head, { from });
    expect([from.fold.settled.length, st.firstOpen]).toEqual([0, 1]);
    const now = ts(head) + 1;
    const { changes } = changesSince(from.fold, st.input, ts(before) + 1, from.picture, now);
    expect(changes.at(-1)).toMatchObject({ causes: [{ kind: "settled" }], moved: [], amounts: [] });
    expect(st.lastChange).toEqual(from.lastChange);
  });
});

describe("a tier settled in the tail", () => {
  it("isn't confirmed though its cutoff is final", async () => {
    const end = await run(END);
    const settledAt = (end.tiers[0] as { at: number }).at;
    const before = Math.ceil((settledAt - 1000) / 12) - 2;
    expect(ts(before) + 1).toBeLessThan(settledAt);
    const confirmed = async (from?: Checkpoint) =>
      (roundJson(await run(END, { from }), manifest.slugs).tiers[0] as { confirmed: boolean })
        .confirmed;
    expect(await confirmed()).toBe(true);
    expect(await confirmed(checkpointAt(end, blockOf(before)))).toBe(false);
    expect(await confirmed(checkpointAt(end, blockOf(before + 2)))).toBe(true);
    // And settled in the checkpoint, only once final, as ever.
    const st = await run(before + 3, { from: checkpointAt(end, blockOf(before + 2)) });
    expect(roundJson(st, manifest.slugs).tiers[0]).toMatchObject({
      status: "settled",
      confirmed: false,
    });
  });
});

describe("a resume refused", () => {
  const from = async (f = 110) => checkpointAt(await run(END), blockOf(f));
  const resume = async (change: (src: RoundSource) => Partial<RoundSource>, c?: Checkpoint) => {
    const { src } = chainAt(END);
    return await replayRound(manifest, { ...src, ...change(src) }, {
      now: ts(END) + 1,
      from: c ?? await from(),
    });
  };
  const mismatch = { code: "transcript_mismatch" };

  it("a tail whose ballots don't match the contract is a transcript_mismatch", async () => {
    await expect(resume((src) => ({
      ballots: async (after) => {
        const { events, block } = await src.ballots(after);
        return { events: events.slice(1), block };
      },
    }))).rejects.toMatchObject(mismatch);
    await expect(resume((src) => ({
      committed: async (b, ids) => ({ ...await src.committed(b, ids), recordCount: 3n }),
    }))).rejects.toMatchObject(mismatch);
  });

  it("nor is one whose checkpoint holds other ballots", async () => {
    const c = await from();
    const wrong = { ...c.transcript, transcript: hash(7) };
    await expect(resume(() => ({}), { ...c, transcript: wrong })).rejects.toMatchObject(mismatch);
    // A badge that sent nothing since the checkpoint: its ballot is compared too.
    const lastHash = new Map(c.transcript.lastHash).set("7", hash(7));
    await expect(resume(() => ({}), { ...c, transcript: { ...c.transcript, lastHash } }))
      .rejects.toMatchObject(mismatch);
  });

  it("a project added after the checkpoint and not in the manifest is round_out_of_date", async () => {
    const added = (id: number) =>
      resume(() => ({
        rulesHistory: () => {
          const addedAt: { block: number; logIndex: number }[] = [];
          addedAt[id] = { block: 150, logIndex: 0 };
          return Promise.resolve({ addedAt, pool: [] });
        },
      }));
    await expect(added(4)).rejects.toMatchObject({
      code: "round_out_of_date",
      message: "round_out_of_date: the contract has 5 projects, the manifest 4",
    });
    // A correction of one it knows isn't one more.
    for (const id of [0, 3]) expect((await added(id)).resumed).toBe(true);
    await expect(resume(() => ({}), { ...await from(), projects: 5 }))
      .rejects.toMatchObject({ code: "round_out_of_date" });
  });

  it("a checkpoint of another number of projects is a plain error", async () => {
    const c = await from(105);
    const other = { ...manifest, slugs: ["a", "b", "c", "d", "e"] };
    const go = (from: Checkpoint) =>
      replayRound(other, chainAt(END).src, { now: ts(END) + 1, from });
    await expect(go(c)).rejects.toThrow("the checkpoint has 4 projects, the manifest 5");
    await expect(go(c)).rejects.not.toHaveProperty("code");
    const settled = await from(150);
    await expect(go({ ...settled, fold: { ...settled.fold, accepted: new Map() } }))
      .rejects.toThrow("the checkpoint has 4 projects, the manifest 5");
  });

  it("a head before the checkpoint is a plain error, whichever read saw it", async () => {
    const c = await from();
    for (const h of [106, 109]) {
      await expect(run(h, { from: c })).rejects
        .toThrow(`the head ${h} is before the checkpoint's block 110`);
      await expect(run(h, { from: c })).rejects.not.toHaveProperty("code");
    }
    // Only the states' node is behind.
    const { input } = await run(109);
    await expect(
      replayRound(manifest, chainAt(END).src, {
        now: ts(END) + 1,
        from: c,
        states: () => Promise.resolve(input.states),
      }),
    ).rejects.toThrow("the head 109 is before the checkpoint's block 110");
    // A moment before it, on a chain past it.
    await expect(
      replayRound(manifest, chainAt(END).src, { now: ts(105), from: c }),
    ).rejects.toThrow("the head 104 is before the checkpoint's block 110");
  });

  it("its block is read by its hash, where a tally is judged by it", async () => {
    // Block 109 is the last before a cutoff, and nothing happened in it.
    const c = await from(109);
    expect(c.lastState.block).toBe(107);
    const read: [number, Hex][] = [];
    const by = (timestamp: number) => (src: RoundSource) => ({
      stateAtHash: async (b: number, h: Hex) => {
        if (b === 109) read.push([b, h]);
        return { ...await src.stateAt(b), ...(b === 109 ? { timestamp } : {}) };
      },
    });
    expect((await resume(by(ts(109)), c)).resumed).toBe(true);
    expect(read).toEqual([[109, hash(109)]]);
    await expect(resume(by(1), c)).rejects.toThrow("the checkpoint's block changed");
  });
});

describe("checkpointAt", () => {
  it("throws where no pool is known, past the head and before its own checkpoint", async () => {
    const st = await run(END);
    expect(() => checkpointAt(st, blockOf(60))).toThrow("no pool at block 60");
    const early = await run(60, { eventsFrom: manifest.opensAt });
    expect(() => checkpointAt(early, blockOf(19))).toThrow("no pool at block 19");
    expect(early.input.states[0]).toMatchObject({ block: 10, poolInitialized: false });
    expect(checkpointAt(early, blockOf(20)).lastState.block).toBe(20);
    expect(() => checkpointAt(early, blockOf(61))).toThrow("doesn't reach block 61");
    // Judged at a past moment, or with ballots read only up to an earlier block.
    const past = await replayRound(manifest, chainAt(END).src, { now: ts(120) + 1 });
    expect(checkpointAt(past, blockOf(120)).block.block).toBe(120);
    expect(() => checkpointAt(past, blockOf(121))).toThrow("doesn't reach block 121");
    const behind = { ...st, transcript: { ...st.transcript, block: 150n } };
    expect(() => checkpointAt(behind, blockOf(151))).toThrow("doesn't reach block 151");
    const resumed = await run(END, { from: checkpointAt(st, blockOf(120)) });
    expect(() => checkpointAt(resumed, blockOf(119))).toThrow("starts after block 119");
  });

  it("the last state is one sampled for what came before, never the block's own", async () => {
    const opts = { eventsFrom: manifest.opensAt };
    for (const h of [104, END]) {
      const st = await run(h, opts);
      // 103 holds ballots, 104 nothing; 99 only becomes the last block before the first
      // tally once 100 exists, and holds a ballot anyway.
      expect(checkpointAt(st, blockOf(104)).lastState).toMatchObject({ block: 103, event: false });
    }
    const st = await run(END, opts);
    expect(checkpointAt(st, blockOf(105)).lastState).toMatchObject({ block: 105, event: true });
    // Block 109 is the last before a cutoff, which only block 110 tells.
    expect(checkpointAt(st, blockOf(109)).lastState.block).toBe(107);
    expect(checkpointAt(st, blockOf(110)).lastState.block).toBe(109);
    // A tally in the second after block 133 is judged by it.
    expect(checkpointAt(await run(133), blockOf(133)).lastState.block).toBe(133);
  });

  it("the projects are those added by the block", async () => {
    const st = await run(END, { eventsFrom: manifest.opensAt });
    const n = (f: number, x: Round = st) => checkpointAt(x, blockOf(f)).projects;
    expect([n(65), n(66), n(150)]).toEqual([3, 4, 4]);
    const tail = await run(END, {
      eventsFrom: manifest.opensAt,
      from: checkpointAt(st, blockOf(60)),
    });
    expect([n(65, tail), n(66, tail), n(150, tail)]).toEqual([3, 4, 4]);
  });

  it("the picture is in project order, and valuations those of the tiers settled", async () => {
    const st = await run(END);
    const settled = checkpointAt(st, blockOf(150));
    expect([...settled.picture.keys()]).toEqual([...settled.picture.keys()].sort());
    expect(settled.picture.size).toBeGreaterThan(1);
    expect(Object.keys(settled.settlementValuations)).toContain("S");
    expect(checkpointAt(st, blockOf(105)).settlementValuations).toEqual({});
  });
});

describe("before S-Tier's first tally, ballots timed as in production", {
  timeout: 30_000,
}, () => {
  const kind: Run = { headTimed: true, donations: true, eventsFrom: manifest.opensAt };
  // The last is S-Tier's first tally itself: from there the times are exact anyway.
  const HEADS = Array.from({ length: 81 }, (_, i) => 20 + i);
  const full: Round[] = [];
  beforeAll(async () => {
    for (const h of HEADS) full[h] = await run(h, kind);
  });

  it("a checkpoint holds the ballots up to its block", () => {
    for (const f of HEADS) {
      const c = checkpointAt(full[99] ?? full[f], blockOf(Math.min(f, 99)));
      const voted = new Set(
        BALLOTS.filter((e) => e.block! <= c.block.block).map((e) => e.tokenId),
      );
      expect([...c.fold.accepted.keys()].sort(), `${f}`).toEqual([...voted].sort());
      expect(c.transcript.count).toBe(BALLOTS.filter((e) => e.block! <= c.block.block).length);
    }
    expect(full[99].accepted.size).toBe(5);
  });

  it("from a checkpoint at every finalized block: the full replay's round, change and checkpoint", async () => {
    for (const f of HEADS) {
      for (const h of new Set([f, f + 1, f + 4, f + 17, 99, 100])) {
        if (h < f || h > 100) continue;
        const from = stored(checkpointAt(full[h], blockOf(f)));
        const st = await run(h, { ...kind, from });
        expect(body(st, { lastChange: false }), `from ${f} at ${h}`)
          .toBe(body(full[h], { lastChange: false }));
        expect(st.lastChange, `from ${f} at ${h}`).toEqual(full[h].lastChange);
        for (const g of [f, Math.min(f + 3, h), h]) {
          same(checkpointAt(st, blockOf(g)), checkpointAt(full[h], blockOf(g)), `${g} from ${f}`);
          same(checkpointAt(st, blockOf(g)), checkpointAt(full[100], blockOf(g)), `${g}, 100`);
        }
      }
    }
  });

  it("changesSince finds each ballot, donation and pool change, from the opening and from a checkpoint", async () => {
    // Drifting asks: each input changes the awards.
    const st = await run(99, { ...kind, drift: true });
    const { input } = st;
    const { changes } = changesSince(genesis(), input, manifest.opensAt, new Map(), ts(99) + 1);
    const blocks = changes.map((c) => c.block);
    expect(blocks).toEqual([30, 45, 50, 60, 66, 70, 80, 99]);
    expect(changes.map((c) => c.at)).toEqual(blocks.map(ts));
    const c = checkpointAt(st, blockOf(50));
    const tail = changesSince(c.fold, input, ts(50) + 1, c.picture, ts(99) + 1).changes;
    expect(tail.map((x) => x.block)).toEqual(blocks.filter((b) => b > 50));
  });

  it("without from or eventsFrom ballots are asked for as ever, and no checkpoint is made", async () => {
    const { src, log } = chainAt(99, kind);
    const st = await replayRound(manifest, src, { now: ts(99) + 1 });
    expect(log).toContain("ballots undefined");
    expect(st.input.receipts.every((r) => r.timestamp === ts(99))).toBe(true);
    for (const f of [60, 99]) {
      expect(() => checkpointAt(st, blockOf(f))).toThrow("exact times");
    }
    // From S-Tier's first tally on they are exact without asking.
    expect((await run(100, { headTimed: true })).basis.exact).toBe(true);
    expect(checkpointAt(await run(104, { headTimed: true }), blockOf(103)).fold.accepted.size)
      .toBe(5);
    // Ballots read at a head before it, the states at one after.
    const late = chainAt(103).src;
    const early = chainAt(99, { headTimed: true }).src;
    const mixed = await replayRound(manifest, {
      ...late,
      ballots: early.ballots,
      committed: early.committed,
    }, { now: ts(103) + 1 });
    expect(mixed.basis.exact).toBe(false);
  });

  it("exact times are asked for with from, and with eventsFrom", async () => {
    const c = checkpointAt(full[99], blockOf(50));
    for (
      const [opts, read] of [[{ from: c }, "ballots 50 0"], [
        { eventsFrom: 0 },
        "ballots undefined 0",
      ]] as const
    ) {
      const { src, log } = chainAt(99, kind);
      await replayRound(manifest, src, { now: ts(99) + 1, ...opts });
      expect(log).toContain(read);
    }
  });

  it("a source whose times aren't the blocks' is an error, never a checkpoint", async () => {
    const c = checkpointAt(full[99], blockOf(40));
    const timed = (change: (e: BallotEvent) => number, from?: Checkpoint) => {
      const { src } = chainAt(99, kind);
      return replayRound(manifest, {
        ...src,
        ballots: async (after, exactFrom) => {
          const { events, block } = await src.ballots(after, exactFrom);
          return { events: events.map((e) => ({ ...e, timestamp: change(e) })), block };
        },
      }, { now: ts(99) + 1, eventsFrom: manifest.opensAt, from });
    };
    // It ignores what was asked: every block at the head's time.
    await expect(timed(() => ts(99))).rejects.toThrow("times");
    // Times that go down, and two times in one block.
    await expect(timed((e) => 5_000 - e.timestamp)).rejects.toThrow("times");
    await expect(timed((e) => e.timestamp + Number(e.tokenId))).rejects.toThrow("times");
    // A ballot after the checkpoint stamped before it would never be applied.
    await expect(timed((e) => e.block === 45 ? ts(40) : e.timestamp, c)).rejects.toThrow("times");
    // Rising, but not the blocks' own: the fold and the transcript would be cut apart.
    const st = await timed((e) => e.timestamp + 13);
    expect(() => checkpointAt(st, blockOf(45))).toThrow("cut");
    expect(() => checkpointAt(st, blockOf(50))).not.toThrow();
    const soon = await timed((e) => e.timestamp - 13);
    expect(() => checkpointAt(soon, blockOf(44))).toThrow("cut");
  });

  it("the results and the reads without from or eventsFrom are those from before", async () => {
    const out: unknown[] = [];
    for (let h = 20; h <= 104; h += 3) {
      const { src, log } = chainAt(h, { headTimed: true, donations: true });
      out.push(
        roundJson(await replayRound(manifest, src, { now: ts(h) + 1 }), manifest.slugs),
        log,
      );
    }
    expect(keccak256(stringToHex(JSON.stringify(out)))).toBe(
      "0x49ba6b54bfbac66c0ff339037435283b9404e5ee5e93beaf4b86612e959ea559",
    );
  });
});

// Taken with main's code (7f851e6), whose replay can't resume.
describe("without from nothing changes", () => {
  it.each([
    {
      name: "drift",
      o: { drift: true } as Chain,
      pinned: "0x50f5a59011de08c1357182a99af0584aba92ef62e6311e47ce37c34af046223e",
    },
    {
      name: "no drift",
      o: {} as Chain,
      pinned: "0x274f9ccdec4509ee4c13982878d9447d9b254f9dfade3ccdc4071a693394a73a",
    },
  ])("the results and the reads in their order: $name", async ({ o, pinned }) => {
    const out: unknown[] = [];
    for (let h = 60; h <= END; h += 5) {
      const { src, log } = chainAt(h, o);
      out.push(
        roundJson(await replayRound(manifest, src, { now: ts(h) + 1 }), manifest.slugs),
        log,
      );
    }
    expect(keccak256(stringToHex(JSON.stringify(out)))).toBe(pinned);
  });
});

/** The badge contract's burns. A round with them has no revocations. */
const burn = (block: number, tokenId: string, logIndex = 0): BadgeMove => ({
  tokenId,
  from: VOTER,
  to: zeroAddress,
  timestamp: ts(block),
  block,
  logIndex,
});
const VOTES: BallotEvent[] = [
  ...BALLOTS.filter((e) => !("revoked" in e)),
  // A badge burned and minted again before S-Tier's first tally, in its windows, and after
  // S-Tier settled (too late to vote).
  vote(35, "6", "0x01ff02"),
  vote(47, "6", "0x0201ff"),
  vote(80, "6", "0x01ff02ff"),
  vote(108, "4", "0x01ffffff"),
  vote(127, "6", "0x01ffffff"),
].sort((a, b) => a.block! - b.block!);
const BURNS: BadgeMove[] = [
  burn(32, "6"), // Before its first ballot.
  burn(41, "6"),
  burn(60, "7"), // Never voted.
  burn(65, "6"),
  burn(75, "6"), // Twice without a ballot in between.
  burn(102, "4"),
  burn(103, "2", 0), // Before its ballot in the block: minted again.
  burn(112, "5", 2), // After it.
  burn(124, "6"),
  burn(132, "7"),
  burn(139, "2"),
  burn(156, "3"),
  burn(168, "9"),
  // After B-Tier settled; "4" had voted again since its first.
  burn(180, "4"),
  burn(186, "1"),
];
type Burned = Run & { hidden?: number[]; exists?: boolean };
/** chainAt, with the burns; `hidden` ones happen but aren't in the logs. */
function burnedAt(head: number, { hidden = [], exists = true, ...o }: Burned = {}) {
  const { src, log } = chainAt(head, { ballots: VOTES, ...o });
  const burns = BURNS.filter((b) => b.block <= head);
  const gone = (id: string) => {
    const last = burns.filter((b) => b.tokenId === id).at(-1);
    const voted = VOTES.filter((e) => e.tokenId === id && e.block! <= head).at(-1);
    return last !== undefined && (!voted || last.block > voted.block! ||
      last.block === voted.block && last.logIndex > (voted as { logIndex: number }).logIndex);
  };
  const burned: RoundSource = {
    ...src,
    ballots: async (after, exactFrom) => {
      const got = await src.ballots(after, exactFrom);
      const inexact = o.headTimed && ts(head) < (exactFrom ?? manifest.schedule.firstTallyAt[0]);
      return {
        ...got,
        badgeMoves: burns.filter((b) => b.block > (after ?? 0) && !hidden.includes(b.block))
          .map((b) => inexact ? { ...b, timestamp: ts(head) } : b),
      };
    },
    committed: async (block, ids) => ({
      ...await src.committed(block, ids),
      ...(exists ? { exists: ids.map((id) => !gone(String(id))) } : {}),
    }),
  };
  return { src: burned, log };
}
const runBurned = (head: number, o: Burned = {}) =>
  replayRound(manifest, burnedAt(head, o).src, {
    now: ts(head) + 1,
    from: o.from,
    eventsFrom: o.eventsFrom,
  });

describe.each([
  { name: "burns, asks drifting", run: { drift: true, eventsFrom: manifest.opensAt } },
  { name: "burns, asks changing in event blocks only", run: { eventsFrom: manifest.opensAt } },
  { name: "burns, without the events since the opening", run: { drift: true } },
  {
    name: "burns, timed as in production",
    run: { headTimed: true, eventsFrom: manifest.opensAt },
  },
] as { name: string; run: Burned }[])("$name", { timeout: 60_000 }, ({ run: kind }) => {
  const first = kind.eventsFrom === undefined ? 100 : 30;
  const full: Round[] = [];
  const at: Checkpoint[] = [];
  beforeAll(async () => {
    for (let h = first; h <= END; h++) full[h] = await runBurned(h, kind);
    for (let f = first; f <= END; f++) at[f] = checkpointAt(full[END], blockOf(f));
  });

  it("the round has what it is about", () => {
    const st = full[END];
    expect(st.closed).toBe(true);
    expect(st.input.receipts.filter((r) => r.ballot === null).map((r) => [r.block, r.tokenId]))
      .toEqual(
        BURNS.filter((b) => b.tokenId !== "7" && b.block !== 32).map((b) => [b.block, b.tokenId]),
      );
    const rejected = st.rejected.filter((x) => x.reason === "registration_closed");
    expect(rejected.map((x) => x.tokenId)).toEqual(expect.arrayContaining(["6", "8"]));
    // Each burn that can changes the round where it lands.
    const plain = { ...kind, ballots: VOTES };
    return Promise.all([41, 65, 102, 112, 139, 156].map(async (b) => {
      const { src } = chainAt(b, plain);
      const st = await replayRound(manifest, src, { now: ts(b) + 1, eventsFrom: kind.eventsFrom });
      if (full[b]) {
        expect([...full[b].accepted.keys()], `${b}`).not.toEqual([...st.accepted.keys()]);
      }
    }));
  });

  it("from a checkpoint at every block: the full replay's round, and its receipts", async () => {
    for (let f = first; f <= END; f++) {
      const heads = [f, f + 1, f + 2, f + 7, f + 20, f + 35, END].filter((h) => h <= END);
      for (const h of new Set(heads)) {
        const st = await runBurned(h, { ...kind, from: stored(at[f]) });
        expect(body(st, { lastChange: false }), `from ${f} at ${h}`)
          .toBe(body(full[h], { lastChange: false }));
        const tail = full[h].input.receipts.filter((r) => r.block > f);
        expect(st.input.receipts, `from ${f} at ${h}`).toEqual(tail);
      }
    }
  });

  it("the same block from any replay gives an equal checkpoint", async () => {
    for (let f = first; f <= END; f++) {
      for (const h of [f, f + 1, f + 4, f + 15]) {
        if (full[h]) same(checkpointAt(full[h], blockOf(f)), at[f], `${f} from the head ${h}`);
      }
    }
    for (let f0 = first; f0 <= END; f0++) {
      const st = await runBurned(END, { ...kind, from: stored(at[f0]) });
      for (const f of new Set([f0, f0 + 1, f0 + 2, f0 + 5, f0 + 11, f0 + 24, f0 + 40, END])) {
        if (f <= END) same(checkpointAt(st, blockOf(f)), at[f], `${f} from ${f0}`);
      }
    }
  });

  it("a checkpoint's transcript and gone badges are those of its block", () => {
    for (let f = first; f <= END; f++) {
      const votes = VOTES.filter((e) => e.block! <= f);
      expect(at[f].transcript.count).toBe(votes.length);
      const gone = new Set(
        votes.map((e) => e.tokenId).filter((id) => {
          const last = full[END].input.receipts.filter((r) => r.tokenId === id && r.block <= f).at(
            -1,
          );
          return last!.ballot === null;
        }),
      );
      expect(at[f].fold.gone, `${f}`).toEqual(gone);
    }
  });

  it("a burn missed is no result, resumed wherever a full replay gives none", async () => {
    const outcome = (p: Promise<Round>) => p.then(() => "result", (e) => e.code ?? e.message);
    const seen = new Set<string>();
    for (const b of BURNS) {
      const hidden = [b.block];
      // The replay that makes the checkpoint isn't asked which badges exist.
      const whole = await runBurned(END, { ...kind, hidden, exists: false });
      const expected = await outcome(runBurned(END, { ...kind, hidden }));
      seen.add(expected);
      for (let f = first; f <= END; f += 1 + f % 4) {
        const from = stored(checkpointAt(whole, blockOf(f)));
        expect(await outcome(runBurned(END, { ...kind, hidden, from })), `${b.block} from ${f}`)
          .toBe(expected);
      }
    }
    expect([...seen].sort()).toEqual(["burns_mismatch", "result"]);
  });

  it("the states asked for are those of the tail's burns and ballots", async () => {
    for (const f of [100, 111, 112, 138, 139, 155, 156, 168, 180]) {
      let asked: number[] = [];
      const { src } = burnedAt(END, kind);
      await replayRound(manifest, src, {
        now: ts(END) + 1,
        from: at[f],
        eventsFrom: kind.eventsFrom,
        states: (blocks) => {
          asked = blocks;
          return Promise.resolve(full[END].input.states.filter((x) => x.block > f));
        },
      });
      expect(asked).toEqual(
        full[END].input.receipts.filter((r) => r.block > f).map((r) => r.block),
      );
    }
  });
});

describe("burns that don't carry their blocks' times", () => {
  const eventsFrom = manifest.opensAt;
  it("are an error, with a checkpoint or the events since the opening", async () => {
    const c = checkpointAt(await runBurned(END, { eventsFrom }), blockOf(110));
    const timed = (change: (b: BadgeMove) => number, from?: Checkpoint) => {
      const { src } = burnedAt(END);
      return replayRound(manifest, {
        ...src,
        ballots: async (after, exactFrom) => {
          const got = await src.ballots(after, exactFrom);
          return {
            ...got,
            badgeMoves: got.badgeMoves!.map((b) => ({ ...b, timestamp: change(b) })),
          };
        },
      }, { now: ts(END) + 1, eventsFrom, from });
    };
    for (const from of [undefined, c]) {
      await expect(timed(() => ts(END), from)).rejects.toThrow("times");
      await expect(timed((b) => b.block === 139 ? ts(105) : b.timestamp, from)).rejects
        .toThrow("times");
    }
    // Rising, but not the blocks' own: the fold and the transcript would be cut apart.
    const st = await timed((b) => b.block === 139 ? b.timestamp + 13 : b.timestamp);
    expect(() => checkpointAt(st, blockOf(139))).toThrow("cut");
    expect(() => checkpointAt(st, blockOf(141))).not.toThrow();
  });
});

// Main's own tests of the round (replay-round.test.ts), cut: `replayRound` there is the real
// one, with every cut of what it replays checked against its result.
describe("in the rounds of replay-round.test.ts", async () => {
  const checked = { cuts: 0, burns: 0, refused: 0 };
  const cutAll = async (
    m: VoteManifest,
    src: RoundSource,
    opts: Parameters<typeof replayRound>[2],
  ) => {
    const past = (after = -1): RoundSource => ({
      ...src,
      ballots: async (a = after) => {
        const got = await src.ballots();
        return {
          ...got,
          events: got.events.filter((e) => e.block! > a),
          ...(got.badgeMoves ? { badgeMoves: got.badgeMoves.filter((b) => b.block > a) } : {}),
        };
      },
    });
    const { states: _, cache: __, lastChangeMemo: ___, log: ____, ...plain } = opts;
    const go = (o: { from?: Checkpoint; noExists?: boolean }) => {
      const s = past();
      return replayRound(m, {
        ...s,
        committed: async (b, ids) => {
          const { exists, ...rest } = await s.committed(b, ids);
          return exists && !o.noExists ? { ...rest, exists } : rest;
        },
      }, { ...plain, eventsFrom: 0, from: o.from });
    };
    const code = (p: Promise<Round>) =>
      p.then((st) => body(st, { lastChange: false }), (e) => `refused: ${e.code}`);
    const outcome = await code(go({}));
    const whole = await go({ noExists: true }).catch(() => null);
    if (!whole) return; // Refused for another reason than a burn: no checkpoint to cut at.
    const { receipts, states } = whole.input;
    const happened = [...receipts, ...states].map((x) => x.block);
    const blocks = [...new Set(happened.flatMap((b) => [b - 1, b, b + 1]))];
    for (const b of blocks.sort((x, y) => x - y)) {
      if (b > whole.head.block || !states.some((x) => x.block <= b)) continue;
      const at = { block: b, timestamp: b, hash: hash(b) };
      let from: Checkpoint;
      try {
        from = checkpointAt(whole, at);
      } catch (e) {
        expect(String(e)).toContain("no pool");
        continue;
      }
      expect(await code(go({ from: stored(from) })), `cut at ${b}`).toBe(outcome);
      checked.cuts++;
      if (outcome.startsWith("refused")) checked.refused++;
      if (receipts.some((r) => r.ballot === null)) checked.burns++;
    }
  };
  vi.doMock("./replay-round", async (original) => {
    const real = await original<typeof import("./replay-round")>();
    return {
      ...real,
      replayRound: async (...args: Parameters<typeof replayRound>) => {
        await cutAll(...args);
        return await real.replayRound(...args);
      },
    };
  });
  await import("./replay-round.test");
  vi.doUnmock("./replay-round");
  it("were cut", () => {
    expect(checked.cuts).toBeGreaterThan(100);
    expect(checked.burns).toBeGreaterThan(20);
    expect(checked.refused).toBeGreaterThan(5);
  });
});

/** The badge contract's burns and mints, in a round with badges minted back. */
const OTHER: Hex = "0x00000000000000000000000000000000000000AA";
const burned = (block: number, tokenId: string, logIndex = 0, from = VOTER): BadgeMove => ({
  tokenId,
  from,
  to: zeroAddress,
  timestamp: ts(block),
  block,
  logIndex,
});
const minted = (block: number, tokenId: string, logIndex = 0, to = VOTER): BadgeMove => ({
  ...burned(block, tokenId, logIndex, zeroAddress),
  to,
});
/** The same wallet, as another node may write it. */
const LOWER = VOTER.toLowerCase() as Hex;
const MOVES: BadgeMove[] = [
  minted(6, "1"),
  minted(6, "6", 1),
  burned(32, "6"), // Before its first ballot.
  minted(33, "6"),
  burned(40, "6"),
  minted(43, "6", 0, LOWER), // Back.
  burned(52, "6"),
  burned(60, "7"), // Never voted.
  minted(62, "7"),
  minted(64, "6", 0, OTHER), // To another wallet: nothing.
  burned(72, "6", 0, OTHER), // With no ballot since.
  minted(76, "6", 0, OTHER), // Nothing left to return; it votes anew at 80.
  burned(95, "9"), // Before S-Tier settles: minted back after, at 128.
  burned(102, "4"),
  minted(104, "4"), // Back within S-Tier's windows.
  burned(112, "5", 2), // After its ballot, and back in the same block.
  minted(112, "5", 3),
  burned(113, "5"), // To zero and back in blocks next to each other.
  minted(114, "5"),
  burned(123, "6", 0, OTHER),
  burned(127, "5"),
  minted(128, "9", 0, LOWER), // The pool was split without it.
  minted(129, "6", 0, OTHER), // Between S-Tier and A-Tier.
  minted(130, "5", 0, OTHER), // Lost to another wallet.
  burned(131, "5", 0, OTHER),
  minted(134, "5"), // Back where it was before: not where it was last burned from.
  burned(140, "2"),
  burned(144, "3"),
  minted(148, "3"), // In A-Tier's windows.
  burned(149, "8"), // Refused when it voted.
  minted(151, "8"),
  minted(162, "2"), // Between A-Tier and B-Tier.
  burned(156, "1"),
  minted(168, "1"),
  burned(167, "9"),
  burned(171, "2"),
  minted(172, "2"),
  burned(173, "4"),
  // After B-Tier settled.
  minted(184, "4"),
  burned(186, "1"),
].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
/** Every ballot of a badge that exists then. */
const CAST: BallotEvent[] = [
  ...BALLOTS.filter((e) => !("revoked" in e) && !(e.tokenId === "5" && e.block === 133)),
  vote(35, "6", "0x01ff02"),
  vote(47, "6", "0x0201ff"),
  vote(80, "6", "0x01ff02ff"),
  vote(157, "3", "0x0102ffff"),
].sort((a, b) => a.block! - b.block!);
type Moved = Run & { hidden?: BadgeMove[]; exists?: boolean };
/** chainAt, with MOVES; `hidden` ones happen but aren't in the logs. */
function movedAt(head: number, { hidden = [], exists = true, ...o }: Moved = {}) {
  const { src, log } = chainAt(head, { ballots: CAST, ...o });
  const moves = MOVES.filter((x) => x.block <= head);
  const gone = (id: string) => moves.filter((x) => x.tokenId === id).at(-1)?.to === zeroAddress;
  const moved: RoundSource = {
    ...src,
    ballots: async (after, exactFrom) => {
      const inexact = o.headTimed && ts(head) < (exactFrom ?? manifest.schedule.firstTallyAt[0]);
      return {
        ...await src.ballots(after, exactFrom),
        badgeMoves: moves.filter((x) => x.block > (after ?? 0) && !hidden.includes(x))
          .map((x) => inexact ? { ...x, timestamp: ts(head) } : x),
      };
    },
    committed: async (block, ids) => ({
      ...await src.committed(block, ids),
      ...(exists ? { exists: ids.map((id) => !gone(String(id))) } : {}),
    }),
  };
  return { src: moved, log };
}
const runMoved = (head: number, o: Moved = {}) =>
  replayRound(manifest, movedAt(head, o).src, {
    now: ts(head) + 1,
    from: o.from,
    eventsFrom: o.eventsFrom,
  });

describe.each([
  { name: "badges minted back, asks drifting", run: { drift: true, eventsFrom: manifest.opensAt } },
  { name: "badges minted back, asks changing in event blocks only", run: {} },
  {
    name: "badges minted back, timed as in production",
    run: { headTimed: true, eventsFrom: manifest.opensAt },
  },
] as { name: string; run: Moved }[])("$name", { timeout: 60_000 }, ({ run: kind }) => {
  const first = kind.eventsFrom === undefined ? 100 : 30;
  const full: Round[] = [];
  const at: Checkpoint[] = [];
  beforeAll(async () => {
    for (let h = first; h <= END; h++) full[h] = await runMoved(h, kind);
    for (let f = first; f <= END; f++) at[f] = checkpointAt(full[END], blockOf(f));
  });

  it("the round has what it is about", () => {
    const st = full[END];
    expect(st.closed).toBe(true);
    // A mint back of the badge's last holder, the badge having voted.
    expect(st.input.receipts.filter((r) => r.back).map((r) => [r.block, r.tokenId])).toEqual([
      [43, "6"],
      [76, "6"],
      [104, "4"],
      [112, "5"],
      [114, "5"],
      [128, "9"],
      [129, "6"],
      [148, "3"],
      [151, "8"],
      [162, "2"],
      [168, "1"],
      [172, "2"],
      [184, "4"],
    ]);
    const has = (h: number, id: string) => full[h]?.accepted.has(id) ?? null;
    // Each that returns a ballot does so in its block, and the others return none.
    for (const [b, id] of [[43, "6"], [104, "4"], [114, "5"], [129, "6"], [148, "3"]] as const) {
      if (full[b - 1]) expect([has(b - 1, id), has(b, id)], `${b}`).toEqual([false, true]);
    }
    for (const [b, id] of [[76, "6"], [128, "9"], [151, "8"], [184, "4"]] as const) {
      if (full[b - 1]) expect([has(b - 1, id), has(b, id)], `${b}`).toEqual([false, false]);
    }
    expect([has(112, "5"), has(134, "5"), has(END, "5")]).toEqual([true, false, false]);
  });

  it("from a checkpoint at every block: the full replay's round, and its receipts", async () => {
    for (let f = first; f <= END; f++) {
      const heads = [f, f + 1, f + 2, f + 7, f + 20, f + 35, END].filter((h) => h <= END);
      for (const h of new Set(heads)) {
        const st = await runMoved(h, { ...kind, from: stored(at[f]) });
        expect(body(st, { lastChange: false }), `from ${f} at ${h}`)
          .toBe(body(full[h], { lastChange: false }));
        const tail = full[h].input.receipts.filter((r) => r.block > f);
        expect(st.input.receipts, `from ${f} at ${h}`).toEqual(tail);
      }
    }
  });

  it("the same block from any replay gives an equal checkpoint", async () => {
    for (let f = first; f <= END; f++) {
      for (const h of [f, f + 1, f + 4, f + 15]) {
        if (full[h]) same(checkpointAt(full[h], blockOf(f)), at[f], `${f} from the head ${h}`);
      }
    }
    for (let f0 = first; f0 <= END; f0++) {
      const st = await runMoved(END, { ...kind, from: stored(at[f0]) });
      for (const f of new Set([f0, f0 + 1, f0 + 2, f0 + 5, f0 + 11, f0 + 24, f0 + 40, END])) {
        if (f <= END) same(checkpointAt(st, blockOf(f)), at[f], `${f} from ${f0}`);
      }
    }
  });

  it("a chain of checkpoints, each from the one before at its own head", async () => {
    for (const step of [1, 2, 3]) {
      let c = at[100];
      for (let f = 101; f <= END; f += step) {
        c = stored(checkpointAt(await runMoved(f, { ...kind, from: c }), blockOf(f)));
        same(c, at[f], `${f} at its own head`);
      }
    }
  });

  it("a checkpoint holds the wallet each burned badge was burned from, and who is gone", () => {
    for (let f = first; f <= END; f++) {
      const last = new Map(MOVES.filter((x) => x.block <= f).map((x) => [x.tokenId, x]));
      const from = [...last.values()].filter((x) => x.to === zeroAddress)
        .map((x) => [x.tokenId, x.from.toLowerCase()]);
      expect([...at[f].burnedFrom].sort(), `${f}`).toEqual(from.sort());
      const receipts = full[END].input.receipts.filter((r) => r.block <= f);
      const lastOf = new Map(receipts.map((r) => [r.tokenId, r]));
      const gone = [...lastOf.values()].filter((r) => r.ballot === null && !r.back)
        .map((r) => r.tokenId);
      expect([...at[f].fold.gone].sort(), `${f}`).toEqual(gone.sort());
    }
  });

  it("a burn or a mint missed is no result, resumed wherever a full replay gives none", async () => {
    const outcome = (p: Promise<Round>) => p.then(() => "result", (e) => e.code ?? e.message);
    const seen = { burn: new Set<string>(), mint: new Set<string>() };
    for (const x of MOVES) {
      const hidden = [x];
      // The replay that makes the checkpoint isn't asked which badges exist.
      const whole = await runMoved(END, { ...kind, hidden, exists: false });
      const heads = new Map<number, string>();
      for (const h of [x.block, x.block + 1, x.block + 5, END]) {
        if (h < 100 || h > END) continue;
        heads.set(h, await outcome(runMoved(h, { ...kind, hidden })));
      }
      for (const o of heads.values()) seen[x.to === zeroAddress ? "burn" : "mint"].add(o);
      for (let f = first; f <= END; f += 1 + f % 3) {
        const from = stored(checkpointAt(whole, blockOf(f)));
        for (const [h, expected] of heads) {
          if (f > h) continue;
          expect(
            await outcome(runMoved(h, { ...kind, hidden, from })),
            `${x.block} of ${x.tokenId} from ${f} at ${h}`,
          ).toBe(expected);
        }
      }
    }
    expect([...seen.burn].sort()).toEqual(["burns_mismatch", "result"]);
    expect([...seen.mint].sort()).toEqual(["burns_mismatch", "result"]);
  });

  it("the states asked for are those of the tail's receipts, mints back too", async () => {
    for (const f of [100, 103, 104, 111, 112, 113, 127, 128, 147, 148, 162, 171, 172, 184]) {
      let asked: number[] = [];
      const { src } = movedAt(END, kind);
      await replayRound(manifest, src, {
        now: ts(END) + 1,
        from: at[f],
        eventsFrom: kind.eventsFrom,
        states: (blocks) => {
          asked = blocks;
          return Promise.resolve(full[END].input.states.filter((x) => x.block > f));
        },
      });
      expect(asked).toEqual(
        full[END].input.receipts.filter((r) => r.block > f).map((r) => r.block),
      );
    }
  });

  it("the last change, resumed, is the full replay's, a ballot back among its causes", async () => {
    if (kind.eventsFrom === undefined || kind.drift) return;
    const causes = new Set<string>();
    for (let h = 100; h <= END; h += 1) {
      const { lastChange } = full[h];
      if (!lastChange) continue;
      lastChange.causes.forEach((x) => causes.add(x.kind));
      for (const f of [60, 99, 103, 104, 112, 128, 129, 147, 148, 160, 168]) {
        if (f > h) continue;
        // The full replay looks 24 inputs back, as the checkpoint's own did.
        const st = await runMoved(h, { ...kind, from: checkpointAt(full[h], blockOf(f)) });
        expect(st.lastChange, `from ${f} at ${h}`).toEqual(lastChange);
      }
    }
    expect(causes).toContain("back");
  });
});

it("a checkpoint whose taken ballots are for another number of projects is refused", async () => {
  const c = stored(checkpointAt(await runMoved(END), blockOf(127)));
  expect([...c.fold.taken.keys()]).toContain("5");
  c.fold.taken.get("5")!.ballot.pop();
  await expect(runMoved(END, { from: c })).rejects.toThrow("3 projects, the manifest 4");
});
