// A pinned round (manifest `readAt` with a hash) replayed against a JSON-RPC node: the
// same result as the unpinned reads, in a handful of calls, and a head that is no longer
// canonical is refused.
import { assertEquals, assertRejects } from "@std/assert";
import {
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  type Hex,
  multicall3Abi,
  parseAbi,
  parseAbiItem,
  toFunctionSelector,
  toHex,
} from "viem";
import { SIGNED_BALLOTS_ABI } from "../../shared/vote/abi.ts";
import { chainStates } from "../../shared/vote/chain-states.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { ReplayError, replayRound, roundJson } from "../../shared/vote/replay-round.ts";
import { transcriptOf } from "../../shared/vote/transcript.ts";
import {
  createRoundSource,
  createStateSource,
  createVoteChain,
  kvStateCache,
  stateSourceMemo,
} from "../services/vote-chain.ts";
import {
  BADGE_TRANSFER,
  BALLOT_RECORDED,
  INITIATIVE_CONFIGURED,
  POOL_USD_SET,
} from "../services/vote-pinned.ts";

const CONTRACT: Hex = "0x1000000000000000000000000000000000000001";
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const BADGE: Hex = "0x2000000000000000000000000000000000000002";
const ZERO: Hex = "0x0000000000000000000000000000000000000000";
const VOTER: Hex = "0x5000000000000000000000000000000000000005";
/** Block n has timestamp 12·n and hash n; the chain starts at BASE (viem knows Multicall3
 * on Sepolia only from its deploy block on). */
const SECS = 12;
const BASE = 2_000_000;
const B = (k: number) => BASE + k;
const T = (k: number) => B(k) * SECS;
/** Block n's hash; `salt` gives each test's chain its own hashes (block times are
 * remembered per hash for the whole isolate). */
const hashOf = (n: number, salt = 0) => toHex(BigInt(n) + (BigInt(salt) << 128n), { size: 32 });
const numberOf = (hash: Hex) => Number(BigInt(hash) & ((1n << 128n) - 1n));
const GET_BLOCK_HASH = toFunctionSelector("getBlockHash(uint256)");

const manifest: VoteManifest = {
  kind: "test",
  chainId: 11155111,
  contract: CONTRACT,
  deployBlock: B(1),
  opensAt: 0,
  closesAt: 99_999,
  // S's first tally at block 500: ballots after it are stamped with their block's time.
  schedule: {
    opensAt: 0,
    firstTallyAt: [T(500), T(5_000), T(6_000)],
    initialWindow: 600,
    maxWindows: 2,
  },
  poolUsd: "300",
  slugs: ["a", "b", "c"],
  projects: ["a", "b", "c"].map(() => ({ goalUsd: "1", rfp: false, groups: [] })),
  groups: [],
  independentTiers: 1,
  ballotRules: true,
};

type Ballot = { tokenId: bigint; nonce: bigint; ballot: Hex; block: number };

