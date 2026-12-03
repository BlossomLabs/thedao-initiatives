/** The ballot's send-and-check flow, with every chain, wallet and API call
 * injected so it can be tested on its own. */
import { type Hex, hexToBytes, keccak256 } from "viem";
import { rulesRound, type VoteManifest } from "../../shared/vote/manifest";
import { findProof } from "../../shared/vote/rules";
import type { BallotTxResult } from "../../shared/vote/receipt";
import { voteTypedData } from "../../shared/vote/typed-data";

export type BallotPhase =
  | { kind: "idle"; note?: string }
  | { kind: "signing" }
  | { kind: "relaying" }
  /** Held back: gas is over the relay's limit (`cap`, wei). The page polls the gas price
   * (`fee`, wei; null when it can't be read) and sends once it is at most `cap`. */
  | { kind: "gas"; fee: bigint | null; cap: bigint }
  | { kind: "waiting"; hash: Hex }
  | { kind: "recorded"; hash: Hex }
  | { kind: "rejected"; hash: Hex; reason: "rejected" | "superseded" }
  | { kind: "counted"; hash: Hex }
  | { kind: "late"; hash: Hex }
  | { kind: "failed"; reason: string; hash?: Hex };

/** The relay answered relay_gas: gas is over this ballot's limit (`cap`, wei) right now. */
export class GasWait extends Error {
  constructor(readonly cap: bigint) {
    super("Gas is above the relay's limit right now.");
    this.name = "GasWait";
  }
}
/** The voter stopped waiting, or started another send: the wait ends quietly. */
export class Stopped extends Error {
  constructor() {
    super("Stopped");
    this.name = "Stopped";
  }
}
/** How often a held-back ballot reads the gas price. */
export const GAS_POLL_MS = 12_000;

export type Expected = { tokenId: bigint; nonce: bigint; ballot: Hex };
export type Signed = Expected & { signature: Hex; hash?: Hex; direct?: true };

export interface FlowDeps {
  ensureChain(): Promise<void>;
  isContractOwner(owner: Hex): Promise<boolean>;
  sendDirect(ballot: Expected, proof: number[]): Promise<Hex>;
  signVote(typed: ReturnType<typeof voteTypedData>): Promise<Hex>;
  /** POST /api/vote/ballot; a 409 "pending" resolves to the hash already on its way, and a
   * 503 relay_gas rejects with GasWait. */
  relay(body: Signed): Promise<Hex>;
  /** GET /api/vote/relay-fee: the gas price a relayed ballot would pay now, and the limit. */
  relayFee(): Promise<{ fee: bigint; cap: bigint }>;
  /** Waits `ms`; rejects with Stopped once this send is no longer the page's. */
  pause(ms: number): Promise<void>;
  nonceOf(tokenId: bigint): Promise<bigint>;
  ballotHashOf(tokenId: bigint): Promise<Hex>;
  /** Waits for the receipt, then checkBallotTx. Rejects on timeout. */
  waitResult(hash: Hex, expect: Expected): Promise<BallotTxResult>;
  /** POST /api/vote/gas: a one-time top-up hash, or null when not needed. */
  requestGas(tokenId: bigint): Promise<Hex | null>;
  waitTx(hash: Hex): Promise<void>;
  /** record() from the voter's own wallet, with their signature and the ballot's proof. */
  sendOwn(signed: Signed, proof: number[]): Promise<Hex>;
}

