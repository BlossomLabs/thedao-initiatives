/** Donor withdrawals (#160): what a wallet can take back, read from the claims contract, and
 * giving it to the team with a signature. */
import { assert, assertEquals } from "@std/assert";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  multicall3Abi,
  pad,
  parseAbi,
  toHex,
} from "viem";
import { ADMIN, type Harness, harness, j, PLAIN, SAFE_ADDR } from "./app-helpers.ts";
import { wallet } from "./helpers.ts";
import { eventTopic } from "../chain/keccak.ts";
import { MULTICALL3 } from "../chain/multicall.ts";
import { TOKENS } from "../config.ts";
import { cidOf } from "../lib/ipfs.ts";
import { hasWithdrawals, loadWithdrawals } from "../services/withdrawals.ts";
import {
  giftMessage,
  type Withdrawals,
  type WithdrawalsOverview,
} from "../../shared/withdrawals.ts";

const DONOR = wallet("0x" + "22".repeat(32));
const OTHER = "0x2222222222222222222222222222222222222222";
const TEAM = "0x3333333333333333333333333333333333333333";
const TX = "0x" + "ab".repeat(32);
const PAID_AT = 1_799_000_000;
/** A contract of its own per test: payments are remembered by contract. */
let contracts = 0;

const READS = parseAbi([
  "function deadline() view returns (uint64)",
  "function paused() view returns (bool)",
  "function isClaimed(uint256 id, uint256 index) view returns (bool)",
  "function swept(address safe, address token) view returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
]);

async function setup(type: "grant" | "rfp" = "grant") {
  const h = await harness({
    env: { RATE_LIMIT_MODE: "off", SUPPORT_URL: "https://relay.example.test" },
  });
  const contract = pad(toHex(0xd0_0000 + ++contracts), { size: 20 });
  const state = {
    deadline: h.clock.now + 30 * 86_400,
    paused: false,
    claimed: new Set<string>(),
    swept: false,
    allowance: 10n ** 24n,
    balance: 10n ** 24n,
    logs: [] as { topics: string[]; data: string; blockNumber: string; transactionHash: string }[],
    noLogs: false,
    down: false,
  };
  const pay = (id: number, index: number, to: string, byAdmin: boolean) => {
    state.claimed.add(`${id}:${index}`);
    state.logs.push({
      topics: [
        eventTopic("Claimed(uint256,uint256,address,address,uint256,bool)"),
        pad(toHex(id)),
        pad(DONOR.address.toLowerCase() as `0x${string}`),
      ],
      data: encodeAbiParameters(
        [{ type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "bool" }],
        [BigInt(index), to as `0x${string}`, 1n, byAdmin],
      ),
      blockNumber: "0x64",
      transactionHash: TX,
    });
  };
  const inner = h.deps.chain.rpc;
  const rpc = async (method: string, params: unknown[]): Promise<unknown> => {
    if (state.down) throw new Error("down");
    if (method === "eth_getLogs") {
      if (state.noLogs) throw new Error("range too large");
      return state.logs;
    }
    if (method === "eth_getBlockByNumber") return { timestamp: toHex(PAID_AT) };
    const p = params[0] as { to?: string; data?: `0x${string}` };
    if (method !== "eth_call" || p.to?.toLowerCase() !== MULTICALL3.toLowerCase()) {
      return await inner(method, params);
    }
    const { args: [calls] } = decodeFunctionData({ abi: multicall3Abi, data: p.data! }) as {
      args: readonly [readonly { callData: `0x${string}` }[]];
    };
    return encodeFunctionResult({
      abi: multicall3Abi,
      functionName: "aggregate3",
      result: calls.map(({ callData }) => {
        const { functionName, args } = decodeFunctionData({ abi: READS, data: callData });
        const result = {
          deadline: () => BigInt(state.deadline),
          paused: () => state.paused,
          isClaimed: () => state.claimed.has(`${args![0]}:${args![1]}`),
          swept: () => state.swept,
          allowance: () => state.allowance,
          balanceOf: () => state.balance,
        }[functionName]();
        return {
          success: true,
          returnData: encodeFunctionResult({ abi: READS, functionName, result } as never),
        };
      }),
    });
  };
  h.deps.chain = { ...h.deps.chain, rpc };
  const row = await h.db.initiatives.insert({
    title: "Alerts for all",
    status: "approved",
    type,
    recipientTeam: type === "grant" ? "Alerts core team" : "",
    safeAddress: SAFE_ADDR,
    goalUsd: 45_000,
  });
  await h.db.initiatives.update(row.id, { withdrawalsOpen: true });
  const leaf = (index: number, account: string, amount: string) => ({
    index,
    account,
    amount,
    proof: [pad("0x01")],
  });
  const tree = { slug: row.slug, safe: SAFE_ADDR };
  h.deps.withdrawals = {
    contract,
    block: 90,
    trees: [
      {
        ...tree,
        id: 0,
        token: TOKENS.USDC[0],
        symbol: "USDC",
        total: "288000000",
        wrapWei: "0",
        leaves: [leaf(0, OTHER, "1000000"), leaf(1, DONOR.address, "287000000")],
      },
      {
        ...tree,
        id: 1,
        token: TOKENS.WETH[0],
        symbol: "WETH",
        total: "90000000000000000",
        wrapWei: "90000000000000000",
        leaves: [leaf(0, DONOR.address, "90000000000000000")],
      },
    ],
  };
  const read = async (address = DONOR.address) =>
    await j(await h.req(`/api/withdrawals/${address}`)) as unknown as Withdrawals;
  const give = async (over: Record<string, unknown> = {}, sign = DONOR.sign) => {
    const w = await read();
    const item = w.items[0];
    const signedAt = (over.signedAt as number) ?? h.clock.now;
    const signature = await sign(giftMessage({
      ...item,
      account: DONOR.address,
      contract,
      signedAt,
      tokens: item.tokens.filter((t) => t.status === "open"),
    }));
    return await h.req("/api/withdrawals/gifts", {
      method: "POST",
      json: { slug: row.slug, address: DONOR.address, signedAt, signature, ...over },
    });
  };
  return { h, row, state, pay, read, give, contract };
}

