import { assertEquals, assertRejects } from "@std/assert";
import {
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  type Hex,
  multicall3Abi,
  parseAbiItem,
  toEventSelector,
  toHex,
} from "viem";
import { SIGNED_BALLOTS_ABI } from "../../shared/vote/abi.ts";
import { chainStates } from "../../shared/vote/chain-states.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { createStateSource, kvStateCache } from "../services/vote-chain.ts";

const CONTRACT = "0x1000000000000000000000000000000000000001";
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const ZERO: Hex = "0x0000000000000000000000000000000000000000";
const TOKEN: Hex = "0x2000000000000000000000000000000000000002";
const ACCOUNTS: Hex[] = [
  "0x3000000000000000000000000000000000000003",
  "0x4000000000000000000000000000000000000004",
];
/** Block n has timestamp 12·n. */
const SECS = 12;

const manifest = (currencies: { asset: Hex }[] = []): VoteManifest => ({
  kind: "test",
  chainId: 1,
  contract: CONTRACT,
  deployBlock: 1,
  opensAt: 0,
  closesAt: 99_999,
  schedule: { opensAt: 0, firstTallyAt: [1200, 5000, 6000], initialWindow: 600, maxWindows: 2 },
  poolUsd: "1",
  slugs: ["a", "b"],
  projects: [0, 1].map(() => ({ goalUsd: "1", rfp: false, groups: [] })),
  groups: [],
  independentTiers: 1,
  ...(currencies.length
    ? {
      currencies: [{ asset: ZERO }, ...currencies].map((c) => ({
        symbol: "X",
        asset: c.asset,
        usdFeed: ZERO,
      })),
      accounts: ACCOUNTS,
    }
    : {}),
});

