/** Donor withdrawals: what each wallet can take back from the claims contract
 * (vote/contracts/DonorClaims.sol), and what it gave to the team instead. The
 * contract's address and the trees' CID come with the code
 * (vote/deployments/claims-mainnet.json), and the trees from IPFS: an initiative is here once
 * its tree is on-chain and published (`deno task claims-deploy --publish`). Donors see it once an admin opens it, a flag on
 * the initiative (`withdrawalsOpen`) that the board's cards carry too. Whether a leaf is
 * paid is read from the chain. */
import { decodeFunctionResult, encodeFunctionData, type Hex, parseAbi } from "viem";
import { IPFS_GATEWAYS, TOKENS } from "../config.ts";
import { addrEq, addressTopic } from "../chain/address.ts";
import { eventTopic } from "../chain/keccak.ts";
import { multicall } from "../chain/multicall.ts";
import { HttpError } from "../lib/errors.ts";
import { readIpfs } from "../lib/ipfs.ts";
import type { Deps } from "../middleware/context.ts";
import { rootPathJson } from "../lib/json.ts";
import {
  type Gift,
  type LeafRef,
  sameLeaf,
  type Withdrawal,
  type Withdrawals,
  type WithdrawalsOverview,
  type WithdrawalToken,
} from "../../shared/withdrawals.ts";

/** A tree file (scripts/claim-trees.ts), the parts read here. */
export interface ClaimTree {
  slug: string;
  safe: string;
  token: string;
  symbol: string;
  id: number;
  total: string;
  wrapWei: string;
  leaves: { index: number; account: string; amount: string; proof: string[] }[];
}

export interface WithdrawalsData {
  contract: Hex;
  /** The block it was deployed in: its logs start there. */
  block: number;
  /** Where the trees are on IPFS. */
  cid?: string;
  /** Null until the first request that needs them has read them. */
  trees: ClaimTree[] | null;
}

const ROOT = new URL("../../vote/", import.meta.url);