const statuses = (w: Withdrawals) => w.items[0].tokens.map((t) => t.status);

Deno.test("withdrawals: nothing before the contract is deployed, and no chain read", async () => {
  const h = await harness();
  const out = await j(await h.req(`/api/withdrawals/${PLAIN}`));
  assertEquals(out, { contract: null, deadline: 0, paused: false, items: [] });
  assertEquals(h.script.calls, []);
  h.close();
});

Deno.test("withdrawals: a donor's leaves with proof and value; anyone else has none", async () => {
  const { h, read, state, contract } = await setup();
  const w = await read(DONOR.address.toLowerCase());
  assertEquals(w.contract, contract);
  assertEquals(w.deadline, state.deadline);
  const [item] = w.items;
  assertEquals([item.title, item.team, item.gift], ["Alerts for all", "Alerts core team", null]);
  assertEquals(item.tokens.map((t) => [t.id, t.index, t.symbol, t.usd, t.wrapped, t.ready]), [
    [0, 1, "USDC", 287, "none", true],
    [1, 0, "WETH", 180, "all", true],
  ]);
  assertEquals(item.tokens[0].proof, [pad("0x01")]);
  assertEquals((await read(TEAM)).items, []);
  assertEquals((await h.req("/api/withdrawals/0x12")).status, 404);
  h.close();
});

Deno.test("withdrawals: a Safe that approved or holds too little is not ready", async () => {
  const { h, read, state } = await setup();
  state.allowance = 287_000_000n;
  assertEquals((await read()).items[0].tokens.map((t) => t.ready), [true, false]);
  state.balance = 0n;
  assertEquals((await read()).items[0].tokens.map((t) => t.ready), [false, false]);
  h.close();
});

Deno.test("withdrawals: a paid leaf says who got it, and when", async () => {
  const { h, read, pay } = await setup();
  pay(0, 1, DONOR.address, false);
  pay(1, 0, TEAM, true);
  const w = await read();
  assertEquals(statuses(w), ["withdrawn", "moved"]);
  assertEquals(w.items[0].tokens[0].paid, {
    tx: TX,
    at: PAID_AT,
    to: DONOR.address.toLowerCase(),
    safe: false,
  });
  h.close();
});

Deno.test("withdrawals: without the logs a paid leaf is paid, and not said to be in the wallet", async () => {
  const { h, read, pay, state } = await setup();
  pay(0, 1, DONOR.address, false);
  state.noLogs = true;
  const w = await read();
  assertEquals(statuses(w), ["moved", "open"]);
  assertEquals(w.items[0].tokens[0].paid, null);
  h.close();
});

Deno.test("withdrawals: a wallet with nothing here costs no chain read of its own", async () => {
  const { h, read, state } = await setup();
  await read(TEAM);
  state.down = true;
  assertEquals((await read(OTHER.replace("22", "44"))).deadline, state.deadline);
  h.clock.now += 31;
  assertEquals((await h.req(`/api/withdrawals/${TEAM}`)).status, 503);
  h.close();
});