type Log = { address: Hex; topics: Hex[]; data: Hex; block: number };
/** A JSON-RPC node over blocks 0..head. `pruned`: no state before head − 10. */
function node(o: {
  head: number;
  finalized?: number;
  diagnostics?: bigint;
  noDiagnostics?: boolean;
  pruned?: boolean;
  count?: number;
  mask?: bigint;
  noMask?: boolean;
  initialized?: boolean;
  ethOf?: (block: number, account: Hex) => bigint;
  logs?: Log[];
  logsDown?: (address: Hex[]) => boolean;
}) {
  const calls: { method: string; block?: string }[] = [];
  const filters: { address: Hex[]; topics?: (Hex | Hex[] | null)[] }[] = [];
  const block = (n: number) => ({
    number: toHex(n),
    timestamp: toHex(n * SECS),
    hash: toHex(n, { size: 32 }),
    parentHash: toHex(Math.max(0, n - 1), { size: 32 }),
    transactions: [],
  });
  const ok = (abi: typeof SIGNED_BALLOTS_ABI, functionName: string, result: unknown) => ({
    success: true,
    returnData: encodeFunctionResult({ abi, functionName, result } as never) as Hex,
  });
  const transport = custom({
    request: ({ method, params }: { method: string; params: unknown[] }) => {
      if (method === "eth_chainId") return Promise.resolve("0x1");
      if (method === "eth_blockNumber") return Promise.resolve(toHex(o.head));
      if (method === "eth_getBlockByNumber") {
        const tag = params[0] as string;
        return Promise.resolve(
          block(
            tag === "latest"
              ? o.head
              : tag === "finalized"
              ? o.finalized ?? o.head - 12
              : Number(tag),
          ),
        );
      }
      if (method === "eth_call") {
        // A block number or tag, or (EIP-1898) a block hash: hash n names block n.
        const param = params[1] as string | { blockHash: Hex };
        const tag = typeof param === "object" ? toHex(Number(param.blockHash)) : param;
        calls.push({ method, block: tag });
        const at = tag === "latest" ? o.head : Number(tag);
        if (at > o.head) return Promise.reject(new Error("header for hash not found"));
        if (o.pruned && at < o.head - 10) {
          return Promise.reject(new Error("missing trie node (state is not available)"));
        }
        const { to, data } = params[0] as { to: string; data: Hex };
        if (to.toLowerCase() !== MULTICALL3) throw new Error("not a multicall");
        const [subs] = decodeFunctionData({ abi: multicall3Abi, data }).args as unknown as [
          { target: Hex; callData: Hex }[],
        ];
        const results = subs.map((s): { success: boolean; returnData: Hex } => {
          if (s.target.toLowerCase() === MULTICALL3) {
            const { functionName, args } = decodeFunctionData({
              abi: multicall3Abi,
              data: s.callData,
            });
            if (functionName === "getCurrentBlockTimestamp") {
              return {
                success: true,
                returnData: encodeFunctionResult({
                  abi: multicall3Abi,
                  functionName,
                  result: BigInt(at * SECS),
                }),
              };
            }
            return {
              success: true,
              returnData: encodeFunctionResult({
                abi: multicall3Abi,
                functionName: "getEthBalance",
                result: o.ethOf!(at, args![0] as Hex),
              }),
            };
          }
          const { functionName, args } = decodeFunctionData({
            abi: SIGNED_BALLOTS_ABI,
            data: s.callData,
          });
          const count = o.count ?? 2;
          if (functionName === "valuationDiagnostics") {
            if (o.noDiagnostics) return { success: false, returnData: "0x" as Hex };
            return ok(SIGNED_BALLOTS_ABI, functionName, o.diagnostics ?? 0n);
          }
          if (functionName === "initiativeCount") {
            return ok(SIGNED_BALLOTS_ABI, functionName, BigInt(count));
          }
          if (functionName === "withdrawnMask") {
            if (o.noMask) return { success: false, returnData: "0x" as Hex };
            return ok(SIGNED_BALLOTS_ABI, functionName, o.mask ?? 0n);
          }
          if (functionName === "poolInitialized") {
            return ok(SIGNED_BALLOTS_ABI, functionName, o.initialized ?? true);
          }
          if (functionName === "poolUsd") return ok(SIGNED_BALLOTS_ABI, functionName, 500n);
          if (functionName === "initiativeUsd") {
            const i = Number(args![0]);
            if (i >= count) return { success: false, returnData: "0x" as Hex };
            return ok(SIGNED_BALLOTS_ABI, functionName, [0n, 0n, 0n, BigInt(100 * (i + 1) + at)]);
          }
          throw new Error("unexpected " + functionName);
        });
        return Promise.resolve(
          encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results }),
        );
      }
      if (method === "eth_getLogs") {
        calls.push({ method });
        const f = params[0] as {
          address: Hex | Hex[];
          topics: (Hex | Hex[] | null)[];
          fromBlock: Hex;
          toBlock: Hex;
        };
        if (o.logsDown?.([f.address].flat())) return Promise.reject(new Error("logs unavailable"));
        const addrs = [f.address].flat().map((a) => a.toLowerCase());
        filters.push({ address: [f.address].flat(), topics: f.topics });
        if (addrs.length > 10) return Promise.reject(new Error("too many addresses"));
        const match = (want: Hex | Hex[] | null | undefined, got: Hex | undefined) =>
          want == null || [want].flat().map((x) => x.toLowerCase()).includes(got!.toLowerCase());
        const out = (o.logs ?? []).filter((l) =>
          addrs.includes(l.address.toLowerCase()) &&
          l.block >= Number(f.fromBlock) && l.block <= Number(f.toBlock) &&
          (f.topics ?? []).every((t, i) => match(t, l.topics[i]))
        );
        return Promise.resolve(out.map((l, i) => ({
          address: l.address,
          topics: l.topics,
          data: l.data,
          blockNumber: toHex(l.block),
          blockHash: toHex(l.block, { size: 32 }),
          logIndex: toHex(i),
          transactionHash: toHex(l.block, { size: 32 }),
          transactionIndex: "0x0",
          removed: false,
        })));
      }
      return Promise.reject(new Error("unexpected " + method));
    },
  }, { retryCount: 0 });
  return { transport, calls, filters };
}

Deno.test("a pruned RPC error on a past block propagates", async () => {
  const { transport } = node({ head: 1000, pruned: true });
  const src = createStateSource(manifest(), "http://unused", transport);
  // The head's state is there; a past block's is not, and nothing stands in for it.
  assertEquals((await src.stateAt(1000)).asks.length, 2);
  await assertRejects(() => src.stateAt(100), Error, "missing trie node");
  await assertRejects(
    () => chainStates(manifest(), src, { now: 1000 * SECS, receiptBlocks: [] }),
    Error,
    "missing trie node",
  );
});

Deno.test("stateAt: one multicall at that block; asks only for projects the contract has", async () => {
  const { transport, calls } = node({ head: 1000, count: 1 });
  const src = createStateSource(manifest(), "http://unused", transport);
  const s = await src.stateAt(400);
  assertEquals(s, {
    timestamp: 400 * SECS,
    asks: [500n],
    poolUsd: 500n,
    poolInitialized: true,
    withdrawn: [false],
    valuation: { available: true, issues: [] },
  });
  assertEquals(calls, [{ method: "eth_call", block: toHex(400) }]);
});

