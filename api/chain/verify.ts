import { decodeEventLog, decodeFunctionData, type Hex, parseAbi } from "viem";
import {
  COW_SETTLEMENT,
  MIN_CONFIRMATIONS,
  MIN_ETH_DONATION,
  MIN_TOKEN_DONATION,
  NATIVE_ETH,
  TOKENS,
} from "../config.ts";
import { addressTopic, toChecksum } from "./address.ts";
import { decodeHexInt } from "./abi.ts";
import { eventTopic } from "./keccak.ts";
import { getBlockNumber, type Rpc } from "./rpc.ts";
import type { UsdRate } from "./price.ts";
import { PRICE_UNAVAILABLE_DETAIL } from "../lib/donation-detail.ts";
import type { Swap } from "../../shared/swaps.ts";

export const TRANSFER_TOPIC = eventTopic("Transfer(address,address,uint256)");
/** Safe v1.3+ `receive()`: emitted by the Safe itself for every ETH it takes in,
 * a contract's internal send included. `sender` is indexed, `value` is data. */
export const SAFE_RECEIVED_TOPIC = eventTopic("SafeReceived(address,uint256)");
/** CoW's settlement: the order's owner, its first topic, sold one token for another. */
const COW_TRADE_TOPIC = eventTopic("Trade(address,address,address,uint256,uint256,uint256,bytes)");
/** A Safe ran a transaction of its own, or a module's. */
export const EXECUTED_TOPICS = new Set([
  eventTopic("ExecutionSuccess(bytes32,uint256)"),
  eventTopic("ExecutionFromModuleSuccess(address)"),
]);
const WETH_WITHDRAWAL_TOPIC = eventTopic("Withdrawal(address,uint256)");
/** `execTransaction`, the only call that runs a Safe from outside. */
const EXEC_SELECTOR = "0x6a761202";
const COW_TRADE_ABI = parseAbi([
  "event Trade(address indexed owner, address sellToken, address buyToken, uint256 sellAmount, uint256 buyAmount, uint256 feeAmount, bytes orderUid)",
]);
const EXEC_ABI = parseAbi([
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
  "function multiSend(bytes transactions)",
]);

export interface Verification {
  /** Matching metadata is only provided by RPC verification, never indexer fallback. */
  blockNumber?: number;
  singleTransfer?: boolean;
  /** A successful, confirmed transaction with no direct donation; the indexer
   * may identify internal ETH. Explicit rejections never permit fallback. */
  allowIndexerEth?: boolean;
  found: boolean;
  pending: boolean;
  ok: boolean;
  tokenSymbol: string;
  tokenAddress: string;
  amountRaw: string;
  amount: number;
  amountUsd: number;
  donor: string;
  detail: string;
  /** The initiative swapped its own money: not a donation (`ok` is false), and the token
   * and amounts above are what came in. */
  swap?: Swap;
  /** The initiative sold its own money in it, whether or not what came in is creditable. */
  ownMoney?: true;
  /** The other tokens (and ETH) this transaction donated, one entry each, when `ok`. */
  more?: Credit[];
}

/** One token's donation in a transaction. */
export type Credit = Pick<
  Verification,
  "tokenSymbol" | "tokenAddress" | "amountRaw" | "amount" | "amountUsd" | "donor" | "detail"
>;

export interface VerifyOptions {
  minConfirmations?: number;
  nativeEth?: boolean;
  minEth?: number;
  /** Server-side batch context: reuse one head for confirmation checks. */
  getBlockNumber?: () => Promise<number>;
}

interface Log {
  address?: string;
  topics?: string[];
  data?: string;
}

/** The ETH a Safe's `execTransaction` sends to other addresses: its call's value, or the
 * values in its MultiSend. Null when the input is anything else. */