function node(
  o: {
    head: number;
    finalized: number;
    ballots: Ballot[];
    stamped?: boolean;
    salt?: number;
    /** More logs, of the round's contract (default) or another address. */
    extra?: { block: number; topics: Hex[]; data: Hex; address?: Hex }[];
    chainId?: number;
    /** Transfers of the badge contract (BADGE): a burn is one to zero. */
    transfers?: { tokenId: bigint; from: Hex; to: Hex; block: number }[];
    /** Transfers the node knows of but leaves out of eth_getLogs. */
    hideTransfers?: boolean;
  },
) {
  const hash = (n: number) => hashOf(n, o.salt);
  const calls: { method: string; tag?: unknown; from?: number }[] = [];
  /** The log filters asked for: the event kinds (topic 0) and the first block. */
  const reads: { events: Hex[]; from: number }[] = [];
  const block = (n: number) => ({
    number: toHex(n),
    timestamp: toHex(n * SECS),
    hash: hash(n),
    parentHash: hash(Math.max(0, n - 1)),
    transactions: [],
  });
  const ballotsAt = (at: number) => o.ballots.filter((b) => b.block <= at);
  const logs = () =>
    [
      ...o.ballots.map((b) => ({
        address: CONTRACT,
        block: b.block,
        topics: encodeEventTopics({
          abi: [BALLOT_RECORDED],
          eventName: "BallotRecorded",
          args: { tokenId: b.tokenId, voter: VOTER },
        }),
        data: encodeAbiParameters([{ type: "uint64" }, { type: "bytes" }], [b.nonce, b.ballot]),
      })),
      ...(o.hideTransfers ? [] : o.transfers ?? []).map((t) => ({
        address: BADGE,
        block: t.block,
        topics: encodeEventTopics({
          abi: [BADGE_TRANSFER],
          eventName: "Transfer",
          args: { from: t.from, to: t.to, tokenId: t.tokenId },
        }),
        data: "0x" as Hex,
      })),
      {
        address: CONTRACT,
        block: B(50),
        topics: encodeEventTopics({ abi: [POOL_USD_SET], eventName: "PoolUsdSet" }),
        data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [0n, 300n]),
      },
      ...(o.extra ?? []) as { block: number; topics: Hex[]; data: Hex; address?: Hex }[],
    ].sort((a, b) => a.block - b.block);
  const result = (functionName: string, r: unknown, abi: unknown = SIGNED_BALLOTS_ABI) => ({
    success: true,
    returnData: encodeFunctionResult({ abi, functionName, result: r } as never) as Hex,
  });
  const transport = custom({
    request: ({ method, params }: { method: string; params: unknown[] }) => {
      if (method === "eth_chainId") return Promise.resolve(toHex(o.chainId ?? 11155111));
      if (method === "eth_blockNumber") return Promise.resolve(toHex(o.head));
      if (method === "eth_getBlockByNumber") {
        const tag = params[0] as string;
        calls.push({ method, tag });
        const n = tag === "latest" ? o.head : tag === "finalized" ? o.finalized : Number(tag);
        return Promise.resolve(block(n));
      }
      if (method === "eth_getLogs") {
        const f = params[0] as {
          address: Hex | Hex[];
          fromBlock: Hex;
          toBlock: Hex;
          topics: (Hex | Hex[] | null)[];
        };
        const [from, to] = [Number(f.fromBlock), Number(f.toBlock)];
        calls.push({ method, from });
        const want = [f.topics[0]].flat().map((t) => t?.toLowerCase());
        reads.push({ events: want as Hex[], from });
        const of = [f.address].flat().map((a) => a.toLowerCase());
        const emitter = (l: object) => ("address" in l && l.address as Hex) || CONTRACT;
        const party = (l: { topics: unknown[] }, i: number) =>
          f.topics[i] == null ||
          [f.topics[i]].flat().some((t) => t!.toLowerCase() === String(l.topics[i]).toLowerCase());
        return Promise.resolve(
          logs().map((l, i) => ({ ...l, logIndex: i })).filter((l) =>
            l.block >= from && l.block <= to && want.includes(l.topics[0]) &&
            of.includes(emitter(l).toLowerCase()) && party(l, 1) && party(l, 2)
          )
            .map((l) => ({
              address: emitter(l),
              topics: l.topics,
              data: l.data,
              blockNumber: toHex(l.block),
              blockHash: hash(l.block),
              ...(o.stamped ? { blockTimestamp: toHex(l.block * SECS) } : {}),
              logIndex: toHex(l.logIndex),
              transactionHash: hash(l.block),
              transactionIndex: "0x0",
              removed: false,
            })),
        );
      }
      if (method === "eth_call") {
        const tag = params[1] as string | { blockHash: Hex; requireCanonical: boolean };
        calls.push({ method, tag });
        let at: number;
        if (typeof tag === "object") {
          at = numberOf(tag.blockHash);
          // A hash this chain doesn't have (or not canonically): refused.
          if (!tag.requireCanonical || hash(at) !== tag.blockHash || at > o.head) {
            return Promise.reject(new Error("header for hash not found"));
          }
        } else at = tag === "latest" ? o.head : Number(tag);
        const { data } = params[0] as { data: Hex };
        const [subs] = decodeFunctionData({ abi: multicall3Abi, data }).args as unknown as [
          { target: Hex; callData: Hex }[],
        ];
        const proof = transcriptOf(
          ballotsAt(at).map((b) => ({
            tokenId: b.tokenId.toString(),
            voter: VOTER,
            nonce: b.nonce,
            ballot: b.ballot,
          })),
        );
        const results = subs.map((s) => {
          if (s.target.toLowerCase() === MULTICALL3) {
            if (s.callData === toFunctionSelector("getCurrentBlockTimestamp()")) {
              return result("getCurrentBlockTimestamp", BigInt(at * SECS), multicall3Abi);
            }
            if (!s.callData.startsWith(GET_BLOCK_HASH)) throw new Error("unexpected call");
            const n = Number(BigInt(`0x${s.callData.slice(10)}`));
            return result(
              "getBlockHash",
              n < at && at - n <= 256 ? hash(n) : `0x${"0".repeat(64)}`,
              parseAbi(["function getBlockHash(uint256) view returns (bytes32)"]),
            );
          }
          if (s.target.toLowerCase() === BADGE) {
            const id = BigInt(`0x${s.callData.slice(10)}`);
            const last = (o.transfers ?? []).filter((t) => t.tokenId === id && t.block <= at).at(
              -1,
            );
            return last?.to === ZERO
              ? { success: false, returnData: "0x" as Hex }
              : result("ownerOf", VOTER);
          }
          const { functionName, args } = decodeFunctionData({
            abi: SIGNED_BALLOTS_ABI,
            data: s.callData,
          });
          switch (functionName) {
            case "transcript":
              return result(functionName, proof.transcript);
            case "recordCount":
              return result(functionName, BigInt(proof.count));
            case "ballotHashOf":
              return result(functionName, proof.lastHash.get(String(args![0])));
            case "initiativeCount":
              return result(functionName, 3n);
            case "poolInitialized":
              return result(functionName, true);
            case "poolUsd":
              return result(functionName, 300n);
            case "withdrawnMask":
              return result(functionName, 0n);
            case "initiativeUsd":
              return result(functionName, [0n, 0n, 0n, 100n]);
            case "valuationDiagnostics":
              return result(functionName, 0n);
          }
          throw new Error("unexpected " + functionName);
        });
        return Promise.resolve(
          encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results }),
        );
      }
      return Promise.reject(new Error("unexpected " + method));
    },
  }, { retryCount: 0 });
  return { transport, calls, reads };
}

const BALLOTS: Ballot[] = [
  { tokenId: 1n, nonce: 1n, ballot: "0x01ffff", block: B(100) },
  { tokenId: 2n, nonce: 1n, ballot: "0xff01ff", block: B(200) },
  // After S's first tally (block 500), in its window: stamped with its block's own time.
  { tokenId: 3n, nonce: 1n, ballot: "0xffff01", block: B(520) },
  { tokenId: 1n, nonce: 2n, ballot: "0x01ff01", block: B(530) },
];
const pin = (head: number, salt = 0): VoteManifest => ({
  ...manifest,
  readAt: { block: head, timestamp: head * SECS, hash: hashOf(head, salt) },
});
const replay = (m: VoteManifest, transport: ReturnType<typeof node>["transport"], head: number) =>
  replayRound(m, createRoundSource(m, "http://unused", transport), { now: head * SECS + 5 });