Deno.test("stateAt: withdrawnMask bits become one flag per project", async () => {
  const { transport } = node({ head: 1000, count: 3, mask: 0b101n });
  const src = createStateSource(
    { ...manifest(), slugs: ["a", "b", "c"] },
    "http://unused",
    transport,
  );
  assertEquals((await src.stateAt(400)).withdrawn, [true, false, true]);
});

Deno.test("stateAt: a contract without withdrawnMask reads as nothing withdrawn", async () => {
  const { transport } = node({ head: 1000, count: 2, noMask: true });
  const src = createStateSource(manifest(), "http://unused", transport);
  assertEquals((await src.stateAt(400)).withdrawn, [false, false]);
});

Deno.test("stateAt: a contract with more projects than the manifest is an error", async () => {
  const { transport } = node({ head: 1000, count: 3 });
  const src = createStateSource(manifest(), "http://unused", transport);
  await assertRejects(() => src.stateAt(400), Error, "the contract has 3 projects");
});

Deno.test("blockBefore: the last block strictly before a time", async () => {
  const { transport } = node({ head: 1000 });
  const src = createStateSource(manifest(), "http://unused", transport);
  assertEquals(await src.blockBefore(1200), {
    block: 99,
    timestamp: 1188,
    hash: toHex(99, { size: 32 }),
  });
  assertEquals(await src.blockBefore(1201), {
    block: 100,
    timestamp: 1200,
    hash: toHex(100, { size: 32 }),
  });
  assertEquals(await src.blockBefore(1), { block: 0, timestamp: 0, hash: toHex(0, { size: 32 }) });
  // Past the head: the head.
  assertEquals(await src.blockBefore(99_999), {
    block: 1000,
    timestamp: 12_000,
    hash: toHex(1000, { size: 32 }),
  });
  await assertRejects(() => src.blockBefore(0), Error, "no block before");
});

Deno.test("replay refuses a pinned head replaced by a reorganization", async () => {
  const { transport } = node({ head: 1000 });
  const src = createStateSource(
    {
      ...manifest(),
      readAt: { block: 999, timestamp: 999 * SECS, hash: toHex(2000, { size: 32 }) },
    },
    "http://unused",
    transport,
  );
  await assertRejects(() => src.head(), Error, "vote head changed during replay");
});

/** A log a Safe emits: ETH in (SafeReceived), or a transaction or a module's. */
const safeLog = (
  event: "SafeReceived" | "ExecutionSuccess" | "ExecutionFromModuleSuccess",
  account: Hex,
  block: number,
): Log => ({
  address: account,
  block,
  topics: [toEventSelector(
    {
      SafeReceived: "SafeReceived(address,uint256)",
      ExecutionSuccess: "ExecutionSuccess(bytes32,uint256)",
      ExecutionFromModuleSuccess: "ExecutionFromModuleSuccess(address)",
    }[event],
  )],
  data: "0x",
});
const ethScan = (o: Parameters<typeof node>[0], m = manifest([{ asset: ZERO }])) => {
  const { transport, calls } = node(o);
  return {
    src: createStateSource(m, "http://unused", transport),
    reads: () => calls.filter((c) => c.method === "eth_call").length,
  };
};

Deno.test("native balances: the Safes' logs say where to look, not every block", async () => {
  const { src, reads } = ethScan({
    head: 5000,
    logs: [
      safeLog("SafeReceived", ACCOUNTS[1], 105),
      safeLog("ExecutionSuccess", ACCOUNTS[0], 2108),
      safeLog("ExecutionFromModuleSuccess", ACCOUNTS[0], 2500),
    ],
    ethOf: (b, a) =>
      a === ACCOUNTS[1] ? (b >= 105 ? 2n : 1n) : 9n - (b >= 2108 ? 5n : 0n) - (b >= 2500 ? 1n : 0n),
  });
  assertEquals(await src.balanceChangeBlocks(100, 4000), [105, 2108, 2500]);
  // 99 and 4000, and each logged block with the one before it.
  assertEquals(reads(), 8);
});

Deno.test("native balances: a log in a block that changed no balance is no event", async () => {
  const { src } = ethScan({
    head: 1000,
    logs: [
      safeLog("ExecutionSuccess", ACCOUNTS[0], 103),
      safeLog("SafeReceived", ACCOUNTS[0], 105),
    ],
    ethOf: (b) => (b >= 105 ? 2n : 1n),
  });
  assertEquals(await src.balanceChangeBlocks(100, 110), [105]);
});

