// A price that moved asks between two sampled chain states: told as one `price` cause.
import { assertEquals } from "@std/assert";
import type { Hex } from "viem";
import type { Change } from "../../shared/vote/changes.ts";
import type { ChangeCause } from "../../shared/vote/last-change.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { TOKENS } from "../config.ts";
import type { BlockSource, PledgeRecord, ProjectConfig } from "../services/vote-block-source.ts";
import { changeJson, type Entry } from "../services/vote-change-log.ts";
import { confirms } from "../services/vote-changes-checks.ts";
import { type LoggedCause, resolveCauses } from "../services/vote-changes.ts";
import type { RoundLog } from "../services/vote-pinned.ts";

const addr = (n: number): Hex => `0x${n.toString(16).padStart(40, "0")}`;
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const ZERO = addr(0);
const usd = (n: number) => BigInt(Math.round(n * 100)) * 10_000n;
const [HASH, SINCE] = [hash(0xb10c), hash(0x5ce)];
const [BROKER, OTHER] = [hash(0xb0), hash(0x07)];
const ACCOUNTS = [addr(0xf00), addr(0xba2), addr(0xba3)];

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
  slugs: ["broker", "dappfence", "eez"],
  projects: [0, 1, 2].map(() => ({ goalUsd: "1", rfp: false, groups: [] })),
  groups: [],
  independentTiers: 1,
  currencies: [
    currency("USD", ZERO),
    currency("ETH", ZERO),
    currency("DAI", TOKENS.DAI[0] as Hex),
  ],
  accounts: ACCOUNTS,
};

/** Each project's need at its parent and at the block, in dollars. */
type World = { needs: [number, number][]; ethAt: Record<Hex, number> };
/** The incident of Dec 4: a pledge to "broker"; ETH fell, which raised "dappfence"'s ask
 * alone and "eez"'s beside a pledge of its own. */
const WORLD: World = {
  needs: [[112_500, 75_000], [50_300, 50_300], [40_030, 30_030]],
  ethAt: { [SINCE]: 3_061, [HASH]: 3_000 },
};
const CAUSES: ChangeCause[] = [
  { kind: "ask", project: 0, from: usd(112_500), to: usd(75_000) },
  { kind: "ask", project: 1, from: usd(50_000), to: usd(50_300) },
  { kind: "ask", project: 2, from: usd(40_000), to: usd(30_030) },
];
const pledge = (logIndex: number, id: Hex, project: number, amount: bigint): RoundLog => ({
  eventName: "PledgeSet",
  args: { pledgeId: id, initiativeId: BigInt(project), currencyId: 0n, amount },
  block: 7,
  blockHash: HASH,
  logIndex,
});

function source(w: World): BlockSource {
  const configs = (side: 0 | 1): ProjectConfig[] =>
    w.needs.map((n, i) => ({
      account: ACCOUNTS[i],
      goalUsd: usd(200_000),
      totalUsd: usd(200_000) - usd(n[side]),
    }));
  const before: Record<Hex, PledgeRecord | null> = {
    [BROKER]: { project: 0, currency: 0, amount: usd(37_500) },
    [OTHER]: null,
  };
  return {
    roundLogs: () =>
      Promise.resolve([pledge(1, BROKER, 0, usd(75_000)), pledge(2, OTHER, 2, usd(10_000))]),
    transfers: () => Promise.resolve([]),
    configs: () => Promise.resolve({ before: configs(0), after: configs(1) }),
    pledgesBefore: (_, ids) => Promise.resolve(ids.map((id) => before[id] ?? null)),
    quoteUsd: (h, c, amount) =>
      Promise.resolve(
        c === 1 ? amount * usd(w.ethAt[h]) / 10n ** 18n : c === 2 ? amount / 10n ** 12n : amount,
      ),
    isSwap: () => Promise.resolve(false),
  };
}
const change = (causes: ChangeCause[], since?: number): Change => ({
  moment: 85,
  at: 84,
  block: 7,
  ...(since === undefined ? {} : { since }),
  causes,
  moved: [],
  amounts: [],
  picture: new Map(),
});
const resolve = (
  w: World,
  since?: { block: number; hash: Hex },
  tellsFunded?: (asks: Map<number, bigint>) => boolean,
) =>
  resolveCauses(change(CAUSES, since?.block), {
    source: source(w),
    m: M,
    pledges: (id) => id === BROKER ? "Acme" : null,
    block: { block: 7, hash: HASH },
    ...(since ? { since } : {}),
    ...(tellsFunded ? { tellsFunded } : {}),
  });

