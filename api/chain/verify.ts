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

export const TRANSFER_TOPIC = eventTopic("Transfer(address,address,uint256)");
/** Safe v1.3+ `receive()`: emitted by the Safe itself for every ETH it takes in,
 * a contract's internal send included. `sender` is indexed, `value` is data. */
export const SAFE_RECEIVED_TOPIC = eventTopic("SafeReceived(address,uint256)");
/** CoW's settlement: the order's owner, its first topic, sold one token for another. */
const COW_TRADE_TOPIC = eventTopic("Trade(address,address,address,uint256,uint256,uint256,bytes)");
/** A Safe ran a transaction of its own, or a module's. */
const EXECUTED_TOPICS = new Set([
  eventTopic("ExecutionSuccess(bytes32,uint256)"),
  eventTopic("ExecutionFromModuleSuccess(address)"),
]);
const WETH_DEPOSIT_TOPIC = eventTopic("Deposit(address,uint256)");
const WETH_WITHDRAWAL_TOPIC = eventTopic("Withdrawal(address,uint256)");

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
}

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

/**
 * Did `safe` swap its own money in this transaction (a CoW order or TWAP part, a swap
 * through a router, unwrapping WETH)? What arrives then is not a donation. Outgoing
 * transfers count only in a transaction the Safe itself ran: anyone can make a token log
 * a transfer "from" it. A claim it ran that sends nothing out is not a swap.
 */
