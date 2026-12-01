// What caused a change: an `ask` cause told apart by the logs of the block it landed in.
import { assertEquals, assertRejects } from "@std/assert";
import {
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  getAddress,
  type Hex,
  multicall3Abi,
  pad,
  parseAbi,
  parseAbiItem,
  toHex,
} from "viem";
import { SIGNED_BALLOTS_ABI } from "../../shared/vote/abi.ts";
import type { Change } from "../../shared/vote/changes.ts";
import type { ChangeCause } from "../../shared/vote/last-change.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { eventTopic } from "../chain/keccak.ts";
import type { Rpc } from "../chain/rpc.ts";
import { COW_SETTLEMENT, TOKENS } from "../config.ts";
import {
  type BlockSource,
  createBlockSource,
  type PledgeRecord,
  type ProjectConfig,
  type Transfer,
} from "../services/vote-block-source.ts";
import { resolveCauses } from "../services/vote-changes.ts";
import { INITIATIVE_CONFIGURED, PLEDGE_SET, type RoundLog } from "../services/vote-pinned.ts";

const addr = (n: number): Hex => `0x${n.toString(16).padStart(40, "0")}`;
const tx = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const ZERO = addr(0);
const FOO = addr(0xf00);
const BAR = addr(0xba2);
const DONOR = addr(0xd0);
const ROUTER = addr(0x77);
const DAI = TOKENS.DAI[0] as Hex;
const USDC = TOKENS.USDC[0] as Hex;
const WETH = TOKENS.WETH[0] as Hex;
const E18 = 10n ** 18n;
const usd = (n: number) => BigInt(n) * 1_000_000n;
const HASH = tx(0xb10c);
const PLEDGE = tx(0xacc);

const currency = (symbol: string, asset: Hex) => ({ symbol, asset, usdFeed: ZERO });
const M: VoteManifest = {
  kind: "real",
  chainId: 1,
  badge: addr(0xbad6e),
  contract: addr(0xc0),
  deployBlock: 1,
  opensAt: 0,
  closesAt: 9,
  schedule: { opensAt: 0, firstTallyAt: [1, 2, 3], initialWindow: 1, maxWindows: 1 },
  poolUsd: "0",
  slugs: ["foo", "bar", "baz"],
  projects: ["foo", "bar", "baz"].map(() => ({ goalUsd: "1", rfp: false, groups: [] })),
  groups: [],
  independentTiers: 1,
  // 0 the virtual USD, 1 ETH, 2 DAI, 3 USDC. WETH is not one.
  currencies: [
    currency("USD", ZERO),
    currency("ETH", ZERO),
    currency("DAI", DAI),
    currency("USDC", USDC),
  ],
  accounts: [FOO, BAR, addr(0xba3)],
};

const log = (eventName: string, logIndex: number, args: unknown): RoundLog => ({
  eventName,
  args,
  block: 7,
  blockHash: HASH,
  logIndex,
});
const pledgeSet = (
  i: number,
  project: number,
  amount: bigint,
  o: { id?: Hex; cur?: bigint } = {},
) =>
  log("PledgeSet", i, {
    pledgeId: o.id ?? PLEDGE,
    initiativeId: BigInt(project),
    currencyId: o.cur ?? 0n,
    amount,
  });
const configured = (i: number, project: number, account: Hex, goalUsd: bigint) =>
  log("InitiativeConfigured", i, {
    initiativeId: BigInt(project),
    account,
    goalUsd,
    rfp: false,
    groups: 0n,
  });

let nextLog = 100;
const moved = (o: Partial<Transfer>): Transfer => ({
  kind: "token",
  asset: DAI,
  from: DONOR,
  to: FOO,
  value: 5_000n * E18,
  tx: tx(1),
  logIndex: nextLog++,
  ...o,
});

type World = {
  logs?: RoundLog[];
  transfers?: Transfer[];
  before?: Config[];
  after?: Config[];
  pledges?: Record<Hex, PledgeRecord>;
  swaps?: Hex[];
  /** A project's goal less its support at the parent and at the block, in dollars (below
   * zero: past its goal), where an ask cause (the default) says otherwise. */
  asks?: Record<number, [number, number]>;
};
type Config = Omit<ProjectConfig, "totalUsd">;
const CONFIG: Config[] = [FOO, BAR, addr(0xba3)].map((account) => ({
  account,
  goalUsd: usd(80_000),
}));
/** ETH at $3,000, every other currency at $1. */
const quote = (currency: number, amount: bigint) =>
  currency === 0
    ? amount
    : currency === 1
    ? amount * 3_000n / 10n ** 12n
    : currency === 2
    ? amount / 10n ** 12n
    : amount;
function source(w: World, causes: ChangeCause[] = []): BlockSource & { reads: string[] } {
  const reads: string[] = [];
  const read = <T>(name: string, hash: Hex, v: T) => {
    reads.push(name);
    if (hash !== HASH) throw new Error("another block");
    return Promise.resolve(v);
  };
  const configs = (side: 0 | 1, xs: Config[]): ProjectConfig[] =>
    xs.map((x, i) => {
      const cause = causes.find((c) => c.kind === "ask" && c.project === i);
      const asks = cause?.kind === "ask" ? [cause.from, cause.to] : [0n, 0n];
      const need = w.asks?.[i] ? usd(w.asks[i][side]) : asks[side];
      return { ...x, totalUsd: x.goalUsd - need };
    });
  return {
    reads,
    roundLogs: (h) => read("roundLogs", h, w.logs ?? []),
    transfers: (h) => read("transfers", h, w.transfers ?? []),
    configs: (h) =>
      read("configs", h, {
        before: configs(0, w.before ?? CONFIG),
        after: configs(1, w.after ?? w.before ?? CONFIG),
      }),
    pledgesBefore: (h, ids) => read("pledges", h, ids.map((id) => w.pledges?.[id] ?? null)),
    quoteUsd: (h, c, a) => read("quote", h, quote(c, a)),
    isSwap: (h, t) => {
      if (h !== HASH) throw new Error("another block");
      reads.push("isSwap");
      return Promise.resolve((w.swaps ?? []).includes(t));
    },
  };
}
const change = (causes: ChangeCause[]): Change => ({
  moment: 85,
  at: 84,
  block: 7,
  causes,
  moved: [],
  amounts: [],
  picture: new Map(),
});
const ask = (project: number, from: number, to: number): ChangeCause => ({
  kind: "ask",
  project,
  from: usd(from),
  to: usd(to),
});
const resolve = (causes: ChangeCause[], w: World = {}, m = M) =>
  resolveCauses(change(causes), {
    source: source(w, causes),
    m,
    pledges: (id) => id === PLEDGE ? "Acme" : null,
    block: { block: 7, hash: HASH },
  });