Deno.test("native balances: ETH that arrives without a log is still found", async () => {
  // 1200 and 1201 leave no log (a validator withdrawal, a selfdestruct).
  const { src } = ethScan({
    head: 5000,
    logs: [safeLog("SafeReceived", ACCOUNTS[0], 900)],
    ethOf: (b, a) =>
      a === ACCOUNTS[0]
        ? (b >= 900 ? 3n : 1n) + (b >= 1201 ? 1n : 0n)
        : (b >= 1200 ? 7n : 0n) + (b >= 3000 ? 1n : 0n),
  });
  assertEquals(await src.balanceChangeBlocks(100, 4000), [900, 1200, 1201, 3000]);
});

Deno.test("native balances: an unlogged arrival spent later in full is found at both blocks", async () => {
  const { src } = ethScan({
    head: 1000,
    logs: [safeLog("ExecutionSuccess", ACCOUNTS[0], 180)],
    ethOf: (b, a) => (a === ACCOUNTS[0] && b >= 150 && b < 180 ? 6n : 1n),
  });
  assertEquals(await src.balanceChangeBlocks(100, 200), [150, 180]);
});

Deno.test("native balances: a later scan follows a reorganization", async () => {
  const at = { head: 1000, block: 995 };
  const { src } = ethScan({
    get head() {
      return at.head;
    },
    get logs() {
      return [safeLog("SafeReceived", ACCOUNTS[0], at.block)];
    },
    ethOf: (b, a) => (a === ACCOUNTS[0] && b >= at.block ? 5n : 1n),
  });
  assertEquals(await src.balanceChangeBlocks(900, 1000), [995]);
  Object.assign(at, { head: 1005, block: 996 });
  assertEquals(await src.balanceChangeBlocks(900, 1005), [996]);
});

Deno.test("native balances: the same blocks as reading every block, over random histories", async () => {
  let seed = 7;
  const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 40; round++) {
    const logs: Log[] = [];
    const balances = new Map(ACCOUNTS.map((a) => [a, [0n]]));
    for (let b = 1; b <= 300; b++) {
      for (const a of ACCOUNTS) {
        const own = balances.get(a)!;
        let x = own[b - 1];
        if (rand(40) === 0) {
          x += BigInt(1 + rand(3));
          if (rand(2)) logs.push(safeLog("SafeReceived", a, b));
        }
        if (x > 0n && rand(40) === 0) {
          x -= BigInt(1 + rand(Number(x)));
          logs.push(safeLog("ExecutionSuccess", a, b));
        }
        if (rand(60) === 0) logs.push(safeLog("ExecutionSuccess", a, b));
        own.push(x);
      }
    }
    const ethOf = (b: number, a: Hex) =>
      balances.get(ACCOUNTS.find((x) => x === a.toLowerCase())!)![Math.min(b, 300)];
    const every = Array.from({ length: 281 }, (_, i) => i + 10).filter((b) =>
      ACCOUNTS.some((a) => ethOf(b, a) !== ethOf(b - 1, a))
    );
    const { src } = ethScan({ head: 320, logs, ethOf });
    assertEquals(await src.balanceChangeBlocks(10, 290), every);
  }
});

Deno.test("native balances: the logs of many accounts are read ten at a time", async () => {
  const many = Array.from({ length: 150 }, (_, i) => toHex(0xa000 + i, { size: 20 }));
  const { src, reads } = ethScan({
    head: 1000,
    logs: [safeLog("SafeReceived", many[140], 105)],
    ethOf: (b, a) => (a.toLowerCase() === many[140] && b >= 105 ? 2n : 1n),
  }, {
    ...manifest([{ asset: ZERO }]),
    slugs: many.map((_, i) => `s${i}`),
    accounts: many,
  });
  assertEquals(await src.balanceChangeBlocks(100, 900), [105]);
  assertEquals(reads(), 4);
});

