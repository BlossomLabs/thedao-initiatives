/** What the chain says about one block of the round, named by its hash: a node that lacks
 * the block or has reorganised it away fails instead of answering empty. */
import {
  createPublicClient,
  getAddress,
  type Hex,
  parseAbiItem,
  type PublicClient,
  type Transport,
  zeroAddress,
} from "viem";
import { SIGNED_BALLOTS_ABI } from "../../shared/vote/abi.ts";
import { MAINNET_CHAIN_ID, voteChain, type VoteManifest } from "../../shared/vote/manifest.ts";
import { decodeHexInt } from "../chain/abi.ts";
import { createPricer } from "../chain/price.ts";
import type { Rpc } from "../chain/rpc.ts";
import {
  EXECUTED_TOPICS,
  ownSwap,
  SAFE_RECEIVED_TOPIC,
  verifyDonationTx,
} from "../chain/verify.ts";
import { TOKENS } from "../config.ts";
import { ERC20_TRANSFER, logFilters, NATIVE, voteTransport } from "./vote-chain.ts";
import { multicallAtHash, ROUND_EVENTS, type RoundLog, toRoundLog } from "./vote-pinned.ts";

/** A log about money in or out of an initiative's account:
 * - `token`: an ERC-20 Transfer of `asset`, to or from it;
 * - `eth`: ETH it received (SafeReceived); `asset` is the zero address;
 * - `wrap`: WETH's Deposit for it (`from` and `to` are the account);
 * - `run`: a transaction its Safe ran, which may have sent ETH (it leaves no log). */
export type Transfer = {
  kind: "token" | "eth" | "wrap" | "run";
  asset: Hex;
  from: Hex;
  to: Hex;
  value: bigint;
  tx: Hex;
  logIndex: number;
};
/** A project on the contract at a block: its configuration, and what it was given and
 * pledged. Its ask is the goal less that, never below zero. */
export type ProjectConfig = { account: Hex; goalUsd: bigint; totalUsd: bigint };
export type PledgeRecord = { project: number; currency: number; amount: bigint };

/** One block of the round's chain, named by its hash. */
export interface BlockSource {
  /** The round contract's logs. */
  roundLogs(hash: Hex): Promise<RoundLog[]>;
  /** The moves of the initiatives' accounts: those before the block and those after it. */
  transfers(hash: Hex): Promise<Transfer[]>;
  /** Each project's last configuration and support before the block, and those after it. */
  configs(hash: Hex): Promise<{ before: ProjectConfig[]; after: ProjectConfig[] }>;
  /** What each pledge was before the block (null: never set). */
  pledgesBefore(hash: Hex, ids: Hex[]): Promise<(PledgeRecord | null)[]>;
  /** What the round counts an amount of a currency as, at the block. */
  quoteUsd(hash: Hex, currency: number, amount: bigint): Promise<bigint>;
  /** Whether the account swapped its own money in the block's transaction. Throws while the
   * node can't say. */
  isSwap(hash: Hex, tx: Hex, account: Hex): Promise<boolean>;
}

/** The currencies the round counts, with their ids. */
export const enabled = (m: VoteManifest) =>
  (m.currencies ?? []).map((c, id) => ({ ...c, id })).slice(1).filter((c) => !c.disabled);
/** WETH, where the site knows it: on mainnet. */
export const wethOf = (m: VoteManifest) =>
  m.chainId === MAINNET_CHAIN_ID ? TOKENS.WETH[0] as Hex : undefined;

const WETH_DEPOSIT = parseAbiItem("event Deposit(address indexed dst, uint256 wad)");

/** The round's blocks read from an RPC (an archive node, for past blocks). `node`: its URL
 * or transport; `rpc`: the same chain's, for the donation feed's test for a swap. */