Deno.test("a block with no ask cause reads no chain", async () => {
  const causes: ChangeCause[] = [
    { kind: "settled", tier: "S" },
    { kind: "withdrawn", project: 1, withdrawn: true },
    { kind: "pool", from: 1n, to: 2n },
    { kind: "revoked", tokenId: "3" },
    { kind: "ballot", tokenId: "2", first: false },
    { kind: "ballot", tokenId: "1", first: true },
  ];
  const s = source({});
  const d = { source: s, m: M, pledges: () => null, block: { block: 7, hash: HASH } };
  // The spec's table order: new voter, changed ballot, taken back, pool, withdrawn, settled.
  assertEquals(await resolveCauses(change(causes), d), causes.toReversed());
  assertEquals(await resolveCauses(change([]), d), []);
  assertEquals(s.reads, []);
});

Deno.test("a ballot back comes right after the ballots taken back", async () => {
  const causes: ChangeCause[] = [
    { kind: "pool", from: 1n, to: 2n },
    { kind: "back", tokenId: "4" },
    { kind: "revoked", tokenId: "3" },
    ask(0, 20_000, 15_000),
    { kind: "back", tokenId: "2" },
    { kind: "ballot", tokenId: "2", first: false },
  ];
  assertEquals(await resolve(causes, { transfers: [moved({})] }), [
    { kind: "ballot", tokenId: "2", first: false },
    { kind: "revoked", tokenId: "3" },
    { kind: "back", tokenId: "4" },
    { kind: "back", tokenId: "2" },
    { kind: "donation", project: 0, usd: usd(5_000), donor: DONOR, tx: tx(1) },
    { kind: "pool", from: 1n, to: 2n },
  ]);
});

Deno.test("a donation names its sender and transaction", async () => {
  assertEquals(await resolve([ask(0, 20_000, 15_000)], { transfers: [moved({})] }), [
    { kind: "donation", project: 0, usd: usd(5_000), donor: DONOR, tx: tx(1) },
  ]);
});

Deno.test("ETH sent to the account is a donation", async () => {
  const got = await resolve([ask(0, 20_000, 17_000)], {
    transfers: [moved({ kind: "eth", asset: ZERO, value: E18 })],
  });
  assertEquals(got, [
    { kind: "donation", project: 0, usd: usd(3_000), donor: DONOR, tx: tx(1) },
  ]);
});

Deno.test("a donation's amount is the ask's drop, not the transfer", async () => {
  // The goal was covered: the round counted only what was still missing.
  const got = await resolve([ask(0, 1_200, 0)], { transfers: [moved({})] });
  assertEquals(got, [
    { kind: "donation", project: 0, usd: usd(1_200), donor: DONOR, tx: tx(1) },
  ]);
});

Deno.test("donations from two senders: no donor, summed", async () => {
  const got = await resolve([ask(0, 20_000, 12_000)], {
    transfers: [moved({}), moved({ from: addr(0xd1), value: 3_000n * E18, tx: tx(2) })],
  });
  assertEquals(got, [
    { kind: "donation", project: 0, usd: usd(8_000), donor: null, tx: null },
  ]);
});

Deno.test("two donations by one sender: the donor, no single transaction", async () => {
  const got = await resolve([ask(0, 20_000, 10_000)], {
    transfers: [moved({}), moved({ from: getAddress(DONOR), tx: tx(2) })],
  });
  assertEquals(got, [
    { kind: "donation", project: 0, usd: usd(10_000), donor: DONOR, tx: null },
  ]);
});

Deno.test("a donation is only what the round counts, and only for its initiative", async () => {
  for (
    const t of [
      moved({ asset: WETH }), // The round doesn't count WETH.
      moved({ value: 0n }), // Anyone can log a transfer of nothing.
      moved({ from: FOO, tx: tx(3) }), // The account paying itself.
      moved({ to: BAR }),
      moved({ kind: "run", asset: ZERO }),
    ]
  ) {
    assertEquals(await resolve([ask(0, 20_000, 15_000)], { transfers: [t] }), [
      ask(0, 20_000, 15_000),
    ]);
  }
  const disabled = {
    ...M,
    currencies: M.currencies!.map((c) => c.asset === DAI ? { ...c, disabled: true } : c),
  };
  assertEquals(
    await resolve([ask(0, 20_000, 15_000)], { transfers: [moved({})] }, disabled),
    [ask(0, 20_000, 15_000)],
  );
});

Deno.test("a donor's own CoW order is a donation, and the settlement contract never a donor", async () => {
  const got = await resolve([ask(0, 20_000, 15_000)], {
    transfers: [moved({ from: COW_SETTLEMENT as Hex })],
  });
  assertEquals(got, [
    { kind: "donation", project: 0, usd: usd(5_000), donor: null, tx: tx(1) },
  ]);
});

Deno.test("a donation is never more than its transfers are worth", async () => {
  // A price feed that updated in the block itself moved the ask too.
  const got = await resolve([ask(0, 20_000, 10_000)], {
    transfers: [moved({ value: 10n * E18 })],
  });
  assertEquals(got, [{ kind: "donation", project: 0, usd: usd(10), donor: DONOR, tx: tx(1) }]);
});

Deno.test("dust names no donor and hides none", async () => {
  const other = addr(0xd1);
  for (
    const dust of [
      { value: E18 - 1n },
      { asset: USDC, value: 999_999n },
      { kind: "eth" as const, asset: ZERO, value: 5n * 10n ** 14n - 1n },
    ]
  ) {
    const t = moved({ from: other, tx: tx(2), ...dust });
    assertEquals(await resolve([ask(0, 20_000, 15_000)], { transfers: [t, moved({})] }), [
      { kind: "donation", project: 0, usd: usd(5_000), donor: DONOR, tx: tx(1) },
    ]);
    // Alone it is no donation.
    assertEquals(await resolve([ask(0, 20_000, 19_999)], { transfers: [t] }), [
      ask(0, 20_000, 19_999),
    ]);
  }
  // At the minimum it counts: the transfer itself, or a sender's parts in one transaction.
  for (
    const given of [
      [moved({ value: E18 })],
      [moved({ value: E18 / 2n }), moved({ value: E18 / 2n })],
    ]
  ) {
    assertEquals(await resolve([ask(0, 20_000, 19_999)], { transfers: given }), [
      { kind: "donation", project: 0, usd: usd(1), donor: DONOR, tx: tx(1) },
    ]);
  }
  const ether = moved({ kind: "eth", asset: ZERO, value: 5n * 10n ** 14n });
  assertEquals(
    (await resolve([ask(0, 20_000, 19_000)], { transfers: [ether] })).map((x) => x.kind),
    ["donation"],
  );
  // Two senders' dust in one transaction doesn't add up to a donor.
  const two = [moved({ value: E18 / 2n }), moved({ from: other, value: E18 / 2n })];
  assertEquals(await resolve([ask(0, 20_000, 19_999)], { transfers: two }), [
    ask(0, 20_000, 19_999),
  ]);
});

Deno.test("a round's own token has no minimum", async () => {
  const token = addr(0x7e57);
  const m = {
    ...M,
    currencies: M.currencies!.map((c) => c.symbol === "USDC" ? { ...c, asset: token } : c),
  };
  assertEquals(
    (await resolve([ask(0, 20_000, 19_999)], {
      transfers: [moved({ asset: token, value: 10n })],
    }, m)).map((x) => x.kind),
    ["donation"],
  );
});