const RESULT_TEXT: Record<Exclude<BallotTxResult, "recorded">, string> = {
  reverted: "The transaction failed on-chain.",
  mismatch: "The transaction on-chain isn't the ballot you signed.",
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const declined = (e: unknown) => /reject|denied|cancel/i.test(message(e));

async function sendAndCheck(
  d: FlowDeps,
  signed: Signed,
  set: (p: BallotPhase) => void,
): Promise<Signed> {
  set({ kind: "relaying" });
  let hash: Hex;
  try {
    hash = await relayWhenCheap(d, signed, set);
  } catch (e) {
    if (e instanceof Stopped) return signed;
    set({ kind: "failed", reason: message(e) });
    return signed;
  }
  const withHash = { ...signed, hash };
  await check(d, withHash, hash, set);
  return withHash;
}

/** Relay it; while gas is over the relay's limit, show the gas price and send again once
 * it has fallen. Only this page can send it: closed, nothing is sent. */
async function relayWhenCheap(
  d: FlowDeps,
  signed: Signed,
  set: (p: BallotPhase) => void,
): Promise<Hex> {
  const { tokenId, nonce, ballot, signature } = signed;
  for (let tries = 0;; tries++) {
    // This ballot's limit: 7 gwei, or less for a heavy one (the relay's 0.015 ETH a ballot).
    let cap: bigint;
    try {
      return await d.relay({ tokenId, nonce, ballot, signature });
    } catch (e) {
      if (!(e instanceof GasWait)) throw e;
      cap = e.cap;
    }
    // Refused again just after the price read under the limit: the price moved. Wait a
    // poll before reading it again, so a stale read never sends in a loop.
    if (tries > 0) await d.pause(GAS_POLL_MS);
    let fee: bigint | null = null;
    for (;;) {
      try {
        const now = await d.relayFee();
        fee = now.fee;
        if (now.cap < cap) cap = now.cap;
      } catch {
        fee = null;
      }
      set({ kind: "gas", fee, cap });
      if (fee !== null && fee <= cap) break;
      await d.pause(GAS_POLL_MS);
    }
    // Still this page's send (no Stop waiting, no newer send while the price was read)?
    await d.pause(0);
  }
}

/** Wait for a hash already sent (by the relay or by the voter) and judge it. */
export async function check(
  d: FlowDeps,
  expect: Expected,
  hash: Hex,
  set: (p: BallotPhase) => void,
): Promise<void> {
  set({ kind: "waiting", hash });
  let result: BallotTxResult;
  try {
    result = await d.waitResult(hash, {
      tokenId: expect.tokenId,
      nonce: expect.nonce,
      ballot: expect.ballot,
    });
  } catch {
    set({ kind: "failed", reason: "It's taking too long to be mined.", hash });
    return;
  }
  if (result === "recorded") set({ kind: "recorded", hash });
  else set({ kind: "failed", reason: RESULT_TEXT[result], hash });
}

async function signNext(
  d: FlowDeps,
  m: VoteManifest,
  tokenId: bigint,
  voter: Hex,
  ballot: Hex,
  set: (p: BallotPhase) => void,
): Promise<Signed | null> {
  set({ kind: "signing" });
  try {
    await d.ensureChain();
    const nonce = (await d.nonceOf(tokenId)) + 1n;
    const signature = await d.signVote(voteTypedData(m, tokenId, voter, nonce, ballot));
    return { tokenId, nonce, ballot, signature };
  } catch (e) {
    if (declined(e)) set({ kind: "idle", note: "You didn't sign, so nothing was sent." });
    else set({ kind: "failed", reason: message(e) });
    return null;
  }
}

export async function submitBallot(
  d: FlowDeps,
  m: VoteManifest,
  tokenId: bigint,
  voter: Hex,
  ballot: Hex,
  set: (p: BallotPhase) => void,
): Promise<Signed | null> {
  const signed = await signNext(d, m, tokenId, voter, ballot, set);
  return signed ? await sendAndCheck(d, signed, set) : null;
}

/** Retry: first ask the chain whether the earlier send landed after all. */
export async function retryBallot(
  d: FlowDeps,
  m: VoteManifest,
  voter: Hex,
  last: Signed,
  set: (p: BallotPhase) => void,
): Promise<Signed | null> {
  set({ kind: "relaying" });
  let onchain: bigint;
  try {
    onchain = await d.nonceOf(last.tokenId);
  } catch (e) {
    set({ kind: "failed", reason: message(e), hash: last.hash });
    return last;
  }
  if (onchain >= last.nonce) {
    const stored = await d.ballotHashOf(last.tokenId).catch(() => null);
    if (onchain === last.nonce && stored?.toLowerCase() === keccak256(last.ballot).toLowerCase()) {
      set({ kind: "recorded", hash: last.hash ?? ("0x" as Hex) });
      return last;
    }
    // Another ballot took that nonce: prepare this one again for the next.
    if (last.direct) return await selfSendBallot(d, m, last.tokenId, voter, last.ballot, null, set);
    return await submitBallot(d, m, last.tokenId, voter, last.ballot, set);
  }
  if (last.direct) return await selfSendBallot(d, m, last.tokenId, voter, last.ballot, last, set);
  return await sendAndCheck(d, last, set);
}

/** Self-send: EOAs submit their signed record; contract owners execute vote() directly. */
export async function selfSendBallot(
  d: FlowDeps,
  m: VoteManifest,
  tokenId: bigint,
  voter: Hex,
  ballot: Hex,
  last: Signed | null,
  set: (p: BallotPhase) => void,
): Promise<Signed | null> {
  let direct: boolean;
  try {
    direct = await d.isContractOwner(voter);
  } catch (e) {
    set({ kind: "failed", reason: message(e) });
    return null;
  }
  let signed: Signed | null = null;
  if (
    last && Boolean(last.direct) === direct && last.tokenId === tokenId &&
    last.ballot.toLowerCase() === ballot.toLowerCase()
  ) {
    const onchain = await d.nonceOf(tokenId).catch(() => null);
    if (onchain !== null && onchain + 1n === last.nonce) {
      const { hash: _, ...rest } = last;
      signed = rest;
    }
  }
  if (!signed && direct) {
    try {
      signed = {
        tokenId,
        nonce: (await d.nonceOf(tokenId)) + 1n,
        ballot,
        signature: "0x",
        direct: true,
      };
    } catch (e) {
      set({ kind: "failed", reason: message(e) });
      return null;
    }
  }
  signed ??= await signNext(d, m, tokenId, voter, ballot, set);
  if (!signed) return null;
  if (direct) signed = { ...signed, direct: true };
  set({ kind: "relaying" });
  try {
    await d.ensureChain();
  } catch (e) {
    if (declined(e)) set({ kind: "idle", note: "You didn't confirm, so nothing was sent." });
    else set({ kind: "failed", reason: message(e) });
    return signed;
  }
  try {
    const gas = await d.requestGas(tokenId).catch(() => null);
    if (gas) await d.waitTx(gas);
  } catch {
    // No top-up: the wallet may hold enough already, so let it try.
  }
  let hash: Hex;
  try {
    // The page only offers this for a ballot that passes the rules; without a proof the
    // contract refuses it and the failure says so. The proof is three unrelated projects
    // per enforced tier: groups only, so the manifest finds it whatever the asks are.
    const round = rulesRound(m, m.projects.map((p) => BigInt(p.goalUsd)));
    const proof = findProof(hexToBytes(ballot), round) ?? [];
    hash = direct ? await d.sendDirect(signed, proof) : await d.sendOwn(signed, proof);
  } catch (e) {
    if (declined(e)) set({ kind: "idle", note: "You didn't confirm, so nothing was sent." });
    else set({ kind: "failed", reason: message(e) });
    return signed;
  }
  const withHash = { ...signed, hash };
  await check(d, withHash, hash, set);
  return withHash;
}