const count = (calls: ReturnType<typeof node>["calls"], method: string, tag?: unknown) =>
  calls.filter((c) => c.method === method && (tag === undefined || c.tag === tag)).length;
const byHash = (calls: ReturnType<typeof node>["calls"]) =>
  calls.filter((c) => c.method === "eth_call" && typeof c.tag === "object").length;

Deno.test("pinned: the same round as the unpinned reads, in far fewer calls", async () => {
  const plain = node({ head: B(1000), finalized: B(930), ballots: BALLOTS, salt: 1 });
  const expected = roundJson(await replay(manifest, plain.transport, B(1000)), manifest.slugs);
  const chain = node({
    head: B(1001),
    finalized: B(930),
    ballots: BALLOTS,
    stamped: true,
    salt: 1,
  });
  const got = roundJson(await replay(pin(B(1000), 1), chain.transport, B(1000)), manifest.slugs);
  assertEquals(got, expected);
  assertEquals(Object.keys(got.accepted), ["1", "2", "3"]);
  const { calls } = chain;
  assertEquals(count(calls, "eth_getLogs"), 1, "one read for every event of the contract");
  assertEquals(count(calls, "eth_getBlockByNumber", "latest"), 0);
  assertEquals(count(calls, "eth_getBlockByNumber", "finalized"), 1);
  // The head's commitments and state, then one state per tally point and ballot block in
  // S's window: every one by its block's hash.
  assertEquals(count(calls, "eth_call"), byHash(calls));
  assertEquals(byHash(calls), 6);
  assertEquals(
    calls.length * 2 < plain.calls.length,
    true,
    `${calls.length} calls pinned, ${plain.calls.length} unpinned`,
  );
});

Deno.test("pinned: ballot times come with the logs; without them, each block is read once per isolate", async () => {
  const stamped = node({
    head: B(1001),
    finalized: B(930),
    ballots: BALLOTS,
    stamped: true,
    salt: 3,
  });
  await replay(pin(B(1000), 3), stamped.transport, B(1000));
  const plain = node({ head: B(1001), finalized: B(930), ballots: BALLOTS, salt: 4 });
  await replay(pin(B(1000), 4), plain.transport, B(1000));
  // B(520) and B(530): ballots in S's window. Each is read once as its state's block;
  // without the logs' times, every ballot block once more for its time.
  const reads = (calls: typeof plain.calls) =>
    [B(100), B(520), B(530)].map((n) => count(calls, "eth_getBlockByNumber", toHex(n)));
  assertEquals(reads(stamped.calls), [0, 1, 1]);
  // From S's first tally on every ballot's block is stamped, B(100)'s too.
  assertEquals(reads(plain.calls), [1, 2, 2]);
  // The next block's pin from a new source (nothing shared but the isolate): the block
  // times are remembered, only each state's own block is read.
  plain.calls.length = 0;
  await replay(pin(B(1001), 4), plain.transport, B(1001));
  assertEquals(reads(plain.calls), [0, 1, 1]);
});

Deno.test("pinned: a head that is no longer canonical is refused", async () => {
  const chain = node({ head: B(1000), finalized: B(930), ballots: BALLOTS, salt: 5 });
  // Block B(999) under a hash the chain doesn't have.
  await assertRejects(() => replay(pin(B(999), 6), chain.transport, B(999)), Error);
});

Deno.test("pinned: the next pin reads the logs after the finalized block, and searches nothing again", async () => {
  const { transport, calls } = node({
    head: B(1002),
    finalized: B(930),
    ballots: BALLOTS,
    salt: 7,
  });
  const memo = stateSourceMemo();
  const source = (m: VoteManifest) => {
    const chain = createVoteChain(m, "http://unused", null, transport, undefined, memo);
    return {
      ...createStateSource(m, "http://unused", transport, memo),
      ballots: () => chain.ballots(),
      committed: (b: bigint, t: bigint[]) => chain.committed(b, t),
      rulesHistory: () => chain.rulesHistory(),
    };
  };
  const m = pin(B(1000), 7);
  const first = await replayRound(m, source(m), { now: T(1000) + 5 });
  // The first pin learns which block is final; the logs up to it are kept from the
  // next read on (one started after it was final).
  const between = pin(B(1001), 7);
  await replayRound(between, source(between), { now: T(1001) + 5 });
  calls.length = 0;
  const next = pin(B(1002), 7);
  const second = await replayRound(next, source(next), { now: T(1002) + 5 });
  assertEquals(
    roundJson(second, manifest.slugs).accepted,
    roundJson(first, manifest.slugs).accepted,
  );
  assertEquals(calls.filter((c) => c.method === "eth_getLogs").map((c) => c.from), [B(931)]);
  // The finalized block, then the head read once more at the end: no search, and the
  // final blocks' reads are remembered.
  assertEquals(calls.filter((c) => c.method === "eth_getBlockByNumber").map((c) => c.tag), [
    "finalized",
    toHex(B(1002)),
  ]);
  // The head, and the five final states (no KV cache in this test).
  assertEquals(byHash(calls), 6);
});