Deno.test("a mint to the account names no donor", async () => {
  assertEquals(await resolve([ask(0, 20_000, 15_000)], { transfers: [moved({ from: ZERO })] }), [
    { kind: "donation", project: 0, usd: usd(5_000), donor: null, tx: tx(1) },
  ]);
});

Deno.test("a pledge names its company", async () => {
  const got = await resolve([ask(0, 30_000, 10_000)], { logs: [pledgeSet(1, 0, usd(20_000))] });
  assertEquals(got, [
    { kind: "pledge", project: 0, usd: usd(20_000), from: 0n, name: "Acme" },
  ]);
});

Deno.test("a pledge with no site row has no name", async () => {
  const got = await resolve([ask(0, 30_000, 10_000)], {
    logs: [pledgeSet(1, 0, usd(20_000), { id: tx(0xeee) })],
  });
  assertEquals(got, [
    { kind: "pledge", project: 0, usd: usd(20_000), from: 0n, name: null },
  ]);
});

Deno.test("a pledge raised, lowered or cancelled says what it was", async () => {
  const pledges = { [PLEDGE]: { project: 0, currency: 0, amount: usd(10_000) } };
  for (const [amount, to] of [[25_000, 5_000], [5_000, 25_000], [0, 30_000]]) {
    const got = await resolve([ask(0, 20_000, to)], {
      pledges,
      logs: [pledgeSet(1, 0, usd(amount))],
    });
    assertEquals(got, [
      { kind: "pledge", project: 0, usd: usd(amount), from: usd(10_000), name: "Acme" },
    ]);
  }
});

Deno.test("a pledge raised and cancelled in one block: both causes, one entry", async () => {
  const got = await resolve([ask(0, 20_000, 25_000)], {
    pledges: { [PLEDGE]: { project: 0, currency: 0, amount: usd(5_000) } },
    // As a node may give them, out of order.
    logs: [pledgeSet(9, 0, 0n), pledgeSet(2, 0, usd(20_000))],
  });
  assertEquals(got, [
    { kind: "pledge", project: 0, usd: usd(20_000), from: usd(5_000), name: "Acme" },
    { kind: "pledge", project: 0, usd: 0n, from: usd(20_000), name: "Acme" },
  ]);
});

Deno.test("a pledge moved to another initiative is a cause on both", async () => {
  const got = await resolve([ask(0, 20_000, 30_000), ask(1, 50_000, 38_000)], {
    pledges: { [PLEDGE]: { project: 0, currency: 0, amount: usd(10_000) } },
    logs: [pledgeSet(1, 1, usd(12_000))],
  });
  assertEquals(got, [
    { kind: "pledge", project: 0, usd: 0n, from: usd(10_000), name: "Acme" },
    { kind: "pledge", project: 1, usd: usd(12_000), from: 0n, name: "Acme" },
  ]);
});

Deno.test("a pledge in a token is in the round's own dollars at that block", async () => {
  const got = await resolve([ask(0, 30_000, 24_000)], {
    pledges: { [PLEDGE]: { project: 0, currency: 1, amount: E18 } },
    logs: [pledgeSet(1, 0, 3n * E18, { cur: 1n })],
  });
  assertEquals(got, [
    { kind: "pledge", project: 0, usd: usd(9_000), from: usd(3_000), name: "Acme" },
  ]);
});

Deno.test("a pledge and a donation in one block: the donation is the rest of the drop", async () => {
  const got = await resolve([ask(0, 30_000, 5_000)], {
    logs: [pledgeSet(1, 0, usd(20_000))],
    transfers: [moved({})],
  });
  assertEquals(got, [
    { kind: "donation", project: 0, usd: usd(5_000), donor: DONOR, tx: tx(1) },
    { kind: "pledge", project: 0, usd: usd(20_000), from: 0n, name: "Acme" },
  ]);
  // Nothing is left: no donation.
  assertEquals(
    await resolve([ask(0, 20_000, 0)], {
      logs: [pledgeSet(1, 0, usd(20_000))],
      transfers: [moved({})],
    }),
    [{ kind: "pledge", project: 0, usd: usd(20_000), from: 0n, name: "Acme" }],
  );
});

Deno.test("a goal change says both goals", async () => {
  const got = await resolve([ask(0, 80_000, 60_000)], {
    logs: [configured(1, 0, FOO, usd(60_000))],
  });
  assertEquals(got, [{ kind: "goal", project: 0, from: usd(80_000), to: usd(60_000) }]);
  // With a donation, each has its part of the drop.
  assertEquals(
    await resolve([ask(0, 80_000, 55_000)], {
      logs: [configured(1, 0, FOO, usd(60_000))],
      transfers: [moved({})],
    }),
    [
      { kind: "donation", project: 0, usd: usd(5_000), donor: DONOR, tx: tx(1) },
      { kind: "goal", project: 0, from: usd(80_000), to: usd(60_000) },
    ],
  );
});

Deno.test("an account change is told by the account alone", async () => {
  const next = addr(0xf01);
  const got = await resolve([ask(0, 80_000, 60_000)], {
    logs: [configured(1, 0, next, usd(80_000))],
    after: [{ account: next, goalUsd: usd(80_000) }, ...CONFIG.slice(1)],
    // What the new account holds can't be told from what it was sent: no donation.
    transfers: [moved({ to: next })],
  });
  assertEquals(got, [{ kind: "account", project: 0 }]);
  // The new account is the initiative's for all of the block.
  const wrap = moved({ kind: "wrap", asset: WETH, from: next, to: next, value: E18 });
  assertEquals(
    (await resolve([ask(0, 60_000, 80_000)], {
      logs: [configured(1, 0, next, usd(80_000))],
      after: [{ account: next, goalUsd: usd(80_000) }, ...CONFIG.slice(1)],
      transfers: [wrap],
    })).map((x) => x.kind),
    ["account", "wrap"],
  );
  // The same address in another case is the same account.
  assertEquals(
    await resolve([ask(0, 80_000, 60_000)], {
      logs: [configured(1, 0, getAddress(FOO), usd(60_000))],
    }),
    [{ kind: "goal", project: 0, from: usd(80_000), to: usd(60_000) }],
  );
});

Deno.test("an initiative added in the block has no earlier goal or account", async () => {
  const got = await resolve([ask(2, 0, 80_000)], {
    before: CONFIG.slice(0, 2),
    after: CONFIG,
    logs: [configured(1, 2, addr(0xba3), usd(80_000))],
    transfers: [moved({ kind: "run", from: addr(0xba3), to: addr(0xba3) })],
  });
  assertEquals(got, [ask(2, 0, 80_000)]);
});

const ran = (account = FOO) =>
  moved({ kind: "run", asset: ZERO, from: account, to: account, value: 0n });