Deno.test("auth/me: hasWithdrawals from the trees and the admin's flag, with no chain read", async () => {
  const { h, state, pay, row } = await setup();
  const has = async (account: string) =>
    (await j(await h.req("/api/auth/me", { token: await h.mint(account) }))).hasWithdrawals;
  state.down = true;
  assertEquals(await has(DONOR.address), true);
  assertEquals(await has(TEAM), false);
  // Withdrawn ones are still listed.
  pay(0, 1, DONOR.address, false);
  assertEquals(await has(DONOR.address), true);
  await h.db.initiatives.update(row.id, { withdrawalsOpen: false });
  assertEquals(await has(DONOR.address), false);
  h.deps.withdrawals = null;
  assertEquals(await has(DONOR.address), false);
});

Deno.test("withdrawals: the chain down is a 503, never an empty list", async () => {
  const { h, state } = await setup();
  state.down = true;
  assertEquals((await h.req(`/api/withdrawals/${DONOR.address}`)).status, 503);
  h.close();
});

Deno.test("gift: the donor's signature is kept, and the team's payment shows as given", async () => {
  const { h, read, give, pay } = await setup();
  assertEquals((await give()).status, 200);
  const gift = (await read()).items[0].gift!;
  assertEquals(gift, {
    signedAt: h.clock.now,
    team: "Alerts core team",
    leaves: [{ id: 0, index: 1 }, { id: 1, index: 0 }],
  });
  // Still open until the team is paid.
  assertEquals(statuses(await read()), ["open", "open"]);
  pay(0, 1, TEAM, true);
  pay(1, 0, DONOR.address, false);
  assertEquals(statuses(await read()), ["given", "withdrawn"]);
  h.close();
});

Deno.test("gift: only the donor's own fresh signature over these leaves", async () => {
  const { h, read, give } = await setup();
  const stranger = wallet("0x" + "33".repeat(32));
  assertEquals((await give({}, stranger.sign)).status, 400);
  assertEquals((await give({ signedAt: h.clock.now - 8 * 86_400 })).status, 400);
  assertEquals((await give({ signedAt: h.clock.now + 3600 })).status, 400);
  assertEquals((await give({ slug: "nope" })).status, 404);
  assertEquals((await give({ address: TEAM })).status, 404);
  assertEquals((await give({}, (m) => DONOR.sign(m + " "))).status, 400);
  assertEquals((await read()).items[0].gift, null);
  h.close();
});

Deno.test("gift: an initiative with no team is given to TheDAO, with nothing to pay", async () => {
  const { h, read, give } = await setup("rfp");
  assertEquals((await read()).items[0].team, "");
  assertEquals((await give()).status, 200);
  assertEquals((await read()).items[0].gift?.team, "");
  assertEquals(statuses(await read()), ["open", "open"]);
  const token = await h.mint(ADMIN, true);
  const { initiatives: [x] } = await j(
    await h.req("/api/admin/withdrawals", { token }),
  ) as unknown as WithdrawalsOverview;
  assertEquals([x.tokens[0].given, x.tokens[0].kept], [
    { amount: "0", donors: 0 },
    { amount: "287000000", donors: 1 },
  ]);
  h.close();
});

Deno.test("gift: refused after the deadline, and once paid", async () => {
  const { h, give, pay, state } = await setup();
  state.deadline = h.clock.now;
  assertEquals((await give()).status, 409);
  state.deadline = h.clock.now + 60;
  pay(0, 1, DONOR.address, false);
  pay(1, 0, DONOR.address, false);
  assertEquals((await give()).status, 409);
  h.close();
});

Deno.test("gifts for the admins: what was signed and what is left to pay", async () => {
  const { h, give, pay } = await setup();
  await give();
  pay(0, 1, TEAM, true);
  assertEquals((await h.req("/api/admin/withdrawals")).status, 401);
  assertEquals((await h.req("/api/admin/withdrawals", { token: await h.mint(PLAIN) })).status, 403);
  const token = await h.mint(ADMIN, true);
  const { gifts, initiatives } = await j(
    await h.req("/api/admin/withdrawals", { token }),
  ) as unknown as WithdrawalsOverview & {
    gifts: { account: string; signature: string; tokens: { status: string }[] }[];
  };
  // The paid gift no longer counts; the other one is still owed, to the team.
  assertEquals(initiatives[0].tokens.map((t) => [t.symbol, t.owed, t.left, t.given]), [
    ["USDC", "1000000", 1, { amount: "0", donors: 0 }],
    ["WETH", "90000000000000000", 1, { amount: "90000000000000000", donors: 1 }],
  ]);
  assertEquals(gifts.length, 1);
  assertEquals(gifts[0].account, DONOR.address);
  assertEquals(gifts[0].tokens.map((t) => t.status), ["given", "open"]);
  h.close();
});

