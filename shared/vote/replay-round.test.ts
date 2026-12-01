import { describe, expect, it } from "vitest";
import { type Hex, zeroAddress, zeroHash } from "viem";
import type { StateCache } from "./chain-states";
import type { VoteManifest } from "./manifest";
import { type BallotEvent, replayRound, roundJson, type RoundSource } from "./replay-round";
import { transcriptOf } from "./transcript";

const VOTER: Hex = "0x1563915e194D8CfBA1943570603F7606A3115508";
/** S-Tier's first tally at 1000, one window of 100 s: it settles at 1100 if quiet. */
const manifest: VoteManifest = {
  kind: "test",
  chainId: 11155111,
  contract: "0x00000000000000000000000000000000000000C0",
  deployBlock: 1,
  opensAt: 0,
  closesAt: 3100,
  schedule: { opensAt: 0, firstTallyAt: [1000, 2000, 3000], initialWindow: 100, maxWindows: 1 },
  poolUsd: "200",
  slugs: ["a", "b", "c"],
  projects: [0, 1, 2].map(() => ({ goalUsd: "150", rfp: false, groups: [] })),
  groups: [],
  independentTiers: 1,
};

/** One block a second: block b has timestamp b. Two badges rank a in S-Tier. */
function fakeSource(o: { head: number; transcript?: Hex }) {
  const events: BallotEvent[] = [
    { tokenId: "1", ballot: "0x01ffff", voter: VOTER, nonce: 1, timestamp: 500, block: 500 },
    { tokenId: "2", ballot: "0x01ffff", voter: VOTER, nonce: 1, timestamp: 600, block: 600 },
  ];
  const stateReads: number[] = [];
  const src: RoundSource = {
    blockAt: (b) =>
      Promise.resolve({ block: b, timestamp: b, hash: `0x${b.toString(16).padStart(64, "0")}` }),
    finalized: () => Promise.resolve({ block: o.head - 100, timestamp: o.head - 100 }),
    head: () => Promise.resolve({ block: o.head, timestamp: o.head }),
    blockBefore: (t) => {
      const b = Math.min(o.head, t - 1);
      return Promise.resolve({ block: b, timestamp: b });
    },
    stateAt: (b) => {
      stateReads.push(b);
      return Promise.resolve({
        timestamp: b,
        asks: [150n, 150n, 150n],
        poolUsd: 200n,
        poolInitialized: true,
        withdrawn: [],
      });
    },
    accountingEventBlocks: () => Promise.resolve([]),
    balanceChangeBlocks: () => Promise.resolve([]),
    ballots: () => Promise.resolve({ events, block: BigInt(o.head) }),
    committed: (_block, tokenIds) => {
      const t = transcriptOf(
        events.map((e) =>
          "revoked" in e
            ? e
            : { tokenId: e.tokenId, voter: e.voter, nonce: BigInt(e.nonce), ballot: e.ballot }
        ),
      );
      return Promise.resolve({
        transcript: o.transcript ?? t.transcript,
        recordCount: BigInt(t.count),
        hashes: tokenIds.map((id) => t.lastHash.get(id.toString()) ?? zeroHash),
      });
    },
    rulesHistory: () => Promise.resolve({ addedAt: [], pool: [] }),
  };
  return { src, stateReads };
}

const memoryCache = (): StateCache => {
  const map = new Map<string, unknown>();
  return {
    get: (k) => Promise.resolve(map.get(k)),
    set: (k, v) => Promise.resolve(void map.set(k, structuredClone(v))),
  };
};