Deno.test("a Safe that wraps its ETH and sells it in a TWAP: the wrap and each part are events", async () => {
  // The round counts ETH and DAI (TOKEN), not WETH. Wrapping is one Safe transaction (its
  // WETH deposit is no Transfer); CoW settles each part with no Safe transaction at all.
  const WETH: Hex = "0x6000000000000000000000000000000000000006";
  const SETTLEMENT: Hex = "0x7000000000000000000000000000000000000007";
  const transfer = parseAbiItem(
    "event Transfer(address indexed from, address indexed to, uint256 value)",
  );
  const sent = (address: Hex, from: Hex, to: Hex, block: number): Log => ({
    address,
    block,
    topics: encodeEventTopics({ abi: [transfer], args: { from, to } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [1n]),
  });
  const [safe] = ACCOUNTS;
  const { src, reads } = ethScan({
    head: 1000,
    logs: [
      safeLog("ExecutionSuccess", safe, 110),
      sent(WETH, safe, SETTLEMENT, 115),
      sent(TOKEN, SETTLEMENT, safe, 115),
      sent(WETH, safe, SETTLEMENT, 415),
      sent(TOKEN, SETTLEMENT, safe, 415),
    ],
    ethOf: (b, a) => (a === safe && b < 110 ? 8n : 0n),
  }, manifest([{ asset: ZERO }, { asset: TOKEN }]));
  assertEquals(await src.balanceChangeBlocks(100, 500), [110, 115, 415]);
  assertEquals(reads(), 4);
});

Deno.test("ERC-20 balances: a Transfer to or from an account; others are not seen", async () => {
  const transfer = parseAbiItem(
    "event Transfer(address indexed from, address indexed to, uint256 value)",
  );
  const log = (from: Hex, to: Hex, block: number, address: Hex = TOKEN): Log => ({
    address,
    topics: encodeEventTopics({ abi: [transfer], args: { from, to } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [1n]),
    block,
  });
  const other = "0x5000000000000000000000000000000000000005";
  const { transport, calls } = node({
    head: 1000,
    logs: [
      log(other, ACCOUNTS[0], 103),
      log(ACCOUNTS[1], other, 107),
      log(other, other, 104),
      log(other, ACCOUNTS[0], 105, "0x6000000000000000000000000000000000000006"),
      log(other, ACCOUNTS[0], 200),
    ],
  });
  const src = createStateSource(manifest([{ asset: TOKEN }]), "http://unused", transport);
  assertEquals(await src.balanceChangeBlocks(100, 110), [103, 107]);
  // No native currency: no balances read block by block.
  assertEquals(calls.filter((c) => c.method === "eth_call").length, 0);
});

Deno.test("accountingEventBlocks: blocks with a PledgeSet or PoolUsdSet from the round's contract", async () => {
  const pool = parseAbiItem("event PoolUsdSet(uint256 previousAmountUsd, uint256 amountUsd)");
  const pledge = parseAbiItem(
    "event PledgeSet(bytes32 indexed pledgeId, uint256 indexed initiativeId, uint256 indexed currencyId, uint256 amount)",
  );
  const poolLog = (block: number, address: Hex = CONTRACT): Log => ({
    address,
    topics: encodeEventTopics({ abi: [pool] }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1n, 2n]),
    block,
  });
  const pledgeLog = (block: number): Log => ({
    address: CONTRACT,
    topics: encodeEventTopics({
      abi: [pledge],
      args: { pledgeId: toHex(1, { size: 32 }), initiativeId: 0n, currencyId: 1n },
    }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [9n]),
    block,
  });
  const withdrawn = parseAbiItem(
    "event InitiativeWithdrawn(uint256 indexed initiativeId, bool withdrawn)",
  );
  const withdrawnLog = (block: number): Log => ({
    address: CONTRACT,
    topics: encodeEventTopics({ abi: [withdrawn], args: { initiativeId: 1n } }) as Hex[],
    data: encodeAbiParameters([{ type: "bool" }], [true]),
    block,
  });
  const { transport } = node({
    head: 1000,
    logs: [
      poolLog(102),
      pledgeLog(106),
      pledgeLog(106),
      withdrawnLog(108),
      poolLog(104, TOKEN),
      poolLog(300),
    ],
  });
  const src = createStateSource(manifest(), "http://unused", transport);
  assertEquals(await src.accountingEventBlocks(100, 110), [102, 106, 108]);
});

Deno.test("the KV cache isolates the same round address on different chains", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const cache = kvStateCache(kv, manifest());
    assertEquals(await cache.get("state:1"), undefined);
    await cache.set("state:1", { timestamp: 12, asks: ["5"], poolUsd: "7" });
    assertEquals(await cache.get("state:1"), { timestamp: 12, asks: ["5"], poolUsd: "7" });
    const keys = [];
    for await (
      const e of kv.list({ prefix: ["vote", "test", 1, CONTRACT.toLowerCase(), "chain"] })
    ) {
      keys.push(e.key);
    }
    assertEquals(keys, [["vote", "test", 1, CONTRACT.toLowerCase(), "chain", "state:1"]]);
    const other = kvStateCache(kv, { ...manifest(), chainId: 11155111 });
    assertEquals(await other.get("state:1"), undefined);
  } finally {
    kv.close();
  }
});