const blocksOf = (events: { block?: number }[]) => events.map((e) => e.block);
const TRANSFER = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);
const TOKEN: Hex = "0x2000000000000000000000000000000000000002";
const SAFES: Hex[] = [3, 4, 5].map((n) => toHex(n, { size: 20 }));
const NEW_SAFE = toHex(6, { size: 20 });
const configured = (id: bigint, account: Hex, block: number) => ({
  block,
  topics: encodeEventTopics({
    abi: [INITIATIVE_CONFIGURED],
    args: { initiativeId: id, account },
  }) as Hex[],
  data: encodeAbiParameters(
    [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }],
    [100n, false, 0n],
  ),
});
const received = (to: Hex, block: number) => ({
  block,
  address: TOKEN,
  topics: encodeEventTopics({ abi: [TRANSFER], args: { from: VOTER, to } }) as Hex[],
  data: encodeAbiParameters([{ type: "uint256" }], [1n]),
});
const poolSet = (block: number, to: bigint) => ({
  block,
  topics: encodeEventTopics({ abi: [POOL_USD_SET] }) as Hex[],
  data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [300n, to]),
});

for (const pinned of [true, false]) {
  const kind = pinned ? "pinned" : "unpinned";
  const salt = pinned ? 10 : 11;
  const at = (head: number): VoteManifest =>
    pinned ? pin(head, salt) : { ...manifest, readAt: { block: head, timestamp: head * SECS } };

  Deno.test(`${kind}: ballots after a block ask getLogs from the next block and reach no earlier`, async () => {
    const o = { head: B(1000), finalized: B(930), ballots: BALLOTS, salt };
    const whole = await createRoundSource(at(B(1000)), "http://unused", node(o).transport)
      .ballots();
    for (const b of [B(99), B(100), B(150), B(520), B(529), B(530), B(1000)]) {
      const { transport, calls } = node(o);
      const got = await createRoundSource(at(B(1000)), "http://unused", transport).ballots(b);
      assertEquals(got.block, BigInt(B(1000)));
      assertEquals(got.events, whole.events.filter((e) => e.block! > b), `after ${b - BASE}`);
      const logs = calls.filter((c) => c.method === "eth_getLogs");
      assertEquals(logs.every((c) => c.from === b + 1), true);
      // After the head there is nothing to ask for.
      assertEquals(logs.length > 0, b < B(1000));
    }
  });

  Deno.test(`${kind}: the rules' history after a block holds only what came after`, async () => {
    const { transport, calls } = node({
      head: B(1000),
      finalized: B(930),
      ballots: [],
      salt,
      extra: [
        configured(0n, SAFES[0], B(2)),
        configured(1n, SAFES[1], B(2)),
        configured(2n, SAFES[2], B(400)),
        poolSet(B(300), 400n),
        poolSet(B(500), 500n),
      ],
    });
    const source = createRoundSource(at(B(1000)), "http://unused", transport);
    const tail = await source.rulesHistory(B(300));
    assertEquals(
      calls.filter((c) => c.method === "eth_getLogs").every((c) => c.from === B(301)),
      true,
    );
    // Project ids keep their places; the earlier ones are empty.
    assertEquals([tail.addedAt.length, 0 in tail.addedAt, 1 in tail.addedAt], [3, false, false]);
    assertEquals(tail.addedAt[2]?.block, B(400));
    assertEquals(tail.pool.map((x) => [x.block, x.poolUsd]), [[B(500), 500n]]);
    const whole = await source.rulesHistory();
    assertEquals(whole.addedAt.map((x) => x?.block), [B(2), B(2), B(400)]);
    assertEquals(whole.pool.map((x) => x.block), [B(50), B(300), B(500)]);
  });
}

for (const pinned of [true, false]) {
  const kind = pinned ? "pinned" : "unpinned";
  const salt = pinned ? 20 : 21;
  // Before S-Tier's first tally (block 500).
  const HEAD = B(400);
  const at = (salt: number): VoteManifest =>
    pinned ? pin(HEAD, salt) : { ...manifest, readAt: { block: HEAD, timestamp: HEAD * SECS } };
  const two: Ballot[] = [...BALLOTS.slice(0, 2), { ...BALLOTS[1], tokenId: 5n }];
  const read = async (
    salt: number,
    o: { stamped?: boolean; head?: number },
    ...args: [number?, number?]
  ) => {
    const { transport, calls } = node({
      head: B(1000),
      finalized: B(300),
      ballots: two,
      salt,
      ...o,
    });
    const { events } = await createRoundSource(at(salt), "http://unused", transport)
      .ballots(...args);
    const blocks = calls.filter((c) => c.method === "eth_getBlockByNumber").map((c) => c.tag);
    return {
      times: events.map((e) => e.timestamp),
      // The head's own block, and the finalized one a pin reads alongside, are no lookups.
      lookups: blocks.filter((t) => t !== "finalized" && t !== toHex(HEAD)),
    };
  };
  const exact = [T(100), T(200), T(200)];

  Deno.test(`${kind}: before S-Tier's first tally ballots have the head's time, and no block is read`, async () => {
    for (const [i, stamped] of [true, false].entries()) {
      const got = await read(salt + 10 * i, { stamped });
      assertEquals(got, { times: exact.map(() => HEAD * SECS), lookups: [] });
    }
  });

  Deno.test(`${kind}: asked for exact times, each ballot has its block's own`, async () => {
    // Sent with the logs: nothing to read.
    assertEquals(await read(salt + 20, { stamped: true }, undefined, 0), {
      times: exact,
      lookups: [],
    });
    assertEquals(await read(salt + 20, { stamped: true }, B(150), 0), {
      times: [T(200), T(200)],
      lookups: [],
    });
    // Not sent: one read a block, and none again in the isolate.
    assertEquals(await read(salt + 30, {}, undefined, 0), {
      times: exact,
      lookups: [toHex(B(100)), toHex(B(200))],
    });
    assertEquals(await read(salt + 30, {}, undefined, 0), { times: exact, lookups: [] });
    // From a head that isn't reached yet: the head's time.
    assertEquals(
      (await read(salt + 20, { stamped: true }, undefined, T(401))).times,
      exact.map(() => HEAD * SECS),
    );
  });

  Deno.test(`${kind}: from S-Tier's first tally on, the reads without exact times asked for`, async () => {
    const o = { head: B(1000), finalized: B(930), ballots: BALLOTS };
    for (const stamped of [true, false]) {
      const s = salt + (stamped ? 40 : 50);
      const m = pinned
        ? pin(B(1000), s)
        : { ...manifest, readAt: { block: B(1000), timestamp: T(1000) } };
      const { transport, calls } = node({ ...o, stamped, salt: s });
      const { events } = await createRoundSource(m, "http://unused", transport).ballots();
      assertEquals(events.map((e) => e.timestamp), BALLOTS.map((b) => b.block * SECS));
      const lookups = BALLOTS.map((b) => count(calls, "eth_getBlockByNumber", toHex(b.block)));
      assertEquals(lookups, BALLOTS.map(() => pinned && stamped ? 0 : 1));
    }
  });
}