Deno.test("money that left the account", async () => {
  const out = [{ kind: "moneyOut" as const, project: 0, usd: usd(3_000) }];
  // A token out, or a transaction the Safe ran (ETH out leaves no log of its own).
  const token = moved({ from: FOO, to: ROUTER });
  assertEquals(await resolve([ask(0, 20_000, 23_000)], { transfers: [token] }), out);
  assertEquals(await resolve([ask(0, 20_000, 23_000)], { transfers: [ran()] }), out);
});

Deno.test("no money left when the round has a log for the initiative", async () => {
  const pledges = { [PLEDGE]: { project: 0, currency: 0, amount: usd(5_000) } };
  assertEquals(
    await resolve([ask(0, 20_000, 23_000)], {
      pledges,
      logs: [pledgeSet(1, 0, usd(2_000))],
      transfers: [ran()],
    }),
    [{ kind: "pledge", project: 0, usd: usd(2_000), from: usd(5_000), name: "Acme" }],
  );
  // One that explains nothing (the same amount again) is still one.
  assertEquals(
    await resolve([ask(0, 20_000, 23_000)], {
      pledges,
      logs: [pledgeSet(1, 0, usd(5_000))],
      transfers: [ran()],
    }),
    [ask(0, 20_000, 23_000)],
  );
  // A pledge that moved away is the old initiative's too.
  assertEquals(
    await resolve([ask(0, 20_000, 25_000)], {
      pledges,
      logs: [pledgeSet(1, 1, usd(5_000))],
      transfers: [ran()],
    }),
    [{ kind: "pledge", project: 0, usd: 0n, from: usd(5_000), name: "Acme" }],
  );
});

Deno.test("an ask change with no log stays ask", async () => {
  // Down, and up: a price that moved since the last state read is not money that left.
  for (const to of [15_000, 25_000]) {
    assertEquals(await resolve([ask(0, 20_000, to)], { transfers: [ran(BAR)] }), [
      ask(0, 20_000, to),
    ]);
  }
});

Deno.test("a wrap then two TWAP parts: wrap, swap, swap, never moneyOut or donation", async () => {
  const wrap = moved({ kind: "wrap", asset: WETH, from: FOO, to: FOO, value: 8n * E18 });
  assertEquals(await resolve([ask(0, 20_000, 44_000)], { transfers: [wrap, ran()] }), [
    { kind: "wrap", project: 0, wei: 8n * E18, tx: tx(1) },
  ]);
  for (const part of [2, 3]) {
    const got = await resolve([ask(0, 44_000, 32_000)], {
      swaps: [tx(part)],
      transfers: [
        moved({ asset: WETH, from: FOO, to: COW_SETTLEMENT as Hex, tx: tx(part) }),
        moved({ from: COW_SETTLEMENT as Hex, value: 12_000n * E18, tx: tx(part) }),
      ],
    });
    assertEquals(got, [{
      kind: "swap",
      project: 0,
      change: -usd(12_000),
      token: "DAI",
      amount: 12_000n * E18,
      tx: tx(part),
    }]);
  }
});

Deno.test("a wrap and both parts in one block share its ask change", async () => {
  const part = (n: number, dai: bigint) =>
    moved({ from: COW_SETTLEMENT as Hex, value: dai * E18, tx: tx(n) });
  const got = await resolve([ask(0, 20_000, 20_000 + 24_000 - 18_000)], {
    swaps: [tx(2), tx(3)],
    transfers: [
      moved({ kind: "wrap", asset: WETH, from: FOO, to: FOO, value: 8n * E18 }),
      part(2, 12_000n),
      part(3, 6_000n),
    ],
  });
  const swap = (n: number, dai: number) => ({
    kind: "swap" as const,
    project: 0,
    change: -usd(dai),
    token: "DAI",
    amount: BigInt(dai) * E18,
    tx: tx(n),
  });
  assertEquals(got, [
    { kind: "wrap", project: 0, wei: 8n * E18, tx: tx(1) },
    swap(2, 12_000),
    swap(3, 6_000),
  ]);
});

Deno.test("a wrap is no cause when the round counts WETH", async () => {
  const m = { ...M, currencies: [...M.currencies!, currency("WETH", WETH)] };
  const wrap = moved({ kind: "wrap", asset: WETH, from: FOO, to: FOO, value: E18 });
  assertEquals(await resolve([ask(0, 20_000, 23_000)], { transfers: [wrap] }, m), [
    ask(0, 20_000, 23_000),
  ]);
});

Deno.test("a swap between counted currencies says what the ask moved by", async () => {
  const at = { tx: tx(5) };
  const out = moved({ asset: USDC, from: FOO, to: ROUTER, value: 1_000_000_000n, ...at });
  const eth = moved({ kind: "eth", asset: ZERO, from: ROUTER, value: E18 / 3n, ...at });
  const up = { kind: "swap" as const, project: 0, change: usd(3), tx: tx(5) };
  const w = { swaps: [tx(5)] };
  assertEquals(
    await resolve([ask(0, 20_000, 20_003)], { ...w, transfers: [out, eth, ran()] }),
    [{ ...up, token: "ETH", amount: E18 / 3n }],
  );
  // Two kinds came in: neither is named.
  assertEquals(
    await resolve([ask(0, 20_000, 20_003)], { ...w, transfers: [out, eth, moved(at)] }),
    [{ ...up, token: null, amount: null }],
  );
});

Deno.test("a swap and a donation in one block: the donation is what its transfer is worth", async () => {
  const got = await resolve([ask(0, 20_000, 27_000)], {
    swaps: [tx(5)],
    transfers: [
      moved({ from: FOO, to: ROUTER, value: 12_000n * E18, tx: tx(5) }),
      moved({ asset: WETH, from: ROUTER, value: 4n * E18, tx: tx(5) }),
      moved({}),
    ],
  });
  assertEquals(got, [
    { kind: "donation", project: 0, usd: usd(5_000), donor: DONOR, tx: tx(1) },
    {
      kind: "swap",
      project: 0,
      change: usd(12_000),
      token: "WETH",
      amount: 4n * E18,
      tx: tx(5),
    },
  ]);
});

Deno.test("a donation beside a swap is never more than the drop that covered the goal", async () => {
  const got = await resolve([ask(0, 1_200, 0)], {
    asks: { 0: [1_200, -3_801] },
    swaps: [tx(5)],
    transfers: [moved({}), moved({ from: ROUTER, value: E18, tx: tx(5) })],
  });
  assertEquals(got.map((x) => x.kind === "donation" && x.usd), [usd(1_200), false]);
});

Deno.test("a small gift after a large price rise stays small", async () => {
  // Sampled at $20,000 before; $14,000 by the parent, as the ETH it holds rose.
  const got = await resolve([ask(0, 20_000, 13_990)], {
    asks: { 0: [14_000, 13_990] },
    transfers: [moved({ value: 10n * E18 })],
  });
  assertEquals(got, [{ kind: "donation", project: 0, usd: usd(10), donor: DONOR, tx: tx(1) }]);
});