describe("replayRound", () => {
  it("replayRound gives the same result with and without a cache", async () => {
    const opts = { now: 1500 };
    const plain = await replayRound(manifest, fakeSource({ head: 1499 }).src, opts);
    const cache = memoryCache();
    const warm = fakeSource({ head: 1499 });
    const first = await replayRound(manifest, warm.src, { ...opts, cache });
    const readsCold = warm.stateReads.length;
    const second = await replayRound(manifest, warm.src, { ...opts, cache });
    // The second replay reads only the head again: everything older came from the cache.
    expect(warm.stateReads.length - readsCold).toBeLessThan(readsCold);
    expect(plain.tiers[0].status).toBe("settled");
    for (const x of [first, second]) {
      expect(roundJson(x, manifest.slugs)).toEqual(roundJson(plain, manifest.slugs));
      expect(x.transcript).toEqual(plain.transcript);
    }
    expect(plain.transcript).toMatchObject({ block: 1499n, records: 2, legacy: false });
    expect(plain.head).toEqual({ block: 1499, timestamp: 1499 });
  });

  it("replayRound throws on a transcript mismatch and returns nothing", async () => {
    const { src, stateReads } = fakeSource({ head: 1499, transcript: `0x${"ab".repeat(32)}` });
    await expect(replayRound(manifest, src, { now: 1500 })).rejects
      .toMatchObject({ code: "transcript_mismatch" });
    // Checked before anything else is read.
    expect(stateReads).toEqual([]);
  });

  it("the raw withdrawn flags are served for the rules; live.withdrawn leaves a settled one out", async () => {
    const { src } = fakeSource({ head: 1499 });
    const read = src.stateAt;
    // a was funded when S-Tier settled at 1100; its flag is set after.
    src.stateAt = async (b) => ({ ...await read(b), withdrawn: b > 1200 ? [true] : [] });
    const st = await replayRound(manifest, src, { now: 1500 });
    const json = roundJson(st, manifest.slugs);
    expect(json.tiers[0]).toMatchObject({ status: "settled", funded: ["a"] });
    expect(json.withdrawnFlags).toEqual(["a"]);
    expect(json.live.withdrawn).toEqual([]);
  });

  it("a read error rejects the replay", async () => {
    const { src } = fakeSource({ head: 1499 });
    src.stateAt = () => Promise.reject(new Error("missing trie node"));
    await expect(replayRound(manifest, src, { now: 1500 })).rejects
      .toThrow("missing trie node");
  });
});

it("goal and account corrections preserve settled awards in fresh, cached and snapshot replay", async () => {
  const { src } = fakeSource({ head: 2199 });
  // The old account/goal funded a in S-Tier. Both now show a different ask after a
  // correction between tiers; historical eth_call still returns the old values.
  src.stateAt = (b) =>
    Promise.resolve({
      timestamp: b,
      asks: b < 1500 ? [150n, 150n, 150n] : [1n, 40n, 150n],
      poolUsd: 200n,
      poolInitialized: true,
      withdrawn: [],
    });
  const opts = { now: 2200 };
  const plain = await replayRound(manifest, src, opts);
  const cache = memoryCache();
  const warm = await replayRound(manifest, src, { ...opts, cache });
  const again = await replayRound(manifest, src, {
    ...opts,
    cache,
    ...{ snapshots: warm.tiers.flatMap((t) => t.status === "settled" ? [t] : []) },
  });
  for (const st of [plain, warm, again]) {
    expect(st.tiers[0]).toMatchObject({
      status: "settled",
      funded: [0],
      awards: new Map([[0, 150n]]),
    });
    expect(st.asks).toEqual([1n, 40n, 150n]);
    expect(roundJson(st, manifest.slugs)).toEqual(roundJson(plain, manifest.slugs));
  }
});

it("a settlement is confirmed by the finalized chain prefix, never by wall-clock age", async () => {
  const { src } = fakeSource({ head: 1499 });
  src.finalized = () => Promise.resolve({ block: 1000, timestamp: 1000 });
  const provisional = roundJson(await replayRound(manifest, src, { now: 1500 }), manifest.slugs);
  expect(provisional.tiers[0]).toMatchObject({ status: "settled", confirmed: false });
  src.finalized = () => Promise.resolve({ block: 1100, timestamp: 1100 });
  const confirmed = roundJson(await replayRound(manifest, src, { now: 1500 }), manifest.slugs);
  expect(confirmed.tiers[0]).toMatchObject({ status: "settled", confirmed: true });
});