Deno.test("gift: one paid token without its log does not hide the rest", async () => {
  const { h, read, give, pay, state } = await setup();
  await give();
  pay(0, 1, DONOR.address, false);
  state.noLogs = true;
  assertEquals(statuses(await read()), ["moved", "open"]);
  h.close();
});

Deno.test("gifts for the admins: only what this contract can still pay as it was signed", async () => {
  const { h, give } = await setup();
  await give();
  const token = await h.mint(ADMIN, true);
  const get = async () =>
    await j(await h.req("/api/admin/withdrawals", { token })) as unknown as WithdrawalsOverview & {
      gifts: { tokens: { status: string }[] }[];
    };
  const leaf = h.deps.withdrawals!.trees![0].leaves.find((l) => l.index === 1)!;
  leaf.amount = "5";
  const changed = await get();
  assertEquals(changed.gifts[0].tokens.map((t) => t.status), ["gone", "open"]);
  assertEquals(changed.initiatives[0].tokens[0].given, { amount: "0", donors: 0 });
  const [gift] = await h.db.gifts.all();
  await h.db.gifts.set({ ...gift, contract: TEAM });
  const old = await get();
  assertEquals(old.gifts, []);
  assertEquals(old.initiatives[0].tokens[1].given.donors, 0);
  h.close();
});

Deno.test("an initiative being returned takes no donation and no pledge", async () => {
  const { h, row } = await setup();
  const page = async (h: Harness) => await j(await h.req(`/api/initiatives/${row.slug}`));
  const now = await page(h);
  assertEquals([now.returning, now.donationsEnabled], [true, false]);
  const board = await j(await h.req("/api/board")) as unknown as {
    cards: { returning?: boolean; donationsEnabled: boolean }[];
  };
  assertEquals(board.cards.map((c) => [c.returning, c.donationsEnabled]), [[true, false]]);
  const accept = await h.req("/api/donate/accept", {
    method: "POST",
    json: {
      slug: row.slug,
      initiativeId: row.id,
      chainId: 1,
      recipient: SAFE_ADDR,
      version: "x",
      agreed: true,
      method: "exchange",
    },
  });
  assertEquals(accept.status, 409);
  const pledge = await h.req("/api/support", {
    method: "POST",
    json: {
      category: "pledge",
      message: "We would like to fund this work.",
      initiativeId: row.id,
      pledgeAmount: "1000",
      pledgeOrg: "Acme",
      pledgeTelegram: "@alex",
      pledgeContact: "Jake",
      email: "alex@example.com",
    },
  });
  assertEquals(pledge.status, 400);
  assertEquals((await j(pledge)).error, "select an available initiative");
  await h.db.initiatives.update(row.id, { withdrawalsOpen: false });
  assertEquals((await page(h)).returning, false);
  h.close();
});

Deno.test("the trees belong to a Safe: an initiative with its slug but another Safe is not theirs", async () => {
  const { h, row, read, give } = await setup();
  await give();
  // The slug in the trees now names another initiative; the Safe's own one was renamed.
  for (const t of h.deps.withdrawals!.trees!) t.slug = "taken";
  await h.db.initiatives.insert({
    title: "Taken",
    status: "approved",
    type: "grant",
    recipientTeam: "Someone else",
    safeAddress: "0x" + "77".repeat(20),
  }, "taken");
  const taken = await j(await h.req("/api/initiatives/taken"));
  assertEquals(taken.returning, false);
  assertEquals((await j(await h.req(`/api/initiatives/${row.slug}`))).returning, true);
  const [item] = (await read()).items;
  assertEquals([item.slug, item.title, item.team, item.gift?.team], [
    row.slug,
    "Alerts for all",
    "Alerts core team",
    "Alerts core team",
  ]);
  h.close();
});