function ownSwap(logs: Log[], safe: string): boolean {
  const self = addressTopic(safe);
  const settlement = COW_SETTLEMENT.toLowerCase();
  const weth = TOKENS.WETH[0].toLowerCase();
  let executed = false;
  let sent = false;
  for (const log of logs) {
    const address = (log.address ?? "").toLowerCase();
    const [topic, first, second] = (log.topics ?? []).map((t) => t.toLowerCase());
    if (address === settlement && topic === COW_TRADE_TOPIC && first === self) return true;
    if (address === safe.toLowerCase() && EXECUTED_TOPICS.has(topic)) executed = true;
    if (topic === TRANSFER_TOPIC && first === self && second !== self) {
      if (decodeHexInt(log.data) > 0n) sent = true;
    }
    // ETH leaves no Transfer: whoever wraps it for the Safe (a router) logs a Deposit.
    if (address === weth && topic === WETH_DEPOSIT_TOPIC) sent = true;
    if (address === weth && topic === WETH_WITHDRAWAL_TOPIC && first === self) sent = true;
  }
  return executed && sent;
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

  if (ownSwap(receipt.logs ?? [], recipient)) {
    r.detail = "a swap of the initiative's own money, not a donation";
    return r;
  }

  const byAddr = new Map<string, [string, number]>();
  for (const [sym, [a, dec]] of Object.entries(allowedTokens)) {
    byAddr.set(a.toLowerCase(), [sym, dec]);
  }
  const wantTo = addressTopic(recipient);

  // Sum every matching transfer of a single token to the Safe so a batched /
  // multicall donation is credited in full. A second accepted token in the
  // same tx is noted but not credited.
  let creditedSym: string | null = null;
  let creditedDec = 0;
  let creditedAddr = "";
  let totalRaw = 0n;
  let donor = "";
  let multipleSenders = false;
  let extraTokens = false;
  let matchingLogs = 0;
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
    matchingLogs++;
    if (creditedSym === null) {
      [creditedSym, creditedDec] = tok;
      creditedAddr = addr;
      donor = toChecksum("0x" + topics[1].slice(-40));
    }
    if (addr === creditedAddr) {
      totalRaw += raw;
      if (donor.toLowerCase() !== "0x" + topics[1].slice(-40).toLowerCase()) {
        multipleSenders = true;
      }
    } else extraTokens = true;
  }

  if (creditedSym !== null && totalRaw > 0n) {
    // Dust floor: 1 whole token, or the token's own minimum (WETH follows ETH's).
    const min = MIN_TOKEN_DONATION[creditedSym] ?? 1;
    const minRaw = BigInt(Math.round(min * 1e6)) * 10n ** BigInt(creditedDec) / 1_000_000n;
    if (totalRaw < minRaw) {
      r.detail = `transfer below the minimum donation of ${min} ${creditedSym}`;
      return r;
    }
    let rate: number;
    try {
      rate = await usdRate(creditedSym);
    } catch {
      r.pending = true;
      r.detail = PRICE_UNAVAILABLE_DETAIL;
      return r;
    }
    r.singleTransfer = matchingLogs === 1;
    r.ok = true;
    r.tokenSymbol = creditedSym;
    r.tokenAddress = toChecksum(creditedAddr);
    r.amountRaw = totalRaw.toString();
    r.amount = Number(totalRaw) / 10 ** creditedDec;
    r.amountUsd = Math.round(r.amount * rate * 100) / 100;
    // The ledger has one donor per transaction. Keep the funding, but never
    // assign another sender's amount (or its permissions) to the first log.
    r.donor = multipleSenders ? "" : donor;
    r.detail = `verified: ${r.amount} ${creditedSym} received` +
      (multipleSenders ? " (multiple senders; donor credit is unattributed)" : "") +
      (extraTokens ? " (other tokens in this tx were not credited)" : "");
    return r;
  }

  if (nativeEth) {
    const tx = await rpc("eth_getTransactionByHash", [txHash]) as
      | { to?: string; from?: string; value?: string }
      | null;
    if (tx && (tx.to ?? "").toLowerCase() === recipient.toLowerCase()) {
      const value = decodeHexInt(tx.value);
      const eth = Number(value) / 1e18;
      if (eth > 0 && eth < minEth) {
        r.detail = `ETH amount below the minimum donation of ${minEth} ETH`;
        return r;
      }
      if (eth > 0) {
        let rate: number;
        try {
          rate = await usdRate("ETH");
        } catch {
          r.pending = true;
          r.detail = PRICE_UNAVAILABLE_DETAIL;
          return r;
        }
        r.singleTransfer = true;
        r.ok = true;
        r.tokenSymbol = "ETH";
        r.tokenAddress = "";
        r.amountRaw = value.toString();
        r.amount = eth;
        r.amountUsd = Math.round(eth * rate * 100) / 100;
        r.donor = toChecksum(tx.from ?? "");
        r.detail = `verified: ${eth} ETH received`;
        return r;
      }
    }
    // ETH through a contract (a router, another Safe): tx.to is not the Safe,
    // but the Safe's own SafeReceived logs in this receipt carry each amount.
    const received = (receipt.logs ?? []).filter((log) =>
      (log.address ?? "").toLowerCase() === recipient.toLowerCase() &&
      (log.topics?.[0] ?? "").toLowerCase() === SAFE_RECEIVED_TOPIC &&
      (log.topics?.length ?? 0) >= 2 &&
      // The Safe sending ETH to itself (a signed self-call with value) is not a donation.
      log.topics![1].toLowerCase() !== wantTo
    );
    const wei = received.reduce((s, log) => s + decodeHexInt(log.data), 0n);
    if (tx && wei > 0n) {
      const eth = Number(wei) / 1e18;
      if (eth < minEth) {
        r.detail = `ETH amount below the minimum donation of ${minEth} ETH`;
        return r;
      }
      let rate: number;
      try {
        rate = await usdRate("ETH");
      } catch {
        r.pending = true;
        r.detail = PRICE_UNAVAILABLE_DETAIL;
        return r;
      }
      const senders = [
        ...new Set(received.map((log) => "0x" + log.topics![1].slice(-40).toLowerCase())),
      ];
      r.singleTransfer = received.length === 1;
      r.ok = true;
      r.tokenSymbol = "ETH";
      r.tokenAddress = "";
      r.amountRaw = wei.toString();
      r.amount = eth;
      r.amountUsd = Math.round(eth * rate * 100) / 100;
      r.donor = senders.length === 1 ? toChecksum(senders[0]) : "";
      r.detail = `verified: ${eth} ETH received (internal transfer)` +
        (senders.length > 1 ? " (multiple senders; donor credit is unattributed)" : "");
      return r;
    }
    if (tx) r.allowIndexerEth = true;
  }
  r.detail =
    "no transfer of an accepted token or ETH to this RFP's address found in this transaction";
  return r;
}