Deno.test("corrections: balance scans follow active account periods, including native balances", async () => {
  const configured = parseAbiItem(
    "event InitiativeConfigured(uint256 indexed initiativeId, address indexed account, uint256 goalUsd, bool rfp, uint256 groups)",
  );
  const transfer = parseAbiItem(
    "event Transfer(address indexed from, address indexed to, uint256 value)",
  );
  const NEW: Hex = "0x5000000000000000000000000000000000000005";
  const config = (account: Hex, block: number): Log => ({
    address: CONTRACT,
    block,
    topics: encodeEventTopics({ abi: [configured], args: { initiativeId: 0n, account } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }], [
      100n,
      false,
      0n,
    ]),
  });
  const sent = (to: Hex, block: number): Log => ({
    address: TOKEN,
    block,
    topics: encodeEventTopics({ abi: [transfer], args: { from: ZERO, to } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [1n]),
  });
  const { transport } = node({
    head: 200,
    logs: [
      config(ACCOUNTS[0], 1),
      config(NEW, 105),
      sent(ACCOUNTS[0], 102),
      sent(NEW, 103),
      sent(ACCOUNTS[0], 107),
      sent(NEW, 108),
    ],
    ethOf: (b, a) =>
      a.toLowerCase() === ACCOUNTS[0]
        ? (b >= 104 ? 1n : 0n) + (b >= 109 ? 1n : 0n)
        : (b >= 101 ? 1n : 0n) + (b >= 106 ? 1n : 0n),
  });
  const m = { ...manifest([{ asset: ZERO }, { asset: TOKEN }]), configRevision: "3" };
  const source = createStateSource(m, "http://unused", transport);
  assertEquals(await source.balanceChangeBlocks(100, 110), [102, 104, 106, 108]);
  assertEquals(await source.accountingEventBlocks(100, 110), [105]);
  // Repeating the scan, and replaying from a new source, recover the same events.
  assertEquals(await source.balanceChangeBlocks(100, 110), [102, 104, 106, 108]);
  assertEquals(
    await createStateSource(m, "http://unused", transport).balanceChangeBlocks(100, 110),
    [102, 104, 106, 108],
  );
});

Deno.test("valuation evidence distinguishes failed balance reads, fallbacks and retained precision", async () => {
  const { transport } = node({ head: 1000, count: 1, diagnostics: 7n << 4n });
  const result = await createStateSource(manifest(), "http://unused", transport).stateAt(400);
  assertEquals(result.valuation, {
    available: true,
    issues: [{ project: 0, currency: 1, flags: 7 }],
  });
});

Deno.test("older contracts keep their asks and explicitly lack valuation diagnostics", async () => {
  const { transport } = node({ head: 1000, count: 1, noDiagnostics: true });
  const state = await createStateSource(manifest(), "http://unused", transport).stateAt(400);
  assertEquals(state.asks, [500n]);
  assertEquals(state.valuation, { available: false, issues: [] });
});

Deno.test("stateAt and stateAtHash preserve an uninitialized pool", async () => {
  const { transport } = node({ head: 1000, initialized: false });
  const src = createStateSource(manifest(), "http://unused", transport);
  assertEquals((await src.stateAt(400)).poolInitialized, false);
  assertEquals((await src.stateAtHash!(400, toHex(400, { size: 32 }))).poolInitialized, false);
});

const ERC20 = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);
const OTHER: Hex = "0x5000000000000000000000000000000000000005";
const sentBy = (from: Hex, to: Hex, block: number, address: Hex = TOKEN): Log => ({
  address,
  block,
  topics: encodeEventTopics({ abi: [ERC20], args: { from, to } }) as Hex[],
  data: encodeAbiParameters([{ type: "uint256" }], [1n]),
});
const anyLog = (address: Hex, block: number): Log => ({
  address,
  block,
  topics: [toEventSelector("SomethingElse()")],
  data: "0x",
});
const accountSet = (id: bigint, account: Hex, block: number): Log => ({
  address: CONTRACT,
  block,
  topics: encodeEventTopics({
    abi: [parseAbiItem(
      "event InitiativeConfigured(uint256 indexed initiativeId, address indexed account, uint256 goalUsd, bool rfp, uint256 groups)",
    )],
    args: { initiativeId: id, account },
  }) as Hex[],
  data: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }], [
    100n,
    false,
    0n,
  ]),
});
const activityOf = (logs: Log[], m = manifest([{ asset: ZERO }, { asset: TOKEN }])) =>
  createStateSource(m, "http://unused", node({ head: 1000, logs }).transport).activity!(100, 200);