export function createBlockSource(
  m: VoteManifest,
  node: string | Transport,
  rpc: Rpc,
): BlockSource {
  const transport = typeof node === "string" ? voteTransport(node) : node;
  const pub = createPublicClient({ chain: voteChain(m), transport }) as PublicClient;
  const usdRate = createPricer(rpc, () => Math.floor(Date.now() / 1000));
  const contract = { address: m.contract, abi: SIGNED_BALLOTS_ABI } as const;
  const weth = wethOf(m);

  const parentOf = async (hash: Hex) => (await pub.getBlock({ blockHash: hash })).parentHash;
  const configsAt = async (hash: Hex): Promise<ProjectConfig[]> => {
    const [count, ...rest] = await multicallAtHash(pub, hash, [
      { ...contract, functionName: "initiativeCount" },
      ...m.slugs.map((_, i) => ({ ...contract, functionName: "initiative", args: [BigInt(i)] })),
      ...m.slugs.map((_, i) => ({
        ...contract,
        functionName: "initiativeUsd",
        args: [BigInt(i)],
      })),
    ]);
    if (count.status !== "success") throw count.error;
    const n = Number(count.result as bigint);
    if (n > m.slugs.length) {
      throw new Error(
        `vote manifest: the contract has ${n} projects, the manifest ${m.slugs.length}`,
      );
    }
    // A project past the count isn't on the contract yet at this block.
    return Array.from({ length: n }, (_, i) => {
      const [config, support] = [rest[i], rest[m.slugs.length + i]];
      if (config.status !== "success") throw config.error;
      if (support.status !== "success") throw support.error;
      const { account, goalUsd } = config.result as ProjectConfig;
      return { account, goalUsd, totalUsd: (support.result as readonly bigint[])[2] };
    });
  };
  /** The last block's, for `transfers` and `configs` of one block. */
  let read: { hash: Hex; configs: ReturnType<BlockSource["configs"]> } | undefined;
  const configs: BlockSource["configs"] = (hash) => {
    if (read?.hash === hash) return read.configs;
    const got = (async () => {
      const [before, after] = await Promise.all([
        parentOf(hash).then(configsAt),
        configsAt(hash),
      ]);
      return { before, after };
    })();
    read = { hash, configs: got };
    got.catch(() => {
      if (read?.configs === got) read = undefined;
    });
    return got;
  };

  return {
    configs,
    async roundLogs(hash) {
      const logs = await pub.getLogs({
        address: m.contract,
        events: ROUND_EVENTS,
        blockHash: hash,
      });
      return logs.map(toRoundLog);
    },
    async transfers(hash) {
      const { before, after } = await configs(hash);
      const accounts = [...new Set([...before, ...after].map((x) => getAddress(x.account)))];
      if (!accounts.length) return [];
      const tokens = [
        ...new Set([
          ...enabled(m).filter((c) => !NATIVE.test(c.asset)).map((c) => getAddress(c.asset)),
          ...(m.chainId === MAINNET_CHAIN_ID
            ? Object.values(TOKENS).map(([a]) => getAddress(a))
            : []),
        ]),
      ];
      // Every filter in the same tick: one HTTP request (voteTransport batches).
      const [sent, wrapped, emitted] = await Promise.all([
        Promise.all(
          logFilters(tokens).flatMap((address) =>
            (["from", "to"] as const).map((side) =>
              pub.getLogs({
                address,
                event: ERC20_TRANSFER,
                args: { [side]: accounts },
                strict: true,
                blockHash: hash,
              })
            )
          ),
        ),
        weth
          ? pub.getLogs({
            address: weth,
            event: WETH_DEPOSIT,
            args: { dst: accounts },
            strict: true,
            blockHash: hash,
          })
          : [],
        Promise.all(
          logFilters(accounts).map((address) => pub.getLogs({ address, blockHash: hash })),
        ),
      ]);
      const at = (l: { transactionHash: Hex; logIndex: number }) => ({
        tx: l.transactionHash,
        logIndex: l.logIndex,
      });
      const out = new Map<number, Transfer>();
      const add = (t: Transfer) => out.set(t.logIndex, t);
      // As a real token or Safe logs it: the indexed fields, and one word of data.
      const formed = (l: { topics: readonly unknown[]; data: Hex }, topics: number) =>
        l.topics.length === topics && l.data.length === 66;
      for (const l of sent.flat()) {
        if (!formed(l, 3)) continue;
        const { from, to, value } = l.args;
        add({ kind: "token", asset: getAddress(l.address), from, to, value, ...at(l) });
      }
      for (const l of wrapped) {
        const { dst, wad } = l.args;
        add({
          kind: "wrap",
          asset: getAddress(l.address),
          from: dst,
          to: dst,
          value: wad,
          ...at(l),
        });
      }
      for (const l of emitted.flat()) {
        const account = getAddress(l.address);
        const [topic, sender] = l.topics as Hex[];
        const eth = { asset: zeroAddress, to: account, ...at(l) };
        if (topic === SAFE_RECEIVED_TOPIC) {
          if (!formed(l, 2)) continue;
          const from = getAddress(`0x${sender.slice(-40)}`);
          add({ kind: "eth", from, value: decodeHexInt(l.data), ...eth });
        } else if (EXECUTED_TOPICS.has(topic)) {
          add({ kind: "run", from: account, value: 0n, ...eth });
        }
      }
      return [...out.values()].sort((a, b) => a.logIndex - b.logIndex);
    },
    async pledgesBefore(hash, ids) {
      const got = await multicallAtHash(
        pub,
        await parentOf(hash),
        ids.map((id) => ({ ...contract, functionName: "pledges", args: [id] })),
      );
      return got.map((x) => {
        if (x.status !== "success") throw x.error;
        const [project, currency, amount, exists] = x.result as [bigint, bigint, bigint, boolean];
        return exists ? { project: Number(project), currency: Number(currency), amount } : null;
      });
    },
    async quoteUsd(hash, currency, amount) {
      const [x] = await multicallAtHash(pub, hash, [
        { ...contract, functionName: "quoteUsd", args: [BigInt(currency), amount] },
      ]);
      if (x.status !== "success") throw x.error;
      return x.result as bigint;
    },
    async isSwap(hash, tx, account) {
      // The receipt that is judged is the one checked here: the block's own, whose logs
      // were read. A node that gives none, or another block's, is behind or reorganised.
      const here: Rpc = async (method, params) => {
        const got = await rpc(method, params);
        if (method === "eth_getTransactionReceipt") {
          const receipt = got as { blockHash?: string; status?: string } | null;
          if (!receipt) throw new Error(`no receipt yet for ${tx}`);
          if (receipt.blockHash?.toLowerCase() !== hash.toLowerCase()) {
            throw new Error(`the receipt of ${tx} is of another block`);
          }
          if (receipt.status !== "0x1") throw new Error(`${tx} is reverted on this node`);
        }
        return got;
      };
      if (m.chainId === MAINNET_CHAIN_ID) {
        const v = await verifyDonationTx(here, usdRate, tx, account, TOKENS, {
          minConfirmations: 1,
        });
        if (v.pending) throw new Error(`can't tell a swap yet: ${v.detail}`);
        return v.ownMoney === true;
      }
      const receipt = await here("eth_getTransactionReceipt", [tx]);
      const sold = await ownSwap(
        here,
        tx,
        receipt as Parameters<typeof ownSwap>[2],
        account,
      );
      if (sold === null) throw new Error("can't tell a swap yet");
      return sold !== false;
    },
  };
}