Deno.test("a price fall hides no donation", async () => {
  const got = await resolve([ask(0, 20_000, 22_000)], {
    asks: { 0: [27_000, 22_000] },
    transfers: [moved({})],
  });
  assertEquals(got, [
    { kind: "donation", project: 0, usd: usd(5_000), donor: DONOR, tx: tx(1) },
  ]);
});

Deno.test("money that left after a price rise", async () => {
  const got = await resolve([ask(0, 20_000, 17_000)], {
    asks: { 0: [14_000, 17_000] },
    transfers: [ran()],
  });
  assertEquals(got, [{ kind: "moneyOut", project: 0, usd: usd(3_000) }]);
});

Deno.test("a swap after a drift moves the ask by its own part", async () => {
  const got = await resolve([ask(0, 44_000, 35_000)], {
    asks: { 0: [47_000, 35_000] },
    swaps: [tx(2)],
    transfers: [moved({ from: COW_SETTLEMENT as Hex, value: 12_000n * E18, tx: tx(2) })],
  });
  assertEquals(got, [{
    kind: "swap",
    project: 0,
    change: -usd(12_000),
    token: "DAI",
    amount: 12_000n * E18,
    tx: tx(2),
  }]);
});

Deno.test("a pledge's residual is the block's own drop", async () => {
  const got = await resolve([ask(0, 30_000, 5_000)], {
    asks: { 0: [25_000, 5_000] },
    logs: [pledgeSet(1, 0, usd(20_000))],
    transfers: [moved({})],
  });
  assertEquals(got.map((x) => x.kind), ["pledge"]);
});

/** Own swap in tx 5: `dai` came in for a token the round doesn't count. */
const bought = (dai: bigint) => ({
  swaps: [tx(5)],
  transfers: [
    moved({ asset: WETH, from: FOO, to: ROUTER, tx: tx(5) }),
    moved({ from: ROUTER, value: dai * E18, tx: tx(5) }),
  ],
});
const bySwap = (got: { kind: string }[]) =>
  got.flatMap((x) => "change" in x ? [x.change] : "usd" in x ? [[x.kind, x.usd]] : [x.kind]);

Deno.test("a pledge that covers the goal leaves a swap nothing", async () => {
  const w = { logs: [pledgeSet(1, 0, usd(20_000))], ...bought(5n) };
  const pledge = ["pledge", usd(20_000)];
  assertEquals(
    bySwap(await resolve([ask(0, 1_000, 0)], { ...w, asks: { 0: [1_000, -19_005] } })),
    [pledge, 0n],
  );
  assertEquals(
    bySwap(await resolve([ask(0, 30_000, 9_995)], { ...w, asks: { 0: [30_000, 9_995] } })),
    [pledge, -usd(5)],
  );
});

Deno.test("a goal lowered past the support leaves a swap nothing", async () => {
  const w = { logs: [configured(1, 0, FOO, usd(60_000))], ...bought(5n) };
  assertEquals(
    bySwap(await resolve([ask(0, 1_000, 0)], { ...w, asks: { 0: [1_000, -19_005] } })),
    ["goal", 0n],
  );
  assertEquals(
    bySwap(await resolve([ask(0, 30_000, 9_995)], { ...w, asks: { 0: [30_000, 9_995] } })),
    ["goal", -usd(5)],
  );
});

Deno.test("a gift beside a wrap moves nothing of a covered goal", async () => {
  const w = {
    transfers: [
      moved({ kind: "wrap", asset: WETH, from: FOO, to: FOO, value: E18, tx: tx(2) }),
      moved({}),
    ],
  };
  for (const need of [0, -10_000]) {
    assertEquals(
      bySwap(
        await resolve([ask(0, 1_000, 0)], { ...w, asks: { 0: [need, need - 2_000] } }),
      ),
      ["wrap"],
    );
  }
  assertEquals(
    bySwap(await resolve([ask(0, 10_000, 8_000)], { ...w, asks: { 0: [10_000, 8_000] } })),
    [["donation", usd(5_000)], "wrap"],
  );
});

Deno.test("a gift beside a cancelled pledge moves nothing of a covered goal", async () => {
  const w = {
    pledges: { [PLEDGE]: { project: 0, currency: 0, amount: usd(5_000) } },
    logs: [pledgeSet(1, 0, 0n)],
    transfers: [moved({})],
  };
  for (const need of [0, -20_000]) {
    assertEquals(
      bySwap(await resolve([ask(0, 1_000, 0)], { ...w, asks: { 0: [need, need] } })),
      [["pledge", 0n]],
    );
  }
  assertEquals(
    bySwap(await resolve([ask(0, 8_000, 8_001)], { ...w, asks: { 0: [8_000, 8_000] } })),
    [["donation", usd(5_000)], ["pledge", 0n]],
  );
});

Deno.test("a goal covered before the block and not after it counts from the floor", async () => {
  // 10,000 past its goal; a 12,000 payout in a swap the round doesn't count raises it by 2,000.
  const out = {
    swaps: [tx(5)],
    transfers: [
      moved({ from: FOO, to: ROUTER, value: 12_000n * E18, tx: tx(5) }),
      moved({ asset: WETH, from: ROUTER, value: 4n * E18, tx: tx(5) }),
    ],
  };
  assertEquals(
    bySwap(await resolve([ask(0, 0, 2_000)], { ...out, asks: { 0: [-10_000, 2_000] } })),
    [usd(2_000)],
  );
  // A gift first met by the swap's rise: 1,000 + 12,000 - 5,000.
  assertEquals(
    bySwap(
      await resolve([ask(0, 1_000, 8_000)], {
        ...out,
        transfers: [...out.transfers, moved({})],
        asks: { 0: [1_000, 8_000] },
      }),
    ),
    [["donation", usd(5_000)], usd(12_000)],
  );
  // Payouts with no swap: the ask's own rise.
  assertEquals(
    bySwap(
      await resolve([ask(0, 0, 2_000)], { transfers: [ran()], asks: { 0: [-10_000, 2_000] } }),
    ),
    [["moneyOut", usd(2_000)]],
  );
});

Deno.test("an account change is all that is said of its account's money", async () => {
  const next = addr(0xf01);
  const got = await resolve([ask(0, 80_000, 60_000)], {
    logs: [configured(1, 0, next, usd(80_000))],
    after: [{ account: next, goalUsd: usd(80_000) }, ...CONFIG.slice(1)],
    swaps: [tx(5)],
    transfers: [moved({}), moved({ from: ROUTER, to: next, tx: tx(5) })],
  });
  assertEquals(got, [{ kind: "account", project: 0 }]);
});

Deno.test("a payout that carries dust in is still money that left", async () => {
  const payout = moved({ from: FOO, to: ROUTER, value: 3_000n * E18, tx: tx(5) });
  for (
    const dust of [moved({ value: 1n, tx: tx(5) }), moved({ asset: WETH, value: 1n, tx: tx(5) })]
  ) {
    const s = source({ transfers: [payout, dust, ran()], swaps: [tx(5)] }, [
      ask(0, 20_000, 23_000),
    ]);
    const got = await resolveCauses(change([ask(0, 20_000, 23_000)]), {
      source: s,
      m: M,
      pledges: () => null,
      block: { block: 7, hash: HASH },
    });
    assertEquals(got, [{ kind: "moneyOut", project: 0, usd: usd(3_000) }]);
    assertEquals(s.reads.includes("isSwap"), false);
  }
});