Deno.test("activity: true for each kind of log", async () => {
  const kinds: Record<string, Log> = {
    "any log of the round's contract": anyLog(CONTRACT, 150),
    "a currency sent to an account": sentBy(OTHER, ACCOUNTS[1], 150),
    "a currency sent by an account": sentBy(ACCOUNTS[0], OTHER, 150),
    "ETH received by an account": safeLog("SafeReceived", ACCOUNTS[1], 150),
    "an account's transaction": safeLog("ExecutionSuccess", ACCOUNTS[0], 150),
  };
  for (const [kind, log] of Object.entries(kinds)) {
    assertEquals(await activityOf([log]), true, kind);
    // Both ends of the range count, the blocks around it don't.
    assertEquals(await activityOf([{ ...log, block: 100 }]), true, kind);
    assertEquals(await activityOf([{ ...log, block: 200 }]), true, kind);
    assertEquals(await activityOf([{ ...log, block: 99 }, { ...log, block: 201 }]), false, kind);
  }
});

Deno.test("activity: false for an unrelated token, other people's transfers and a disabled currency", async () => {
  const quiet = [
    sentBy(OTHER, ACCOUNTS[0], 150, "0x6000000000000000000000000000000000000006"),
    sentBy(OTHER, OTHER, 150),
    anyLog(TOKEN, 150),
    anyLog(OTHER, 150),
  ];
  assertEquals(await activityOf(quiet), false);
  const m = manifest([{ asset: ZERO }, { asset: TOKEN }]);
  const disabled = {
    ...m,
    currencies: m.currencies!.map((c) => c.asset === TOKEN ? { ...c, disabled: true } : c),
  };
  assertEquals(await activityOf([sentBy(OTHER, ACCOUNTS[0], 150)], disabled), false);
  // A range with no block in it holds nothing.
  const { transport } = node({ head: 1000, logs: [anyLog(CONTRACT, 150)] });
  assertEquals(await createStateSource(m, "http://unused", transport).activity!(151, 150), false);
});

Deno.test("activity: the accounts in force over the range, corrections included", async () => {
  const m = { ...manifest([{ asset: ZERO }, { asset: TOKEN }]), configRevision: "3" };
  const setUp = [
    accountSet(0n, ACCOUNTS[0], 1),
    accountSet(1n, ACCOUNTS[1], 1),
    accountSet(0n, OTHER, 50),
  ];
  assertEquals(await activityOf(setUp, m), false);
  assertEquals(await activityOf([...setUp, sentBy(CONTRACT, OTHER, 150)], m), true);
  assertEquals(await activityOf([...setUp, safeLog("SafeReceived", OTHER, 150)], m), true);
  // The account it replaced is nobody's any more.
  assertEquals(await activityOf([...setUp, safeLog("SafeReceived", ACCOUNTS[0], 150)], m), false);
});

Deno.test("activity: a failed read rejects, whichever it is", async () => {
  const m = manifest([{ asset: ZERO }, { asset: TOKEN }]);
  for (const down of [CONTRACT, TOKEN, ACCOUNTS[1]]) {
    const { transport } = node({
      head: 1000,
      logsDown: (address) => address.some((a) => a.toLowerCase() === down.toLowerCase()),
    });
    await assertRejects(
      () => createStateSource(m, "http://unused", transport).activity!(100, 200),
      Error,
      "logs unavailable",
    );
  }
});

Deno.test("ten addresses a filter", async () => {
  const many = Array.from({ length: 35 }, (_, i) => toHex(0xa000 + i, { size: 20 }));
  const tokens = Array.from({ length: 12 }, (_, i) => toHex(0xb000 + i, { size: 20 }));
  const m = {
    ...manifest(tokens.map((asset) => ({ asset }))),
    slugs: many.map((_, i) => `s${i}`),
    accounts: many,
  };
  const read = async (logs: Log[]) => {
    const { transport, filters } = node({ head: 1000, logs });
    const got = await createStateSource(m, "http://unused", transport).activity!(100, 200);
    return { got, filters };
  };
  const { got, filters } = await read([]);
  assertEquals(got, false);
  assertEquals(filters.every((f) => f.address.length <= 10), true);
  // Topic lists hold every account, as the balance scan's.
  assertEquals(
    filters.flatMap((f) => (f.topics ?? []).slice(1)).filter(Array.isArray).every((t) =>
      t!.length === many.length
    ),
    true,
  );
  for (
    const last of [
      anyLog(CONTRACT, 150),
      safeLog("SafeReceived", many[34], 150),
      sentBy(OTHER, many[34], 150, tokens[11]),
      sentBy(many[34], OTHER, 150, tokens[11]),
    ]
  ) assertEquals((await read([last])).got, true);
});