const PLEDGES: LoggedCause[] = [
  { kind: "pledge", project: 0, usd: usd(75_000), from: usd(37_500), name: "Acme" },
  { kind: "pledge", project: 2, usd: usd(10_000), from: 0n, name: null },
];
const PRICE: Extract<LoggedCause, { kind: "price" }> = {
  kind: "price",
  prices: [{ currency: 1, symbol: "ETH", from: usd(3_061), to: usd(3_000) }],
  asks: [
    { project: 1, from: usd(50_000), to: usd(50_300) },
    { project: 2, from: usd(40_000), to: usd(40_030) },
  ],
  settling: true,
};

Deno.test("a price that moved asks is one cause: what it did to each ask, not a bare ask", async () => {
  assertEquals(await resolve(WORLD, { block: 5, hash: SINCE }), [...PLEDGES, PRICE]);
});

Deno.test("with no block to compare from, an ask no log explains stays an ask", async () => {
  assertEquals(await resolve(WORLD), [...PLEDGES, CAUSES[1]]);
});

Deno.test("where no price moved, an ask no log explains stays an ask", async () => {
  const still = { ...WORLD, ethAt: { [SINCE]: 3_000, [HASH]: 3_000 } };
  assertEquals(await resolve(still, { block: 5, hash: SINCE }), [...PLEDGES, CAUSES[1]]);
});

const entry = (causes: Entry["causes"]): Entry => ({
  moment: 85,
  at: 84,
  block: { block: 7, hash: HASH },
  causes,
  moved: [{ project: 0, from: "S", to: "A" }],
  amounts: [],
  final: true,
});

Deno.test("the replay confirms an entry that tells a price", () => {
  const c = { ...change(CAUSES, 5), moved: [{ project: 0, from: "S" as const, to: "A" as const }] };
  assertEquals(confirms(c, entry([...PLEDGES, PRICE])), true);
  // One ask the price doesn't name, and no other cause names it either.
  const short = { ...PRICE, asks: PRICE.asks.slice(0, 1) };
  assertEquals(confirms(c, entry([PLEDGES[0], short])), false);
});

Deno.test("the feed shows the price beside other causes, though no initiative it moved moved", () => {
  const json = changeJson(entry([PLEDGES[0], PRICE]), M);
  assertEquals(json.causes, [
    {
      kind: "pledge",
      slug: "broker",
      usd: String(usd(75_000)),
      from: String(usd(37_500)),
      name: "Acme",
    },
    {
      kind: "price",
      prices: [{ symbol: "ETH", from: String(usd(3_061)), to: String(usd(3_000)) }],
      settling: true,
      asks: [
        { slug: "dappfence", from: String(usd(50_000)), to: String(usd(50_300)) },
        { slug: "eez", from: String(usd(40_000)), to: String(usd(40_030)) },
      ],
    },
  ]);
});

Deno.test("the tally is asked about the asks as they were with no price moved", async () => {
  const asked: Map<number, bigint>[] = [];
  const told = await resolve(WORLD, { block: 5, hash: SINCE }, (asks) => {
    asked.push(asks);
    return false;
  });
  // What the block itself did stays: 50,300 less the price's 300, 30,030 less its 30.
  assertEquals(asked, [new Map([[1, usd(50_000)], [2, usd(30_000)]])]);
  assertEquals(told, [...PLEDGES, { ...PRICE, settling: false }]);
});

Deno.test("the feed leaves out a price that changed nothing the settling tier funds", () => {
  const json = changeJson(entry([PLEDGES[0], { ...PRICE, settling: false }]), M);
  assertEquals(json.causes.map((x) => x.kind), ["pledge"]);
});

Deno.test("an entry a price alone made keeps it, labelled as moving no settling tier", () => {
  const json = changeJson(entry([{ ...PRICE, settling: false }]), M);
  assertEquals(json.causes, [{
    kind: "price",
    prices: [{ symbol: "ETH", from: String(usd(3_061)), to: String(usd(3_000)) }],
    settling: false,
    asks: [
      { slug: "dappfence", from: String(usd(50_000)), to: String(usd(50_300)) },
      { slug: "eez", from: String(usd(40_000)), to: String(usd(40_030)) },
    ],
  }]);
});