Deno.test("pinned: one read of the tail serves ballots, history and events; a whole read stays whole", async () => {
  const { transport, calls } = node({
    head: B(1000),
    finalized: B(930),
    ballots: BALLOTS,
    salt: 12,
    extra: [poolSet(B(525), 400n)],
  });
  const source = createRoundSource(pin(B(1000), 12), "http://unused", transport);
  assertEquals(blocksOf((await source.ballots(B(521))).events), [B(530)]);
  assertEquals((await source.rulesHistory(B(521))).pool.length, 1);
  assertEquals(await source.accountingEventBlocks(B(522), B(1000)), [B(525)]);
  const froms = () => calls.filter((c) => c.method === "eth_getLogs").map((c) => c.from);
  assertEquals(froms(), [B(522)]);
  // From before the tail: the whole is read, never the tail's part of it.
  assertEquals(await source.accountingEventBlocks(B(10), B(1000)), [B(50), B(525)]);
  assertEquals(blocksOf((await source.ballots()).events), BALLOTS.map((b) => b.block));
  assertEquals(froms(), [B(522), B(1)]);
  // And a later tail of the same head comes from it.
  assertEquals(blocksOf((await source.ballots(B(150))).events), [B(200), B(520), B(530)]);
  assertEquals(froms(), [B(522), B(1)]);
});

Deno.test("pinned: a tail starts from the logs an earlier pin kept, when they reach its block", async () => {
  const { transport, calls } = node({
    head: B(1002),
    finalized: B(525),
    ballots: BALLOTS,
    salt: 17,
  });
  const memo = stateSourceMemo();
  const source = (head: number) =>
    createVoteChain(pin(head, 17), "http://unused", null, transport, undefined, memo);
  const froms = () => calls.filter((c) => c.method === "eth_getLogs").map((c) => c.from);
  // The first pin learns what is final, the second keeps the logs up to it.
  await source(B(999)).ballots();
  await source(B(1000)).ballots();
  calls.length = 0;
  assertEquals(blocksOf((await source(B(1001)).ballots(B(150))).events), [B(200), B(520), B(530)]);
  assertEquals(froms(), [B(526)]);
  // A block past them: nothing between is read.
  calls.length = 0;
  assertEquals(blocksOf((await source(B(1002)).ballots(B(528))).events), [B(530)]);
  assertEquals(froms(), [B(529)]);
});

Deno.test("pinned: a failed tail read is asked again, not remembered", async () => {
  const { transport } = node({ head: B(1000), finalized: B(930), ballots: BALLOTS, salt: 13 });
  let down = true;
  const flaky = ((x: Parameters<typeof transport>[0]) => {
    const t = transport(x);
    return {
      ...t,
      request: (r: { method: string }) =>
        down && r.method === "eth_getLogs"
          ? Promise.reject(new Error("logs down"))
          : t.request(r as never),
    };
  }) as typeof transport;
  const source = createRoundSource(pin(B(1000), 13), "http://unused", flaky);
  await assertRejects(() => source.ballots(B(521)), Error, "logs down");
  down = false;
  assertEquals(blocksOf((await source.ballots(B(521))).events), [B(530)]);
});