Deno.test("ethBalances: the accounts' balances at the block, in project order, as one string", async () => {
  const ethOf = (b: number, a: Hex) =>
    a.toLowerCase() === ACCOUNTS[0] ? 5n : a === ACCOUNTS[1] ? (b >= 150 ? 2n : 1n) : 9n;
  const { transport, calls } = node({ head: 1000, ethOf });
  const src = createStateSource(manifest([{ asset: ZERO }]), "http://unused", transport);
  assertEquals([await src.ethBalances!(149), await src.ethBalances!(150)], ["5,1", "5,2"]);
  assertEquals(calls, [{ method: "eth_call", block: toHex(149) }, {
    method: "eth_call",
    block: toHex(150),
  }]);
  // Corrections: the accounts in force at that block.
  const m = { ...manifest([{ asset: ZERO }]), configRevision: "3" };
  const logs = [
    accountSet(1n, ACCOUNTS[1], 1),
    accountSet(0n, ACCOUNTS[0], 2),
    accountSet(0n, OTHER, 150),
  ];
  const fixed = createStateSource(m, "http://unused", node({ head: 1000, logs, ethOf }).transport);
  assertEquals([await fixed.ethBalances!(149), await fixed.ethBalances!(150)], ["5,1", "9,2"]);
  // A block the node can't serve is a failed read.
  const pruned = node({ head: 1000, pruned: true, ethOf });
  await assertRejects(
    () =>
      createStateSource(manifest([{ asset: ZERO }]), "http://unused", pruned.transport)
        .ethBalances!(150),
  );
});

const BADGES: Hex = "0x7000000000000000000000000000000000000007";
const badgeLog = (from: Hex, to: Hex, block: number, address: Hex = BADGES): Log => ({
  address,
  block,
  topics: encodeEventTopics({
    abi: [parseAbiItem(
      "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
    )],
    args: { from, to, tokenId: 5n },
  }) as Hex[],
  data: "0x",
});
/** The real round's shape: the badges are another contract's. */
const realRound = () => ({
  ...manifest([{ asset: ZERO }, { asset: TOKEN }]),
  kind: "real" as const,
  badge: BADGES,
});

Deno.test("activity: a burn on the badge contract, at both ends of the range", async () => {
  for (const block of [100, 150, 200]) {
    assertEquals(await activityOf([badgeLog(OTHER, ZERO, block)], realRound()), true, `${block}`);
  }
  const around = [badgeLog(OTHER, ZERO, 99), badgeLog(OTHER, ZERO, 201)];
  assertEquals(await activityOf(around, realRound()), false);
});

Deno.test("activity: no other badge transfer, nor a burn the round doesn't hear of", async () => {
  const quiet = [
    badgeLog(OTHER, ACCOUNTS[0], 150),
    anyLog(BADGES, 150),
    badgeLog(OTHER, ZERO, 150, OTHER),
  ];
  assertEquals(await activityOf(quiet, realRound()), false);
  // The test round's badges are its own: nothing else is read.
  assertEquals(await activityOf([badgeLog(OTHER, ZERO, 150)]), false);
});

Deno.test("activity: a failed read of the burns rejects; its filter names the badge contract alone", async () => {
  const down = node({ head: 1000, logsDown: (a) => a.some((x) => x.toLowerCase() === BADGES) });
  await assertRejects(
    () => createStateSource(realRound(), "http://unused", down.transport).activity!(100, 200),
    Error,
    "logs unavailable",
  );
  const read = async (m: ReturnType<typeof manifest>) => {
    const { transport, filters } = node({ head: 1000 });
    await createStateSource(m, "http://unused", transport).activity!(100, 200);
    return filters;
  };
  const filters = await read(realRound());
  assertEquals(
    filters.filter((f) => f.address.some((a) => a.toLowerCase() === BADGES)).map((f) => f.address),
    [[BADGES]],
  );
  assertEquals(
    filters.length,
    (await read(manifest([{ asset: ZERO }, { asset: TOKEN }]))).length + 1,
  );
});

Deno.test("activity: a mint on the badge contract, at both ends of the range", async () => {
  for (const block of [100, 150, 200]) {
    for (const to of [OTHER, ACCOUNTS[0]]) {
      assertEquals(await activityOf([badgeLog(ZERO, to, block)], realRound()), true, `${block}`);
    }
  }
  const quiet = [
    badgeLog(ZERO, OTHER, 99),
    badgeLog(ZERO, OTHER, 201),
    // A plain transfer, and a mint of another contract's.
    badgeLog(OTHER, ACCOUNTS[0], 150),
    badgeLog(ZERO, OTHER, 150, OTHER),
  ];
  assertEquals(await activityOf(quiet, realRound()), false);
  // The test round's badges are its own.
  assertEquals(await activityOf([badgeLog(ZERO, OTHER, 150)]), false);
});