function ethSentBy(input: string, safe: string): bigint | null {
  const away = (to: string, value: bigint) => to.toLowerCase() === safe.toLowerCase() ? 0n : value;
  try {
    const call = decodeFunctionData({ abi: EXEC_ABI, data: input as Hex });
    if (call.functionName !== "execTransaction") return null;
    const [to, value, data, operation] = call.args;
    if (operation === 0) return away(to, value);
    const inner = decodeFunctionData({ abi: EXEC_ABI, data });
    if (inner.functionName !== "multiSend") return null;
    // Packed: operation (1 byte), to (20), value (32), data length (32), data.
    const packed = inner.args[0].slice(2);
    let sent = 0n;
    let at = 0;
    for (; at + 170 <= packed.length;) {
      const value = BigInt("0x" + packed.slice(at + 42, at + 106));
      const size = Number(BigInt("0x" + packed.slice(at + 106, at + 170)));
      // A delegatecall can send anything.
      if (packed.slice(at, at + 2) !== "00") return null;
      sent += away("0x" + packed.slice(at + 2, at + 42), value);
      at += 170 + 2 * size;
    }
    return at === packed.length ? sent : null;
  } catch {
    return null;
  }
}

export type Sold = Omit<Swap, "block">;
/** One sum when a single token was sold; unknown when several were. */
function soldOf(sales: { token: string; raw: bigint }[]): Sold {
  const [first] = sales;
  return first && sales.every((x) => x.token === first.token)
    ? { soldToken: first.token, soldRaw: sales.reduce((n, x) => n + x.raw, 0n).toString() }
    : { soldToken: "", soldRaw: "" };
}

/** What `safe`'s CoW orders sold, from their Trade logs; one order's expiry too (the
 * last four bytes of its id), which tells a TWAP's parts. */
function cowSale(trades: Log[]): Sold {
  try {
    const orders = trades.map((l) =>
      decodeEventLog({
        abi: COW_TRADE_ABI,
        data: l.data as Hex,
        topics: l.topics as [Hex, ...Hex[]],
      }).args
    );
    const sold = soldOf(
      orders.map((o) => ({ token: o.sellToken.toLowerCase(), raw: o.sellAmount })),
    );
    return orders.length === 1
      ? { ...sold, validTo: Number("0x" + orders[0].orderUid.slice(-8)) }
      : sold;
  } catch {
    return { soldToken: "", soldRaw: "" };
  }
}

/**
 * What `safe` sold when it swapped its own money in this transaction (a CoW order or TWAP
 * part, a swap through a router, unwrapping WETH), or false: what arrives in a swap is
 * not a donation. Money out counts only in a transaction the Safe ran, logged before its
 * execution ended. Whoever wraps a signed Safe transaction can add logs of their own, so
 * then only known tokens' transfers count; called directly, any token's do. ETH out leaves
 * no log: it is read from the Safe's own call, or, when that can't be read (a relayer, a
 * module), from its balance around the block. A claim it ran that sends nothing out is
 * not a swap. Null: the node can't answer yet.
 */