Deno.test("an admin opens withdrawals: the flag reaches the board, the page and the donor", async () => {
  const { h, row, read, state } = await setup();
  const token = await h.mint(ADMIN, true);
  const set = (open: unknown, id = row.id, t = token) =>
    h.req(`/api/admin/withdrawals/${id}`, { method: "POST", token: t, json: { open } });
  const shown = async () => {
    const board = await j(await h.req("/api/board")) as unknown as {
      cards: { returning?: boolean }[];
    };
    const page = await j(await h.req(`/api/initiatives/${row.slug}`));
    return [Boolean(board.cards[0].returning), page.returning, (await read()).items.length];
  };
  assertEquals(await shown(), [true, true, 1]);
  assertEquals((await set(false)).status, 200);
  // The cached board is dropped with the write.
  assertEquals(await shown(), [false, false, 0]);

  assertEquals((await set(true, row.id, await h.mint(PLAIN))).status, 403);
  assertEquals((await set("yes")).status, 400);
  assertEquals((await set(true, "nope")).status, 409);
  assertEquals((await set(false, "nope")).status, 404);
  // The Safe must be able to pay everyone: 288 USDC are owed.
  state.allowance = 287_999_999n;
  const short = await set(true);
  assertEquals(short.status, 409);
  assert(String((await j(short)).error).includes("USDC"));
  assertEquals(await shown(), [false, false, 0]);

  state.allowance = 10n ** 24n;
  state.claimed.add("0:0");
  const overview = await j(
    await h.req("/api/admin/withdrawals", { token }),
  ) as unknown as WithdrawalsOverview;
  assertEquals(overview.initiatives.map((x) => [x.slug, x.open]), [[row.slug, false]]);
  assertEquals(overview.initiatives[0].tokens[0], {
    symbol: "USDC",
    decimals: 6,
    owed: "287000000",
    left: 1,
    donors: 2,
    given: { amount: "0", donors: 0 },
    kept: { amount: "0", donors: 0 },
    ready: true,
    swept: false,
  });
  assertEquals((await set(true)).status, 200);
  assertEquals(await shown(), [true, true, 1]);
  state.swept = true;
  assertEquals((await set(true)).status, 409);
  state.swept = false;
  state.deadline = h.clock.now;
  assertEquals((await set(true)).status, 409);
  h.close();
});

Deno.test("loadWithdrawals: null with no deployment, then the contract and where its trees are", async () => {
  const dir = await Deno.makeTempDir();
  const root = new URL(`file://${dir}/`);
  assertEquals(loadWithdrawals(root), null);
  await Deno.mkdir(`${dir}/deployments`);
  const file = `${dir}/deployments/claims-mainnet.json`;
  const deployment = { address: SAFE_ADDR, block: "123", roles: {} };
  await Deno.writeTextFile(file, JSON.stringify(deployment));
  // Deployed, with no trees published yet: nothing to read.
  assertEquals(loadWithdrawals(root), {
    contract: SAFE_ADDR,
    block: 123,
    cid: undefined,
    trees: [],
  });
  await Deno.writeTextFile(file, JSON.stringify({ ...deployment, trees: "bafy" }));
  assertEquals(loadWithdrawals(root), {
    contract: SAFE_ADDR,
    block: 123,
    cid: "bafy",
    trees: null,
  });
  // The repo's own file reads too.
  assert(loadWithdrawals() === null || loadWithdrawals()!.contract.startsWith("0x"));
  await Deno.remove(dir, { recursive: true });
});

Deno.test("the trees come from IPFS once, checked against their CID; down is a 503", async () => {
  const { h, read } = await setup();
  const want = await read();
  const text = JSON.stringify(h.deps.withdrawals!.trees);
  h.deps.withdrawals = { ...h.deps.withdrawals!, cid: await cidOf(text), trees: null };
  const asked: string[] = [];
  let answer = () => new Response(text + " ");
  h.deps.fetch = ((url: string) => {
    asked.push(String(url));
    return Promise.resolve(answer());
  }) as typeof fetch;
  const get = () => h.req(`/api/withdrawals/${DONOR.address}`);
  // Another file than the CID's is no answer, from any gateway.
  assertEquals((await get()).status, 503);
  const gateways = asked.length;
  assert(gateways > 1);
  assert(asked[0].endsWith(`/ipfs/${h.deps.withdrawals!.cid}`));
  // It is not asked again at once, and signing in goes on without the link.
  answer = () => new Response(text);
  assertEquals((await get()).status, 503);
  assertEquals(await hasWithdrawals(h.deps, DONOR.address), false);
  assertEquals(asked.length, gateways);
  h.clock.now += 60;
  const [a, b] = await Promise.all([read(), read()]);
  assertEquals(a.items, want.items);
  assertEquals(b.items, want.items);
  assertEquals(await hasWithdrawals(h.deps, DONOR.address), true);
  assertEquals(asked.length, gateways + 1);
  h.close();
});