Deno.test("an account correction before the block is still known", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const extra = [
      ...SAFES.map((a, i) => configured(BigInt(i), a, B(2))),
      // Final, and before the block: project 0 moves to another Safe.
      configured(0n, NEW_SAFE, B(300)),
      received(NEW_SAFE, B(290)),
      received(SAFES[0], B(700)),
      received(NEW_SAFE, B(710)),
      // Not final at the first read, and after the block.
      configured(1n, SAFES[0], B(950)),
      received(SAFES[1], B(960)),
      received(SAFES[0], B(970)),
    ];
    const currencies = [toHex(0, { size: 20 }), TOKEN].map((asset) => ({
      symbol: "X",
      asset,
      usdFeed: asset,
    }));
    const correctable = (m: VoteManifest): VoteManifest => ({
      ...m,
      currencies,
      accounts: SAFES,
      configRevision: "4",
    });
    const after = { block: B(600), timestamp: T(600) };
    /** A cold isolate's tail replay at `head`: its balance events, and where it read
     * InitiativeConfigured alone from. */
    const tail = async (
      o: { head: number; finalized: number; salt?: number; extra?: typeof extra },
      withCache = true,
    ) => {
      const { transport, reads } = node({ ballots: BALLOTS, salt: 14, extra, ...o });
      const m = correctable(pin(o.head, o.salt ?? 14));
      const source = createRoundSource(m, "http://unused", transport);
      await source.ballots(after.block);
      const states = await chainStates(m, source, {
        now: o.head * SECS + 5,
        receiptBlocks: [],
        after,
        eventsFrom: T(1),
        ...(withCache ? { cache: kvStateCache(kv, m) } : {}),
      });
      const topic = encodeEventTopics({ abi: [INITIATIVE_CONFIGURED] })[0];
      return {
        events: states.filter((x) => x.event).map((x) => x.block - BASE),
        history: reads.filter((r) => r.events.join() === topic).map((r) => r.from - BASE),
      };
    };
    // Project 0's old Safe (700) counts no more until project 1 moves to it (950).
    const events = [710, 950, 970];
    const stored = () => kvStateCache(kv, manifest).get(`accounts:${CONTRACT}`);
    const first = await tail({ head: B(1000), finalized: B(930) });
    assertEquals(first, { events, history: [1] });
    // Only the final part is kept.
    const kept = await stored() as { to: number; hash: Hex; changes: { block: number }[] };
    assertEquals([kept.to, kept.hash], [B(930), hashOf(B(930), 14)]);
    assertEquals(kept.changes.map((c) => c.block - BASE), [2, 2, 2, 300]);
    // A new isolate reads the history from there, never from the deploy block again.
    assertEquals(await tail({ head: B(1001), finalized: B(930) }), { events, history: [] });
    assertEquals(await tail({ head: B(1002), finalized: B(960) }), { events, history: [931] });
    assertEquals((await stored() as typeof kept).changes.length, 5);
    // Without a cache the result is the same.
    assertEquals(await tail({ head: B(1000), finalized: B(930) }, false), {
      events,
      history: [1],
    });
    // Another chain's record, a malformed one, and one past this node's finalized block are
    // read again from the deploy block.
    const good = await stored();
    assertEquals(
      (await tail({ head: B(1000), finalized: B(970), salt: 15 })).history,
      [1],
    );
    const put = (x: unknown) => kvStateCache(kv, manifest).set(`accounts:${CONTRACT}`, x);
    for (
      const bad of [
        { ...good as object, changes: [{ block: B(2) }] },
        { ...good as object, changes: undefined },
        { ...good as object, from: B(3) },
        7,
      ]
    ) {
      await put(bad);
      assertEquals(await tail({ head: B(1002), finalized: B(960) }), { events, history: [1] });
    }
    await put(good);
    assertEquals(await tail({ head: B(1000), finalized: B(930) }), { events, history: [1] });
  } finally {
    kv.close();
  }
});

Deno.test("a replay of the whole keeps no account history in KV: its logs have it", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const { transport, reads } = node({
      head: B(1000),
      finalized: B(930),
      ballots: BALLOTS,
      salt: 16,
      extra: SAFES.map((a, i) => configured(BigInt(i), a, B(2))),
    });
    const m: VoteManifest = {
      ...pin(B(1000), 16),
      currencies: [toHex(0, { size: 20 }), TOKEN].map((asset) => ({
        symbol: "X",
        asset,
        usdFeed: asset,
      })),
      accounts: SAFES,
      configRevision: "4",
    };
    await replayRound(m, createRoundSource(m, "http://unused", transport), {
      now: T(1000) + 5,
      cache: kvStateCache(kv, m),
    });
    const topic = encodeEventTopics({ abi: [INITIATIVE_CONFIGURED] })[0];
    assertEquals(reads.filter((r) => r.events.join() === topic), []);
    assertEquals(await kvStateCache(kv, m).get(`accounts:${CONTRACT}`), undefined);
  } finally {
    kv.close();
  }
});

/** The real round's shape: the badges are another contract's. */
const real = (head: number, salt: number, pinned: boolean): VoteManifest => ({
  ...(pinned ? pin(head, salt) : manifest),
  kind: "real",
  badge: BADGE,
});
const transfer = (tokenId: bigint, block: number, from: Hex, to: Hex) => ({
  tokenId,
  block,
  from,
  to,
});