Deno.test("dust beside a swap doesn't hide what came in", async () => {
  const w = bought(12_000n);
  const got = await resolve([ask(0, 20_000, 8_000)], {
    ...w,
    transfers: [...w.transfers, moved({ asset: USDC, value: 1n, tx: tx(5) })],
  });
  assertEquals(got.map((x) => x.kind === "swap" && [x.token, x.amount]), [["DAI", 12_000n * E18]]);
});

Deno.test("what a stranger can send costs few reads", async () => {
  const run = async (transfers: Transfer[], to = 15_000) => {
    const causes = [ask(0, 20_000, to)];
    const s = source({ transfers }, causes);
    let [busy, most] = [0, 0];
    s.isSwap = async () => {
      s.reads.push("isSwap");
      most = Math.max(most, ++busy);
      await new Promise((r) => setTimeout(r, 1));
      busy--;
      return false;
    };
    const got = await resolveCauses(change(causes), {
      source: s,
      m: M,
      pledges: () => null,
      block: { block: 7, hash: HASH },
    });
    const count = (name: string) => s.reads.filter((x) => x === name).length;
    return { got, most, swaps: count("isSwap"), quotes: count("quote") };
  };
  // One wei, many times.
  const dust = await run(Array.from({ length: 1_500 }, (_, i) => moved({ value: 1n, tx: tx(i) })));
  assertEquals([dust.swaps, dust.quotes, dust.got.map((x) => x.kind)], [0, 0, ["ask"]]);
  // $2 in 2,000 parts, each less than a micro-dollar's worth of rounding apart.
  const parts = await run(Array.from({ length: 2_000 }, () => moved({ value: E18 / 1_000n })));
  assertEquals([parts.swaps, parts.quotes], [1, 1]);
  assertEquals(parts.got.map((x) => x.kind === "donation" && x.usd), [usd(2)]);
  const floored = await run(
    Array.from({ length: 2_000 }, () => moved({ value: E18 / 1_000n + 10n ** 12n / 2n })),
  );
  // Summed before it is rounded down.
  assertEquals(floored.got.map((x) => x.kind === "donation" && x.usd), [usd(2) + 1_000n]);
  // Real ones, in two currencies: eight at a time, one quote each.
  const many = await run(
    Array.from(
      { length: 20 },
      (_, i) => moved(i % 2 ? { tx: tx(i) } : { asset: USDC, value: usd(5_000), tx: tx(i) }),
    ),
    0,
  );
  assertEquals([many.swaps, many.most, many.quotes], [20, 8, 2]);
});

Deno.test("drift alone stays ask, with what the replay saw", async () => {
  // Down or up: no log, a transaction the Safe ran that moved nothing, or a gift past a
  // goal already covered.
  for (const to of [15_000, 25_000]) {
    for (
      const w of [
        {},
        { transfers: [ran()] },
        { asks: { 0: [0, 0] as [number, number] }, transfers: [moved({})] },
      ]
    ) {
      assertEquals(
        await resolve([ask(0, 20_000, to)], { asks: { 0: [to, to] }, ...w }),
        [ask(0, 20_000, to)],
      );
    }
  }
});

Deno.test("causes are in the spec's order, then by initiative", async () => {
  const causes: ChangeCause[] = [
    { kind: "settled", tier: "S" },
    ask(2, 5, 4),
    ask(1, 80_000, 60_000),
    ask(0, 20_000, 15_000),
    { kind: "pool", from: 1n, to: 2n },
    { kind: "ballot", tokenId: "1", first: true },
  ];
  const got = await resolve(causes, {
    logs: [configured(1, 1, BAR, usd(60_000))],
    transfers: [moved({})],
  });
  assertEquals(got.map((x) => x.kind), ["ballot", "donation", "goal", "ask", "pool", "settled"]);
  const two = await resolve([ask(1, 20_000, 15_000), ask(0, 20_000, 15_000)], {
    transfers: [moved({ to: BAR }), moved({ tx: tx(2) })],
  });
  assertEquals(two.map((x) => "project" in x && x.project), [0, 1]);
});

Deno.test("a read that fails fails the whole block", async () => {
  const s = source({ transfers: [moved({})] });
  s.isSwap = () => Promise.reject(new Error("not yet"));
  await assertRejects(
    () =>
      resolveCauses(change([ask(0, 20_000, 15_000)]), {
        source: s,
        m: M,
        pledges: () => null,
        block: { block: 7, hash: HASH },
      }),
    Error,
    "not yet",
  );
});

// ---------------------------------------------------------------- the real source

const PARENT = tx(0xb10b);
const ERC20 = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);
const DEPOSIT = eventTopic("Deposit(address,uint256)") as Hex;
type Raw = { address: Hex; topics: Hex[]; data: Hex; transactionHash?: Hex };
const word = (n: bigint): Hex => toHex(n, { size: 32 });
const topicOf = (a: Hex) => pad(a, { size: 32 });
const erc20 = (address: Hex, from: Hex, to: Hex, value: bigint): Raw => ({
  address,
  topics: encodeEventTopics({
    abi: [ERC20],
    eventName: "Transfer",
    args: { from, to },
  }) as Hex[],
  data: word(value),
});