it("later asks are compared with fixed awards without repricing the settlement", async () => {
  const { src } = fakeSource({ head: 1499 });
  const read = src.stateAt;
  src.stateAt = async (block) => ({
    ...await read(block),
    asks: block > 1200 ? [10n, 150n, 150n] : [150n, 150n, 150n],
    valuation: {
      available: true,
      issues: block > 1200 ? [{ project: 0, currency: 1, flags: 3 }] : [],
    },
  });
  const json = roundJson(await replayRound(manifest, src, { now: 1500 }), manifest.slugs);
  expect(json.tiers[0]).toMatchObject({
    awards: { a: "150" },
    valuation: { available: true, issues: [] },
  });
  expect(json.valuation).toMatchObject({ issues: [{ project: 0, currency: 1, flags: 3 }] });
  expect(json.settlementCoverage.a).toEqual({
    awardUsd: "150",
    askUsd: "10",
    shortfallUsd: "0",
    excessAwardUsd: "140",
  });
});

describe("the badge contract's burns and mints", () => {
  const burn = (tokenId: string, block: number, logIndex = 0) => ({
    tokenId,
    from: VOTER,
    to: zeroAddress as Hex,
    block,
    logIndex,
    timestamp: block,
  });
  const mint = (tokenId: string, block: number, to: Hex = VOTER) => ({
    ...burn(tokenId, block),
    from: zeroAddress as Hex,
    to,
  });
  const OTHER: Hex = "0x00000000000000000000000000000000000000AA";
  /** fakeSource, with the badge contract's burns, and the badges that exist now. */
  function withMoves(badgeMoves: ReturnType<typeof burn>[], exists: Record<string, boolean>) {
    const f = fakeSource({ head: 1499 });
    const { ballots, committed } = f.src;
    f.src.ballots = async () => ({ ...await ballots(), badgeMoves });
    f.src.committed = async (b, ids) => ({
      ...await committed(b, ids),
      exists: ids.map((id) => exists[String(id)] ?? true),
    });
    return f;
  }

  it("discards a burned badge's ballot; the transcript still proves both", async () => {
    const { src } = withMoves([burn("2", 700)], { 2: false });
    const st = await replayRound(manifest, src, { now: 900 });
    expect([...st.accepted.keys()]).toEqual(["1"]);
    expect(st.share).toBe(200n);
    expect(st.transcript.records).toBe(2);
  });

  it("a burn before the badge's ballot leaves it: the badge was minted again", async () => {
    const { src } = withMoves([burn("2", 599), mint("2", 600)], {});
    expect((await replayRound(manifest, src, { now: 900 })).accepted.size).toBe(2);
  });

  it("a badge minted back to the wallet it was burned from: its ballot counts again", async () => {
    const { src } = withMoves([burn("2", 700), mint("2", 750, VOTER.toLowerCase() as Hex)], {});
    const st = await replayRound(manifest, src, { now: 900 });
    expect([...st.accepted.keys()].sort()).toEqual(["1", "2"]);
    expect(st.share).toBe(100n);
    expect((await replayRound(manifest, src, { now: 740 })).accepted.has("2")).toBe(false);
  });

  it("a badge minted to another wallet: the earlier ballot stays out, its way back too", async () => {
    const moves = [burn("2", 700), mint("2", 750, OTHER)];
    const gone = withMoves(moves, {});
    expect((await replayRound(manifest, gone.src, { now: 900 })).accepted.has("2")).toBe(false);
    const moved = { ...burn("2", 760), from: OTHER };
    const again = withMoves([...moves, moved, mint("2", 770)], {});
    expect((await replayRound(manifest, again.src, { now: 900 })).accepted.has("2")).toBe(false);
  });

  it("no result when a badge minted back is gone but its second burn was not read", async () => {
    const { src } = withMoves([burn("2", 700), mint("2", 750)], { 2: false });
    await expect(replayRound(manifest, src, { now: 900 })).rejects
      .toMatchObject({ code: "burns_mismatch" });
  });

  it("no result when a burned badge exists but its mint was not read", async () => {
    const { src } = withMoves([burn("2", 700)], {});
    await expect(replayRound(manifest, src, { now: 900 })).rejects
      .toMatchObject({ code: "burns_mismatch" });
  });

  it("orders a burn against a ballot in its block by log index", async () => {
    for (const [logIndex, kept] of [[4, 2], [6, 1]]) {
      const { src } = withMoves([burn("2", 600, logIndex)], { 2: logIndex < 5 });
      const { ballots } = src;
      src.ballots = async () => {
        const got = await ballots();
        return { ...got, events: got.events.map((e) => ({ ...e, logIndex: 5 })) };
      };
      expect((await replayRound(manifest, src, { now: 900 })).accepted.size).toBe(kept);
    }
  });

  it("reads the chain state of a burn's block, for voters' badges only", async () => {
    const { src } = withMoves([burn("2", 1050), burn("9", 1060)], { 2: false });
    let blocks: number[] = [];
    const states = (b: number[]) => {
      blocks = b;
      return Promise.resolve([0, 1499].map((n) => ({
        block: n,
        timestamp: n,
        asks: [150n, 150n, 150n],
        poolUsd: 200n,
        poolInitialized: true,
        withdrawn: [],
        event: false,
      })));
    };
    await replayRound(manifest, src, { now: 1500, states });
    expect(blocks).toEqual([500, 600, 1050]);
  });

  it("no result when a voter's badge is gone but its burn was not read", async () => {
    const { src } = withMoves([], { 2: false });
    await expect(replayRound(manifest, src, { now: 900 })).rejects
      .toMatchObject({ code: "burns_mismatch" });
  });

  it("no result when the badge was burned again after a burn that was read", async () => {
    const { src } = withMoves([burn("2", 599)], { 2: false });
    await expect(replayRound(manifest, src, { now: 900 })).rejects
      .toMatchObject({ code: "burns_mismatch" });
  });

  it("a badge minted back is named as the cause of the change it made", async () => {
    const { src } = withMoves([burn("2", 1020), mint("2", 1030)], {});
    const { ballots } = src;
    // Apart as below: alone badge 1 funds its 150, with badge 2 back it doesn't.
    src.ballots = async () => {
      const got = await ballots();
      return {
        ...got,
        events: got.events.map((e) => e.tokenId === "2" ? { ...e, ballot: "0xff01ff" as Hex } : e),
      };
    };
    const t = transcriptOf([
      { tokenId: "1", voter: VOTER, nonce: 1n, ballot: "0x01ffff" },
      { tokenId: "2", voter: VOTER, nonce: 1n, ballot: "0xff01ff" },
    ]);
    src.committed = (_b, ids) =>
      Promise.resolve({
        transcript: t.transcript,
        recordCount: 2n,
        hashes: ids.map((id) => t.lastHash.get(String(id))!),
        exists: ids.map(() => true),
      });
    const st = await replayRound(manifest, src, { now: 1090 });
    expect(st.lastChange?.causes).toEqual([{ kind: "back", tokenId: "2" }]);
  });

  it("a burn is named as the cause of the change it made", async () => {
    const { src } = withMoves([burn("2", 1020)], { 2: false });
    // In S-Tier's window. Two badges with 100 each, apart: neither reaches its 150. Alone,
    // badge 1 has the whole pool.
    const { ballots } = src;
    src.ballots = async () => {
      const got = await ballots();
      const events = got.events.map((e) =>
        e.tokenId === "2" ? { ...e, ballot: "0xff01ff" as Hex } : e
      );
      return { ...got, events };
    };
    const t = transcriptOf([
      { tokenId: "1", voter: VOTER, nonce: 1n, ballot: "0x01ffff" },
      { tokenId: "2", voter: VOTER, nonce: 1n, ballot: "0xff01ff" },
    ]);
    src.committed = (_b, ids) =>
      Promise.resolve({
        transcript: t.transcript,
        recordCount: 2n,
        hashes: ids.map((id) => t.lastHash.get(String(id))!),
        exists: ids.map((id) => id !== 2n),
      });
    const st = await replayRound(manifest, src, { now: 1090 });
    expect(st.lastChange?.causes).toEqual([{ kind: "revoked", tokenId: "2" }]);
  });
});