export async function ownSwap(
  rpc: Rpc,
  txHash: string,
  receipt: { blockNumber?: string; logs?: Log[] },
  safe: string,
): Promise<Sold | false | null> {
  const logs = receipt.logs ?? [];
  const self = addressTopic(safe);
  const settlement = COW_SETTLEMENT.toLowerCase();
  const weth = TOKENS.WETH[0].toLowerCase();
  const known = new Set(Object.values(TOKENS).map(([a]) => a.toLowerCase()));
  const address = (log: Log) => (log.address ?? "").toLowerCase();
  const topic = (log: Log, i: number) => (log.topics?.[i] ?? "").toLowerCase();
  const trades = logs.filter((l) =>
    address(l) === settlement && topic(l, 0) === COW_TRADE_TOPIC && topic(l, 1) === self
  );
  if (trades.length) return cowSale(trades);
  const ended = logs.findLastIndex((l) =>
    address(l) === safe.toLowerCase() && EXECUTED_TOPICS.has(topic(l, 0))
  );
  if (ended < 0) return false;
  const sent = logs.slice(0, ended).filter((l) =>
    // At most one word, as a real token logs it: any contract can log a "Transfer" of any size.
    topic(l, 1) === self && (l.data ?? "").length <= 66 && decodeHexInt(l.data) > 0n &&
    ((topic(l, 0) === TRANSFER_TOPIC && topic(l, 2) !== self) ||
      (address(l) === weth && topic(l, 0) === WETH_WITHDRAWAL_TOPIC))
  );
  const sale = (from: Log[]) =>
    soldOf(from.map((l) => ({ token: address(l), raw: decodeHexInt(l.data) })));
  const listed = sent.filter((l) => known.has(address(l)));
  if (listed.length) return sale(listed);
  const tx = await rpc("eth_getTransactionByHash", [txHash]) as
    | { to?: string; input?: string }
    | null;
  if (!tx) return null;
  const direct = (tx.to ?? "").toLowerCase() === safe.toLowerCase() &&
    (tx.input ?? "").toLowerCase().startsWith(EXEC_SELECTOR);
  if (direct && sent.length) return sale(sent);
  let eth = direct ? ethSentBy(tx.input!, safe) : null;
  if (eth === null) {
    const block = Number(decodeHexInt(receipt.blockNumber));
    const balance = async (n: number) =>
      decodeHexInt(await rpc("eth_getBalance", [safe, "0x" + n.toString(16)]) as string);
    try {
      const [before, after] = await Promise.all([balance(block - 1), balance(block)]);
      const received = logs.filter((l) =>
        address(l) === safe.toLowerCase() && topic(l, 0) === SAFE_RECEIVED_TOPIC &&
        topic(l, 1) !== self
      ).reduce((n, l) => n + decodeHexInt(l.data), 0n);
      eth = before + received - after;
    } catch {
      return null; // Past balances need an archive node.
    }
  }
  return eth > 0n && { soldToken: "native", soldRaw: eth.toString() };
}

/**
 * Verify an on-chain donation by its transaction hash: a successful ERC-20
 * Transfer of an allowed token into `recipient` (the RFP's Safe), or a plain
 * ETH send. Amount and sender come from the log/tx, never from the client.
 */
export async function verifyDonationTx(
  rpc: Rpc,
  usdRate: UsdRate,
  txHash: string,
  recipient: string,
  allowedTokens: Record<string, [string, number]>,
  opts: VerifyOptions = {},
): Promise<Verification> {
  const found: { sold?: Sold } = {};
  const r = await verifyIncoming(rpc, usdRate, txHash, recipient, allowedTokens, opts, found);
  if (!found.sold || r.pending) return r;
  if (r.ok && found.sold.soldToken === "native") {
    // A relayer's refund or a bridge's fee is ETH out too: a swap sends about what it gets.
    let eth: number;
    try {
      eth = Number(found.sold.soldRaw) / 1e18 * await usdRate("ETH");
    } catch {
      return { ...r, ok: false, pending: true, donor: "", detail: PRICE_UNAVAILABLE_DETAIL };
    }
    // Only the donation clears this test: whatever else came in may be what the ETH bought.
    if (eth * 2 < r.amountUsd) {
      const { more: _, ...first } = r;
      return first;
    }
  }
  // A swap credits nothing, whatever else came in with it.
  const { allowIndexerEth: _, more: _more, ok, ...rest } = r;
  return {
    ...rest,
    ok: false,
    donor: "",
    detail: "a swap of the initiative's own money, not a donation",
    ownMoney: true,
    // Nothing accepted came in (a wrap, a payment): there is no swap to show.
    ...(ok && r.blockNumber ? { swap: { ...found.sold, block: r.blockNumber } } : {}),
  };
}