/** A node that knows one block (and its parent): its logs, and the round's state at both. */
function node(o: {
  logs?: Raw[];
  before?: Config[];
  after?: Config[];
  known?: boolean;
  canonical?: boolean;
  m?: VoteManifest;
}) {
  const filters: { address?: Hex | Hex[]; topics?: (Hex | Hex[] | null)[]; blockHash?: Hex }[] = [];
  const transport = custom({
    // deno-lint-ignore no-explicit-any
    request: ({ method, params }: { method: string; params: any[] }) => {
      if (method === "eth_chainId") return Promise.resolve(toHex(1));
      if (method === "eth_getBlockByHash") {
        return Promise.resolve(
          o.known === false
            ? null
            : { number: toHex(7), timestamp: toHex(84), hash: params[0], parentHash: PARENT },
        );
      }
      if (method === "eth_getLogs") {
        const f = params[0];
        filters.push(f);
        if (o.known === false) throw new Error("unknown block");
        const addresses = [f.address].flat().map((a: Hex) => a.toLowerCase());
        const hit = (o.logs ?? []).map((l, i) => ({ l, i })).filter(({ l }) =>
          addresses.includes(l.address.toLowerCase()) &&
          (f.topics ?? []).every((t: Hex | Hex[] | null, i: number) =>
            t === null ||
            [t].flat().some((x) => x.toLowerCase() === l.topics[i]?.toLowerCase())
          )
        );
        return Promise.resolve(hit.map(({ l, i }) => ({
          transactionHash: tx(1),
          ...l,
          blockNumber: toHex(7),
          blockHash: f.blockHash,
          logIndex: toHex(i),
          transactionIndex: "0x0",
          removed: false,
        })));
      }
      if (method === "eth_call") {
        const [call, at] = params;
        assertEquals(at.requireCanonical, true);
        if (o.canonical === false && at.blockHash === HASH) throw new Error("not canonical");
        const configs = at.blockHash === PARENT
          ? o.before ?? CONFIG
          : at.blockHash === HASH
          ? o.after ?? CONFIG
          : [];
        const { args } = decodeFunctionData({ abi: multicall3Abi, data: call.data });
        const out = (args![0] as unknown as { callData: Hex }[]).map(({ callData }) => {
          const c = decodeFunctionData({ abi: SIGNED_BALLOTS_ABI, data: callData });
          const [a, b] = (c.args ?? []) as unknown as [bigint, bigint];
          const result = c.functionName === "initiativeCount"
            ? BigInt(configs.length)
            : c.functionName === "initiative"
            ? configs[Number(a)] && {
              ...configs[Number(a)],
              rfp: false,
              withdrawn: false,
              groups: 0n,
            }
            : c.functionName === "initiativeUsd"
            // The support at the parent is not that at the block.
            ? configs[Number(a)] && [1n, 2n, at.blockHash === PARENT ? usd(90) : usd(80), 3n]
            : c.functionName === "pledges"
            ? (a as unknown as Hex) === PLEDGE && at.blockHash === PARENT
              ? [1n, 2n, 5n * E18, true]
              : [0n, 0n, 0n, false]
            : at.blockHash === HASH
            ? quote(Number(a), b)
            : undefined;
          return result === undefined ? { success: false, returnData: "0x" as Hex } : {
            success: true,
            returnData: encodeFunctionResult({
              abi: SIGNED_BALLOTS_ABI,
              functionName: c.functionName,
              result,
            } as never) as Hex,
          };
        });
        return Promise.resolve(
          encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: out }),
        );
      }
      throw new Error(method);
    },
  });
  const rpc: Rpc = () => Promise.reject(new Error("no rpc"));
  return { filters, source: createBlockSource(o.m ?? M, transport, rpc) };
}

Deno.test("the source reads the round's logs by the block's hash", async () => {
  const { source: s, filters } = node({
    logs: [{
      address: M.contract,
      topics: encodeEventTopics({
        abi: [PLEDGE_SET],
        eventName: "PledgeSet",
        args: { pledgeId: PLEDGE, initiativeId: 1n, currencyId: 0n },
      }) as Hex[],
      data: word(9n),
    }, {
      address: M.contract,
      topics: encodeEventTopics({
        abi: [INITIATIVE_CONFIGURED],
        eventName: "InitiativeConfigured",
        args: { initiativeId: 0n, account: FOO },
      }) as Hex[],
      data: encodeAbiParameters(
        [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }],
        [usd(1), false, 0n],
      ),
    }],
  });
  const got = await s.roundLogs(HASH);
  assertEquals(got.map((l) => [l.eventName, l.logIndex, l.args.initiativeId]), [
    ["PledgeSet", 0, 1n],
    ["InitiativeConfigured", 1, 0n],
  ]);
  assertEquals(filters.map((f) => f.blockHash), [HASH]);
});

Deno.test("the source finds every move of money by its logs", async () => {
  const next = addr(0xf01);
  const event = (address: Hex, topic: string, indexed: Hex[] = [], value = 1n): Raw => ({
    address,
    topics: [eventTopic(topic) as Hex, ...indexed.map(topicOf)],
    data: word(value),
  });
  const { source: s, filters } = node({
    after: [{ ...CONFIG[0], account: next }, ...CONFIG.slice(1)],
    logs: [
      erc20(DAI, DONOR, FOO, 5n), // in
      erc20(USDC, FOO, ROUTER, 6n), // out
      erc20(WETH, ROUTER, next, 7n), // the account after the block; not a round currency
      erc20(DAI, FOO, BAR, 8n), // between two: once
      event(FOO, "SafeReceived(address,uint256)", [DONOR], 9n),
      event(WETH, "Deposit(address,uint256)", [BAR], 10n),
      event(BAR, "ExecutionSuccess(bytes32,uint256)"),
      event(BAR, "ExecutionFromModuleSuccess(address)"),
      event(BAR, "AddedOwner(address)", [DONOR]),
      event(WETH, "Deposit(address,uint256)", [DONOR], 11n),
      erc20(DAI, DONOR, ROUTER, 12n),
      erc20(ROUTER, DONOR, FOO, 13n), // an unlisted token
    ],
  });
  const got = await s.transfers(HASH);
  assertEquals(
    got.map((t) => [t.logIndex, t.kind, t.asset, t.from, t.to, t.value]),
    [
      [0, "token", DAI, DONOR, FOO, 5n],
      [1, "token", USDC, FOO, ROUTER, 6n],
      [2, "token", WETH, ROUTER, next, 7n],
      [3, "token", DAI, FOO, BAR, 8n],
      [4, "eth", ZERO, DONOR, FOO, 9n],
      [5, "wrap", WETH, BAR, BAR, 10n],
      [6, "run", ZERO, BAR, BAR, 0n],
      [7, "run", ZERO, BAR, BAR, 0n],
    ].map((x) => x.map((v) => typeof v === "string" && v.startsWith("0x") ? getAddress(v) : v)),
  );
  assertEquals(new Set(filters.map((f) => f.blockHash)), new Set([HASH]));
  assertEquals(filters.some((f) => f.topics?.[0] === DEPOSIT), true);
});

Deno.test("malformed logs are skipped", async () => {
  const received = {
    address: FOO,
    topics: [eventTopic("SafeReceived(address,uint256)") as Hex, topicOf(DONOR)],
    data: word(9n),
  };
  const sent = erc20(DAI, DONOR, FOO, 5n);
  const { source: s } = node({
    logs: [
      { ...received, topics: received.topics.slice(0, 1) },
      { ...received, topics: [...received.topics, topicOf(BAR)] },
      { ...received, data: "0x" },
      { ...received, data: `${word(9n)}00` },
      { ...received, data: `${word(9n)}${word(9n).slice(2)}` },
      { ...sent, topics: [...sent.topics, word(1n)] },
      { ...sent, data: "0x" },
      { ...sent, data: `${word(5n)}${word(5n).slice(2)}` },
      { ...sent, data: "0x05" },
      received,
      sent,
    ],
  });
  assertEquals((await s.transfers(HASH)).map((t) => [t.logIndex, t.value]), [[9, 9n], [10, 5n]]);
});