/** The deployed contract, its trees still to be read, or null while there is none. */
export function loadWithdrawals(root = ROOT): WithdrawalsData | null {
  let deployment: { address: string; block: string; trees?: string };
  try {
    deployment = JSON.parse(
      Deno.readTextFileSync(new URL("deployments/claims-mainnet.json", root)),
    );
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
  const cid = deployment.trees;
  return {
    contract: deployment.address as Hex,
    block: Number(deployment.block),
    cid,
    trees: cid ? null : [],
  };
}

type Loaded = WithdrawalsData & { trees: ClaimTree[] };
/** After IPFS failed, requests fail at once for a while instead of each waiting for it. */
const RETRY_SECS = 30;
const reading = new WeakMap<WithdrawalsData, Promise<ClaimTree[]>>();
const failedAt = new WeakMap<WithdrawalsData, number>();

/** The contract with its trees, read once per process; 503 while IPFS can't be read. */
async function loaded(deps: Deps): Promise<Loaded | null> {
  const data = deps.withdrawals;
  if (!data) return null;
  if (!data.trees) {
    if (Math.abs(deps.now() - (failedAt.get(data) ?? -Infinity)) < RETRY_SECS) {
      throw new HttpError(503, NO_TREES);
    }
    let job = reading.get(data);
    if (!job) {
      job = readIpfs(
        data.cid!,
        [...new Set([deps.config.pinataGateway, ...IPFS_GATEWAYS])],
        deps.fetch,
      ).then((text) => JSON.parse(text) as ClaimTree[]).finally(() => reading.delete(data));
      reading.set(data, job);
    }
    try {
      data.trees = await job;
    } catch (e) {
      failedAt.set(data, deps.now());
      deps.log(`withdrawals: trees: ${String(e)}`);
      throw new HttpError(503, NO_TREES);
    }
  }
  return data as Loaded;
}

const ABI = parseAbi([
  "function deadline() view returns (uint64)",
  "function paused() view returns (bool)",
  "function isClaimed(uint256 id, uint256 index) view returns (bool)",
  "function swept(address safe, address token) view returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
]);
const CLAIMED_TOPIC = eventTopic("Claimed(uint256,uint256,address,address,uint256,bool)");
const UNAVAILABLE = "Withdrawals can't be read from Ethereum right now. Try again in a moment.";
const NO_TREES = "Withdrawals can't be read right now. Try again in a moment.";

type Paid = { tx: string; at: number; to: string; byAdmin: boolean };
/** Payments found in the logs, by contract and leaf: one never changes. */
const payments = new Map<string, Paid>();
const paidKey = (contract: string, id: number, index: number) =>
  `${contract.toLowerCase()}:${id}:${index}`;

const word = (data: string, i: number) => data.slice(2 + 64 * i, 2 + 64 * (i + 1));

/** Reads the wallet's payments into `payments`. A node may refuse the range: then they stay
 * unknown, and the next read asks again. */
async function readPayments(deps: Deps, data: WithdrawalsData, account: string): Promise<void> {
  const logs = await deps.chain.rpc("eth_getLogs", [{
    address: data.contract,
    fromBlock: "0x" + data.block.toString(16),
    toBlock: "latest",
    topics: [CLAIMED_TOPIC, null, addressTopic(account)],
  }]) as { topics: string[]; data: string; blockNumber: string; transactionHash: string }[];
  await Promise.all(logs.map(async (l) => {
    const key = paidKey(data.contract, Number(BigInt(l.topics[1])), Number("0x" + word(l.data, 0)));
    if (payments.has(key)) return;
    const block = await deps.chain.rpc("eth_getBlockByNumber", [l.blockNumber, false]) as {
      timestamp: string;
    };
    payments.set(key, {
      tx: l.transactionHash,
      at: Number(block.timestamp),
      to: "0x" + word(l.data, 1).slice(-40),
      byAdmin: BigInt("0x" + word(l.data, 3)) === 1n,
    });
  }));
}

const call = (target: string, functionName: string, args: unknown[] = []) => ({
  target: target as Hex,
  callData: encodeFunctionData({ abi: ABI, functionName, args } as never),
});

/** Reads them in one multicall; 503 when the chain cannot be read. */
async function readAll(deps: Deps, calls: [string, ReturnType<typeof call>][]): Promise<unknown[]> {
  try {
    const out = await multicall(deps.chain.rpc, calls.map(([, c]) => c));
    return out.map((r, i) => {
      if (!r.ok) throw new Error(`${calls[i][0]} reverted`);
      return decodeFunctionResult(
        { abi: ABI, functionName: calls[i][0], data: r.data } as never,
      ) as unknown;
    });
  } catch (e) {
    deps.log(`withdrawals: ${String(e)}`);
    throw new HttpError(503, UNAVAILABLE);
  }
}

/** The deadline and the pause, kept a moment for the visitors with no donation to take
 * back. */
const WINDOW_SECS = 30;
let lastWindow: { contract: string; at: number; deadline: number; paused: boolean } | null = null;

/** Whether `account` has donations to take back, or taken back already, in the initiatives
 * an admin opened. /api/auth/me says it for the account menu's link, so it costs no chain
 * read, and no database read but for the donors. Signing in never fails for it. */
export async function hasWithdrawals(deps: Deps, account: string): Promise<boolean> {
  const data = await loaded(deps).catch(() => null);
  const safes = new Set(
    data?.trees
      .filter((t) => t.leaves.some((l) => addrEq(l.account, account)))
      .map((t) => t.safe),
  );
  const rows = await Promise.all([...safes].map((safe) => deps.db.initiatives.bySafe(safe)));
  return rows.some((r) => r?.withdrawalsOpen);
}

/** What `account` (or nobody yet) can withdraw, from the initiatives an admin opened; `all`
 * for the admins, the others too. */
export async function withdrawalsOf(
  deps: Deps,
  account: string | null,
  all = false,
): Promise<Withdrawals> {
  const data = await loaded(deps);
  if (!data?.trees.length) return { contract: null, deadline: 0, paused: false, items: [] };
  const leaves = account
    ? data.trees.flatMap((tree) =>
      tree.leaves.filter((l) => addrEq(l.account, account)).map((leaf) => ({ tree, leaf }))
    )
    : [];
  // By the Safe: an archived initiative's slug can go to another one.
  const rows = new Map(
    await Promise.all(
      [...new Set(leaves.map((m) => m.tree.safe))].map(async (safe) =>
        [safe, await deps.db.initiatives.bySafe(safe)] as const
      ),
    ),
  );
  const mine = leaves.filter((m) => all || rows.get(m.tree.safe)?.withdrawalsOpen);
  const kept = lastWindow;
  if (
    !mine.length && kept?.contract === data.contract &&
    Math.abs(deps.now() - kept.at) < WINDOW_SECS
  ) return { contract: data.contract, deadline: kept.deadline, paused: kept.paused, items: [] };
  const calls = [
    ["deadline", call(data.contract, "deadline")],
    ["paused", call(data.contract, "paused")],
    ...mine.flatMap(({ tree, leaf }) => [
      ["isClaimed", call(data.contract, "isClaimed", [BigInt(tree.id), BigInt(leaf.index)])],
      ["swept", call(data.contract, "swept", [tree.safe, tree.token])],
      ["allowance", call(tree.token, "allowance", [tree.safe, data.contract])],
      ["balanceOf", call(tree.token, "balanceOf", [tree.safe])],
    ]),
  ] as [string, ReturnType<typeof call>][];
  const [read, gifts] = await Promise.all([
    readAll(deps, calls),
    account && mine.length ? deps.db.gifts.of(account) : [],
  ]);
  const deadline = Number(read[0] as bigint), paused = read[1] as boolean;
  lastWindow = { contract: data.contract, at: deps.now(), deadline, paused };
  const at = (i: number) => {
    const [claimed, swept, allowance, balance] = read.slice(2 + 4 * i, 6 + 4 * i);
    return {
      claimed: claimed as boolean,
      swept: swept as boolean,
      funds: (allowance as bigint) < (balance as bigint) ? allowance as bigint : balance as bigint,
    };
  };
  const unknown = (m: typeof mine[number], i: number) =>
    at(i).claimed && !payments.has(paidKey(data.contract, m.tree.id, m.leaf.index));
  if (mine.some(unknown)) {
    await readPayments(deps, data, account!).catch((e) =>
      deps.log(`withdrawals: payments: ${String(e)}`)
    );
  }
  const rates = new Map(
    await Promise.all(
      [...new Set(mine.map((m) => m.tree.symbol))].map(async (s) =>
        [s, await deps.chain.usdRate(s).catch(() => null)] as const
      ),
    ),
  );
  // Known by its leaves: the initiative's slug may have changed since it was signed.
  const giftOf = (ref: LeafRef): Gift | undefined =>
    gifts.find((g) => addrEq(g.contract, data.contract) && g.tokens.some((t) => sameLeaf(t, ref)));

  const items = new Map<string, Withdrawal>();
  for (const [i, { tree, leaf }] of mine.entries()) {
    const ref = { id: tree.id, index: leaf.index };
    const chain = at(i);
    const paid = chain.claimed ? payments.get(paidKey(data.contract, ref.id, ref.index)) : null;
    const gift = giftOf(ref);
    const status: WithdrawalToken["status"] = chain.claimed
      // Without its log it is paid, but not known to whom.
      ? !paid
        ? "moved"
        : !paid.byAdmin || addrEq(paid.to, account!)
        ? "withdrawn"
        : gift
        ? "given"
        : "moved"
      : chain.swept
      ? "swept"
      : "open";
    const decimals = TOKENS[tree.symbol][1];
    const rate = rates.get(tree.symbol) ?? null;
    const safe = tree.safe.toLowerCase();
    let item = items.get(safe);
    if (!item) {
      const row = rows.get(tree.safe);
      items.set(
        safe,
        item = {
          slug: row?.slug ?? tree.slug,
          ...rootPathJson(row ?? {}),
          title: row?.title ?? tree.slug,
          team: row?.type === "grant" ? row.recipientTeam ?? "" : "",
          tokens: [],
          gift: null,
        },
      );
    }
    if (gift) {
      item.gift ??= {
        signedAt: gift.signedAt,
        team: gift.team,
        leaves: gift.tokens.map(({ id, index }) => ({ id, index })),
      };
    }
    item.tokens.push({
      ...ref,
      symbol: tree.symbol,
      decimals,
      amount: leaf.amount,
      proof: leaf.proof as Hex[],
      usd: rate === null ? null : Number(leaf.amount) / 10 ** decimals * rate,
      status,
      ready: chain.funds >= BigInt(leaf.amount),
      wrapped: tree.wrapWei === "0" ? "none" : tree.wrapWei === tree.total ? "all" : "some",
      paid: paid
        ? { tx: paid.tx, at: paid.at, to: paid.to, safe: addrEq(paid.to, tree.safe) }
        : null,
    });
  }
  return {
    contract: data.contract,
    deadline,
    paused,
    items: [...items.values()],
  };
}

/** Each initiative with trees on-chain, for Admin → Donor withdrawals: whether it is open,
 * and whether its Safe can pay all that is still owed. `gifts`: what donors gave to teams,
 * to say how much of it goes there. */
export async function withdrawalsOverview(
  deps: Deps,
  gifts: Gift[] = [],
): Promise<WithdrawalsOverview> {
  const data = await loaded(deps);
  if (!data?.trees.length) return { contract: null, deadline: 0, paused: false, initiatives: [] };
  const calls = [
    ["deadline", call(data.contract, "deadline")],
    ["paused", call(data.contract, "paused")],
    ...data.trees.flatMap((t) => [
      ["allowance", call(t.token, "allowance", [t.safe, data.contract])],
      ["balanceOf", call(t.token, "balanceOf", [t.safe])],
      ["swept", call(data.contract, "swept", [t.safe, t.token])],
      ...t.leaves.map((l) => [
        "isClaimed",
        call(data.contract, "isClaimed", [BigInt(t.id), BigInt(l.index)]),
      ]),
    ]),
  ] as [string, ReturnType<typeof call>][];
  const read = await readAll(deps, calls);
  let at = 2;
  // A gift counts while its leaf is as it was signed, in this contract: an index can be
  // moved to another wallet, which signed nothing.
  const key = (id: number, l: { index: number; amount: string }, account: string) =>
    `${id}:${l.index}:${l.amount}:${account.toLowerCase()}`;
  const signed = new Map(
    gifts.filter((g) => addrEq(g.contract, data.contract))
      .flatMap((g) => g.tokens.map((x) => [key(x.id, x, g.account), g.team] as const)),
  );
  const bySafe = new Map<string, WithdrawalsOverview["initiatives"][number]>();
  for (const t of data.trees) {
    const [allowance, balance] = read.slice(at, at + 2) as bigint[];
    const swept = read[at + 2] as boolean;
    const claimed = read.slice(at + 3, at + 3 + t.leaves.length) as boolean[];
    at += 3 + t.leaves.length;
    const safe = t.safe.toLowerCase();
    let item = bySafe.get(safe);
    if (!item) {
      const row = await deps.db.initiatives.bySafe(t.safe);
      if (!row) continue;
      item = {
        id: row.id,
        slug: row.slug,
        ...rootPathJson(row),
        title: row.title,
        open: Boolean(row.withdrawalsOpen),
        tokens: [],
      };
      bySafe.set(safe, item);
    }
    const unpaid = t.leaves.filter((_, i) => !claimed[i]);
    const teamOf = (l: typeof unpaid[number]) => signed.get(key(t.id, l, l.account));
    const given = unpaid.filter((l) => teamOf(l));
    const kept = unpaid.filter((l) => teamOf(l) === "");
    const sum = (leaves: typeof unpaid) => leaves.reduce((n, l) => n + BigInt(l.amount), 0n);
    const owed = sum(unpaid);
    item.tokens.push({
      symbol: t.symbol,
      decimals: TOKENS[t.symbol][1],
      owed: owed.toString(),
      left: unpaid.length,
      donors: t.leaves.length,
      given: { amount: sum(given).toString(), donors: given.length },
      kept: { amount: sum(kept).toString(), donors: kept.length },
      ready: !swept && allowance >= owed && balance >= owed,
      swept,
    });
  }
  return {
    contract: data.contract,
    deadline: Number(read[0] as bigint),
    paused: read[1] as boolean,
    initiatives: [...bySafe.values()].sort((a, b) => a.title.localeCompare(b.title)),
  };
}