/** What came in, as if donated; `found.sold` is set when the Safe swapped for it. */
async function verifyIncoming(
  rpc: Rpc,
  usdRate: UsdRate,
  txHash: string,
  recipient: string,
  allowedTokens: Record<string, [string, number]>,
  opts: VerifyOptions,
  found: { sold?: Sold },
): Promise<Verification> {
  const minConf = opts.minConfirmations ?? MIN_CONFIRMATIONS;
  const nativeEth = opts.nativeEth ?? NATIVE_ETH;
  const minEth = opts.minEth ?? MIN_ETH_DONATION;
  const r: Verification = {
    found: false,
    pending: false,
    ok: false,
    tokenSymbol: "",
    tokenAddress: "",
    amountRaw: "0",
    amount: 0,
    amountUsd: 0,
    donor: "",
    detail: "",
  };
  if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    r.detail = "malformed transaction hash";
    return r;
  }
  const receipt = await rpc("eth_getTransactionReceipt", [txHash]) as
    | { status?: string; blockNumber?: string; logs?: Log[] }
    | null;
  if (!receipt) {
    const tx = await rpc("eth_getTransactionByHash", [txHash]);
    if (tx) {
      r.found = true;
      r.pending = true;
      r.detail = "transaction pending, not yet mined";
    } else {
      r.detail = "transaction not found on mainnet";
    }
    return r;
  }
  r.found = true;
  if (receipt.status !== "0x1") {
    r.detail = "transaction reverted";
    return r;
  }
  const mined = Number(decodeHexInt(receipt.blockNumber));
  r.blockNumber = mined;
  let depth = 0;
  try {
    const head = await (opts.getBlockNumber?.() ?? getBlockNumber(rpc));
    depth = mined ? head - mined + 1 : 0;
  } catch {
    depth = 0;
  }
  if (mined && depth < minConf) {
    r.pending = true;
    r.detail = `mined, waiting for confirmations (${Math.max(depth, 0)}/${minConf})`;
    return r;
  }

  const swap = await ownSwap(rpc, txHash, receipt, recipient);
  if (swap === null) {
    r.pending = true;
    r.detail = "transaction details not available yet, will retry";
    return r;
  }
  if (swap) found.sold = swap;

  const byAddr = new Map<string, [string, number]>();
  for (const [sym, [a, dec]] of Object.entries(allowedTokens)) {
    byAddr.set(a.toLowerCase(), [sym, dec]);
  }
  const wantTo = addressTopic(recipient);

  // Every accepted token sent to the Safe, in log order: a batched / multicall
  // donation sums its transfers of one token, and each token is credited apart.
  const tokens = new Map<
    string,
    { sym: string; dec: number; raw: bigint; senders: Set<string>; logs: number }
  >();
  for (const log of receipt.logs ?? []) {
    const addr = (log.address ?? "").toLowerCase();
    const topics = log.topics ?? [];
    const tok = byAddr.get(addr);
    if (!tok || topics.length < 3) continue;
    if (topics[0].toLowerCase() !== TRANSFER_TOPIC) continue;
    if (topics[2].toLowerCase() !== wantTo) continue;
    // The Safe paying itself is not a donation.
    if (topics[1].toLowerCase() === wantTo) continue;
    const raw = decodeHexInt(log.data);
    if (raw <= 0n) continue;
    const t = tokens.get(addr) ??
      { sym: tok[0], dec: tok[1], raw: 0n, senders: new Set<string>(), logs: 0 };
    t.raw += raw;
    t.senders.add("0x" + topics[1].slice(-40).toLowerCase());
    t.logs++;
    tokens.set(addr, t);
  }

  type Part = Credit & { logs: number };
  const parts: Part[] = [];
  /** Why the first token sent was not credited, when none was. */
  let tooSmall = "";
  const price = async (sym: string) => {
    try {
      return await usdRate(sym);
    } catch {
      return null;
    }
  };
  // The ledger has one donor per row. Keep the funding, but never assign
  // another sender's amount (or its permissions) to the first log.
  const donorOf = (senders: Set<string>) => senders.size === 1 ? toChecksum([...senders][0]) : "";
  const unattributed = (senders: Set<string>) =>
    senders.size > 1 ? " (multiple senders; donor credit is unattributed)" : "";
  for (const [addr, t] of tokens) {
    // Dust floor: 1 whole token, or the token's own minimum (WETH follows ETH's).
    const min = MIN_TOKEN_DONATION[t.sym] ?? 1;
    const minRaw = BigInt(Math.round(min * 1e6)) * 10n ** BigInt(t.dec) / 1_000_000n;
    if (t.raw < minRaw) {
      tooSmall ||= `transfer below the minimum donation of ${min} ${t.sym}`;
      continue;
    }
    const rate = await price(t.sym);
    if (rate === null) {
      r.pending = true;
      r.detail = PRICE_UNAVAILABLE_DETAIL;
      return r;
    }
    const amount = Number(t.raw) / 10 ** t.dec;
    parts.push({
      tokenSymbol: t.sym,
      tokenAddress: toChecksum(addr),
      amountRaw: t.raw.toString(),
      amount,
      amountUsd: Math.round(amount * rate * 100) / 100,
      donor: donorOf(t.senders),
      detail: `verified: ${amount} ${t.sym} received` + unattributed(t.senders),
      logs: t.logs,
    });
  }

  if (nativeEth) {
    // Plain ETH sent to the Safe. Only looked up when no token came in: with tokens,
    // the transaction ran some contract, and the Safe's SafeReceived logs below tell.
    const tx = tokens.size ? null : await rpc("eth_getTransactionByHash", [txHash]) as
      | { to?: string; from?: string; value?: string }
      | null;
    let wei = 0n;
    let senders = new Set<string>();
    let logs = 1;
    let internal = false;
    if (tx && (tx.to ?? "").toLowerCase() === recipient.toLowerCase()) {
      wei = decodeHexInt(tx.value);
      senders = new Set([(tx.from ?? "").toLowerCase()]);
    }
    if (wei === 0n && (tx || tokens.size)) {
      // ETH through a contract (a router, another Safe): tx.to is not the Safe,
      // but the Safe's own SafeReceived logs in this receipt carry each amount.
      const received = (receipt.logs ?? []).filter((log) =>
        (log.address ?? "").toLowerCase() === recipient.toLowerCase() &&
        (log.topics?.[0] ?? "").toLowerCase() === SAFE_RECEIVED_TOPIC &&
        (log.topics?.length ?? 0) >= 2 &&
        // The Safe sending ETH to itself (a signed self-call with value) is not a donation.
        log.topics![1].toLowerCase() !== wantTo
      );
      wei = received.reduce((s, log) => s + decodeHexInt(log.data), 0n);
      senders = new Set(received.map((log) => "0x" + log.topics![1].slice(-40).toLowerCase()));
      logs = received.length;
      internal = true;
    }
    const eth = Number(wei) / 1e18;
    if (wei > 0n && eth < minEth) {
      tooSmall ||= `ETH amount below the minimum donation of ${minEth} ETH`;
    } else if (wei > 0n) {
      const rate = await price("ETH");
      if (rate === null) {
        r.pending = true;
        r.detail = PRICE_UNAVAILABLE_DETAIL;
        return r;
      }
      parts.push({
        tokenSymbol: "ETH",
        tokenAddress: "",
        amountRaw: wei.toString(),
        amount: eth,
        amountUsd: Math.round(eth * rate * 100) / 100,
        donor: donorOf(senders),
        detail: `verified: ${eth} ETH received` + (internal ? " (internal transfer)" : "") +
          unattributed(senders),
        logs,
      });
    } else if (tx && !tokens.size) r.allowIndexerEth = true;
  }

  const [first, ...rest] = parts;
  if (first) {
    const { logs, ...credit } = first;
    Object.assign(r, credit);
    r.singleTransfer = logs === 1;
    r.ok = true;
    if (rest.length) r.more = rest.map(({ logs: _, ...c }) => c);
    return r;
  }
  if (tooSmall) {
    r.detail = tooSmall;
    return r;
  }
  r.detail =
    "no transfer of an accepted token or ETH to this RFP's address found in this transaction";
  return r;
}