for (const pinned of [true, false]) {
  const name = pinned ? "pinned" : "unpinned";
  const salt = pinned ? 20 : 30;
  const chain = (o: Partial<Parameters<typeof node>[0]>, k: number) =>
    node({ head: B(1000), finalized: B(930), ballots: BALLOTS, salt: salt + k, ...o });

  Deno.test(`${name}: a ballot whose badge was burned on the badge contract is discarded`, async () => {
    const { transport, calls } = chain({
      transfers: [
        transfer(9n, B(90), ZERO, VOTER),
        transfer(2n, B(300), VOTER, ZERO),
        // A plain transfer is no burn, and this one never voted.
        transfer(1n, B(310), VOTER, BADGE),
        transfer(9n, B(320), VOTER, ZERO),
      ],
    }, 1);
    const st = await replay(real(B(1000), salt + 1, pinned), transport, B(1000));
    assertEquals([...st.accepted.keys()], ["1", "3"]);
    assertEquals(st.transcript.records, BALLOTS.length);
    if (pinned) assertEquals(count(calls, "eth_getLogs"), 1, "still one read of the logs");
  });

  Deno.test(`${name}: a badge burned, minted again and voting counts by its new ballot`, async () => {
    const { transport } = chain({
      transfers: [transfer(2n, B(150), VOTER, ZERO), transfer(2n, B(160), ZERO, VOTER)],
    }, 2);
    const st = await replay(real(B(1000), salt + 2, pinned), transport, B(1000));
    assertEquals([...st.accepted.keys()].sort(), ["1", "2", "3"]);
  });

  Deno.test(`${name}: a badge burned and minted back to its wallet keeps its ballot`, async () => {
    const at = async (k: number, to: Hex) => {
      const { transport } = chain({
        transfers: [transfer(2n, B(300), VOTER, ZERO), transfer(2n, B(310), ZERO, to)],
      }, k);
      const st = await replay(real(B(1000), salt + k, pinned), transport, B(1000));
      return [...st.accepted.keys()].sort();
    };
    assertEquals(await at(4, VOTER), ["1", "2", "3"]);
    assertEquals(await at(5, BADGE), ["1", "3"]);
  });

  Deno.test(`${name}: a burn the node leaves out of its logs is no result`, async () => {
    const { transport } = chain({
      transfers: [transfer(2n, B(300), VOTER, ZERO)],
      hideTransfers: true,
    }, 3);
    await assertRejects(
      () => replay(real(B(1000), salt + 3, pinned), transport, B(1000)),
      ReplayError,
      "burns_mismatch",
    );
  });
}

Deno.test("pinned: a later pin sees a burn after the finalized block", async () => {
  const { transport } = node({
    head: B(1002),
    finalized: B(930),
    ballots: BALLOTS,
    salt: 41,
    transfers: [transfer(1n, B(300), VOTER, ZERO), transfer(2n, B(1001), VOTER, ZERO)],
  });
  const memo = stateSourceMemo();
  const at = async (head: number) => {
    const m = real(head, 41, true);
    const chain = createVoteChain(m, "http://unused", null, transport, undefined, memo);
    return (await chain.ballots()).badgeMoves!.map((b) => [b.tokenId, b.block]);
  };
  assertEquals(await at(B(1000)), [["1", B(300)]]);
  assertEquals(await at(B(1002)), [["1", B(300)], ["2", B(1001)]]);
});

for (const pinned of [true, false]) {
  const kind = pinned ? "pinned" : "unpinned";
  const salt = pinned ? 60 : 61;
  const TRANSFERS = [
    transfer(9n, B(90), ZERO, VOTER),
    transfer(2n, B(300), VOTER, ZERO),
    transfer(1n, B(310), VOTER, BADGE),
    transfer(9n, B(525), VOTER, ZERO),
    transfer(3n, B(530), VOTER, ZERO),
  ];
  const burns = [["9", B(90)], ["2", B(300)], ["9", B(525)], ["3", B(530)]] as [
    string,
    number,
  ][];
  const at = (head: number, s: number): VoteManifest => ({
    ...real(head, s, pinned),
    readAt: { block: head, timestamp: head * SECS, ...(pinned ? { hash: hashOf(head, s) } : {}) },
  });

  Deno.test(`${kind}: burns after a block are those past it, and reach no earlier`, async () => {
    const o = { head: B(1000), finalized: B(930), ballots: BALLOTS, salt, transfers: TRANSFERS };
    const whole = await createRoundSource(at(B(1000), salt), "http://unused", node(o).transport)
      .ballots();
    assertEquals(whole.badgeMoves!.map((b) => [b.tokenId, b.block]), burns);
    for (const b of [B(299), B(300), B(310), B(524), B(525), B(529), B(530), B(1000)]) {
      const { transport, calls } = node(o);
      const got = await createRoundSource(at(B(1000), salt), "http://unused", transport).ballots(b);
      assertEquals(
        got.badgeMoves,
        whole.badgeMoves!.filter((x) => x.block > b),
        `after ${b - BASE}`,
      );
      assertEquals(got.events, whole.events.filter((x) => x.block! > b), `after ${b - BASE}`);
      const logs = calls.filter((c) => c.method === "eth_getLogs");
      assertEquals(logs.every((c) => c.from === b + 1), true);
      assertEquals(logs.length, b === B(1000) ? 0 : pinned ? 1 : 3);
    }
  });

  Deno.test(`${kind}: burns have the head's time or their blocks' own, as ballots do`, async () => {
    for (const stamped of [true, false]) {
      const s = salt + (stamped ? 2 : 4);
      const read = (head: number, after?: number, exactFrom?: number) =>
        createRoundSource(
          at(head, s),
          "http://unused",
          node({
            head,
            finalized: head - 70,
            ballots: BALLOTS,
            salt: s,
            stamped,
            transfers: TRANSFERS,
          }).transport,
        ).ballots(after, exactFrom);
      const times = async (p: ReturnType<typeof read>) =>
        (await p).badgeMoves!.map((b) => b.timestamp);
      // Before S-Tier's first tally (block 500).
      assertEquals(await times(read(B(400))), [T(400), T(400)]);
      assertEquals(await times(read(B(400), undefined, 0)), [T(90), T(300)]);
      assertEquals(await times(read(B(400), B(150), 0)), [T(300)]);
      // From it on.
      assertEquals(await times(read(B(1000))), [T(90), T(300), T(525), T(530)]);
      assertEquals(await times(read(B(1000), B(521))), [T(525), T(530)]);
    }
  });

  Deno.test(`${kind}: each contract speaks only for itself`, async () => {
    const topics = (tokenId: bigint) =>
      encodeEventTopics({
        abi: [BADGE_TRANSFER],
        eventName: "Transfer",
        args: { from: VOTER, to: ZERO, tokenId },
      }) as Hex[];
    const ballot = encodeEventTopics({
      abi: [BALLOT_RECORDED],
      eventName: "BallotRecorded",
      args: { tokenId: 1n, voter: VOTER },
    }) as Hex[];
    const { transport } = node({
      head: B(1000),
      finalized: B(930),
      ballots: BALLOTS,
      salt: salt + 6,
      transfers: TRANSFERS,
      extra: [
        // A Transfer to zero on the round's contract, and a ballot on the badge contract.
        { block: B(600), topics: topics(3n), data: "0x" },
        {
          block: B(610),
          address: BADGE,
          topics: ballot,
          data: encodeAbiParameters([{ type: "uint64" }, { type: "bytes" }], [9n, "0x01ffff"]),
        },
      ],
    });
    const source = createRoundSource(at(B(1000), salt + 6), "http://unused", transport);
    for (const after of [undefined, B(521)]) {
      const got = await source.ballots(after);
      assertEquals(got.events.some((e) => e.block === B(610)), false);
      assertEquals(
        got.badgeMoves!.map((b) => [b.tokenId, b.block]),
        burns.filter(([, b]) => b > (after ?? 0)),
      );
    }
  });
}