Deno.test("a log filter names ten addresses at most", async () => {
  const many = Array.from({ length: 23 }, (_, i) => ({ account: addr(0x1000 + i), goalUsd: 1n }));
  const m = { ...M, slugs: many.map((_, i) => `p${i}`) };
  const { source: s, filters } = node({
    m,
    before: many,
    after: many,
    logs: [{
      address: many[22].account,
      topics: [eventTopic("SafeReceived(address,uint256)") as Hex, topicOf(DONOR)],
      data: word(4n),
    }],
  });
  assertEquals((await s.transfers(HASH)).map((t) => t.value), [4n]);
  assertEquals(Math.max(...filters.map((f) => [f.address].flat().length)), 10);
});

Deno.test("the source gives each configuration and pledge before the block", async () => {
  const before = [{ account: getAddress(FOO), goalUsd: usd(80_000) }];
  const after = [...before, { account: getAddress(BAR), goalUsd: usd(1) }];
  const { source: s } = node({ before, after });
  const asking = (xs: Config[], n: number) => xs.map((x) => ({ ...x, totalUsd: usd(n) }));
  assertEquals(await s.configs(HASH), { before: asking(before, 90), after: asking(after, 80) });
  assertEquals(await s.pledgesBefore(HASH, [PLEDGE, tx(9)]), [
    { project: 1, currency: 2, amount: 5n * E18 },
    null,
  ]);
  // Priced at the block itself.
  assertEquals(await s.quoteUsd(HASH, 1, 2n * E18), usd(6_000));
});

Deno.test("a project the manifest doesn't have fails the read", async () => {
  const { source: s } = node({ m: { ...M, slugs: ["foo"] } });
  await assertRejects(() => s.configs(HASH), Error, "3 projects");
});

Deno.test("a block the node lacks, or that was reorganised away, fails every read", async () => {
  const gone = node({ known: false }).source;
  await assertRejects(() => gone.roundLogs(HASH));
  await assertRejects(() => gone.transfers(HASH));
  await assertRejects(() => gone.configs(HASH));
  await assertRejects(() => gone.pledgesBefore(HASH, [PLEDGE]));
  const reorganised = node({ canonical: false }).source;
  await assertRejects(() => reorganised.transfers(HASH));
  await assertRejects(() => reorganised.configs(HASH));
});

/** A node's answers about one transaction: its receipt, and the transaction itself. */
function txRpc(
  logs: unknown[],
  o: { receipt?: boolean; tx?: unknown; head?: number; hash?: Hex; status?: Hex } = {},
): Rpc {
  return (method) => {
    if (method === "eth_getTransactionReceipt") {
      return Promise.resolve(
        o.receipt === false ? null : {
          status: o.status ?? "0x1",
          blockNumber: "0x64",
          blockHash: o.hash ?? HASH,
          logs,
        },
      );
    }
    if (method === "eth_getTransactionByHash") return Promise.resolve(o.tx ?? null);
    if (method === "eth_blockNumber") return Promise.resolve(toHex(o.head ?? 100));
    return Promise.reject(new Error(method));
  };
}
const trade = (owner: Hex): Raw => ({
  address: COW_SETTLEMENT as Hex,
  topics: [
    eventTopic("Trade(address,address,address,uint256,uint256,uint256,bytes)") as Hex,
    topicOf(owner),
  ],
  data: encodeAbiParameters(
    parseAbi(["function f(address,address,uint256,uint256,uint256,bytes)"])[0].inputs,
    [WETH, DAI, E18, 1n, 0n, "0x"],
  ),
});
const swapOf = (m: VoteManifest, rpc: Rpc) =>
  createBlockSource(m, custom({ request: () => Promise.reject(new Error("offline")) }), rpc)
    .isSwap(HASH, tx(1), FOO);
const SEPOLIA: VoteManifest = { ...M, kind: "test", chainId: 11155111 };
const executed = (account: Hex): Raw => ({
  address: account,
  topics: [eventTopic("ExecutionSuccess(bytes32,uint256)") as Hex],
  data: "0x",
});

Deno.test("isSwap is the donation feed's answer", async () => {
  const part = [
    trade(FOO),
    erc20(WETH, FOO, COW_SETTLEMENT as Hex, E18),
    erc20(DAI, COW_SETTLEMENT as Hex, FOO, 3_000n * E18),
  ];
  // One confirmation is enough: the head is the block itself.
  for (const m of [M, SEPOLIA]) assertEquals(await swapOf(m, txRpc(part)), true);
  const donors = [trade(DONOR), erc20(DAI, COW_SETTLEMENT as Hex, FOO, 3_000n * E18)];
  for (const m of [M, SEPOLIA]) assertEquals(await swapOf(m, txRpc(donors)), false);
  // What came in is below the feed's minimum: still its own money, so never a donation.
  const dust = [trade(FOO), erc20(DAI, COW_SETTLEMENT as Hex, FOO, 1n)];
  for (const m of [M, SEPOLIA]) assertEquals(await swapOf(m, txRpc(dust)), true);
});

Deno.test("isSwap judges the block's own receipt, and throws on any other", async () => {
  const paid = [erc20(DAI, DONOR, FOO, 50n * E18)];
  for (const m of [M, SEPOLIA]) {
    assertEquals(await swapOf(m, txRpc(paid)), false);
    for (const hash of [PARENT, "0x" as Hex]) {
      await assertRejects(() => swapOf(m, txRpc(paid, { hash })), Error, "another block");
    }
    // The same hash in capitals is the same block.
    const capitals = `0x${HASH.slice(2).toUpperCase()}` as Hex;
    assertEquals(await swapOf(m, txRpc(paid, { hash: capitals })), false);
    // Its logs were read from this block, so it can't be reverted or missing there.
    await assertRejects(() => swapOf(m, txRpc(paid, { status: "0x0" })), Error, "reverted");
    await assertRejects(() => swapOf(m, txRpc(paid, { receipt: false })), Error, "no receipt");
    // The receipt that was checked is the one that is judged: it is read once.
    const methods: string[] = [];
    const rpc = txRpc(paid);
    await swapOf(m, (method, params) => {
      methods.push(method);
      return rpc(method, params);
    });
    assertEquals(methods.filter((x) => x === "eth_getTransactionReceipt").length, 1);
  }
});

Deno.test("isSwap throws while the node can't answer", async () => {
  // A transaction the Safe ran, with money in: whether ETH left needs the transaction.
  const unsure = [erc20(DAI, ROUTER, FOO, 3_000n * E18), executed(FOO)];
  for (const m of [M, SEPOLIA]) {
    await assertRejects(() => swapOf(m, txRpc(unsure)));
    // The logs were read, so the transaction exists: a node without it is behind.
    await assertRejects(() => swapOf(m, txRpc([], { receipt: false })));
  }
  // The head is behind the block.
  await assertRejects(() => swapOf(M, txRpc([], { head: 99 })));
  // Answerable: the Safe's own call sends nothing.
  const input = encodeFunctionData({
    abi: parseAbi([
      "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
    ]),
    args: [ROUTER, 0n, "0x", 0, 0n, 0n, 0n, ZERO, ZERO, "0x"],
  });
  for (const m of [M, SEPOLIA]) {
    assertEquals(await swapOf(m, txRpc(unsure, { tx: { to: FOO, input } })), false);
  }
});