for (const pinned of [true, false]) {
  const kind = pinned ? "pinned" : "unpinned";
  const salt = pinned ? 70 : 71;
  // A mint and a burn in one block, a mint to another wallet, and plain transfers.
  const TRANSFERS = [
    transfer(2n, B(300), VOTER, ZERO),
    transfer(1n, B(305), VOTER, BADGE),
    transfer(2n, B(310), ZERO, VOTER),
    transfer(3n, B(525), VOTER, ZERO),
    transfer(3n, B(525), ZERO, VOTER),
    transfer(1n, B(530), BADGE, VOTER),
    transfer(2n, B(540), VOTER, ZERO),
    transfer(2n, B(545), ZERO, BADGE),
  ];
  const moves = TRANSFERS.filter((t) => t.from === ZERO || t.to === ZERO)
    .map((t) => [String(t.tokenId), t.from, t.to, t.block]);
  const at = (head: number, s: number): VoteManifest => ({
    ...real(head, s, pinned),
    readAt: { block: head, timestamp: head * SECS, ...(pinned ? { hash: hashOf(head, s) } : {}) },
  });

  Deno.test(`${kind}: burns and mints after a block are those past it, in chain order`, async () => {
    const o = { head: B(1000), finalized: B(930), ballots: BALLOTS, salt, transfers: TRANSFERS };
    const read = (after?: number) => {
      const { transport, calls } = node(o);
      return createRoundSource(at(B(1000), salt), "http://unused", transport).ballots(after)
        .then((got) => ({ got, calls }));
    };
    const { got: whole } = await read();
    assertEquals(whole.badgeMoves!.map((x) => [x.tokenId, x.from, x.to, x.block]), moves);
    const places = whole.badgeMoves!.map((x) => [x.block, x.logIndex]);
    assertEquals(places, places.toSorted(([a, i], [b, j]) => a - b || i - j));
    for (const b of [299, 300, 309, 310, 524, 525, 526, 544, 545, 1000].map(B)) {
      const { got, calls } = await read(b);
      assertEquals(
        got.badgeMoves,
        whole.badgeMoves!.filter((x) => x.block > b),
        `after ${b - BASE}`,
      );
      const logs = calls.filter((c) => c.method === "eth_getLogs");
      assertEquals(logs.every((c) => c.from === b + 1), true);
    }
  });

  Deno.test(`${kind}: mints have the head's time or their blocks' own, as burns do`, async () => {
    for (const stamped of [true, false]) {
      const s = salt + (stamped ? 2 : 4);
      const times = async (head: number, after?: number, exactFrom?: number) => {
        const { transport } = node({
          head,
          finalized: head - 70,
          ballots: BALLOTS,
          salt: s,
          stamped,
          transfers: TRANSFERS,
        });
        const got = await createRoundSource(at(head, s), "http://unused", transport)
          .ballots(after, exactFrom);
        return got.badgeMoves!.map((x) => x.timestamp);
      };
      // Before S-Tier's first tally (block 500).
      assertEquals(await times(B(400)), [T(400), T(400)]);
      assertEquals(await times(B(400), undefined, 0), [T(300), T(310)]);
      assertEquals(await times(B(400), B(300), 0), [T(310)]);
      // From it on.
      const after500 = [T(525), T(525), T(540), T(545)];
      assertEquals(await times(B(1000)), [T(300), T(310), ...after500]);
      assertEquals(await times(B(1000), B(521)), after500);
    }
  });

  Deno.test(`${kind}: a mint of the round's contract is no move`, async () => {
    const topics = encodeEventTopics({
      abi: [BADGE_TRANSFER],
      eventName: "Transfer",
      args: { from: ZERO, to: VOTER, tokenId: 3n },
    }) as Hex[];
    const { transport } = node({
      head: B(1000),
      finalized: B(930),
      ballots: BALLOTS,
      salt: salt + 6,
      transfers: TRANSFERS,
      extra: [{ block: B(600), topics, data: "0x" }],
    });
    const source = createRoundSource(at(B(1000), salt + 6), "http://unused", transport);
    for (const after of [undefined, B(521)]) {
      const got = await source.ballots(after);
      assertEquals(
        got.badgeMoves!.map((x) => [x.tokenId, x.from, x.to, x.block]),
        moves.filter(([, , , b]) => Number(b) > (after ?? 0)),
      );
    }
  });
}
