/** Bundles the chain helpers with the per-process token state. */
import { COUNTED_ONLY, NATIVE_ETH, REVIEW_BADGE_CONTRACT, TOKENS } from "../config.ts";
import { createRpc, getBlockNumber, type Rpc } from "./rpc.ts";
import { activeTokens, type TokenCheck, verifyTokens } from "./tokens.ts";
import { createPricer, type UsdRate } from "./price.ts";
import { type Verification, verifyDonationTx, type VerifyOptions } from "./verify.ts";
import { createBadgeChecker, type HasBadge } from "./badge.ts";
import { hasCode, verifySafe } from "./safe.ts";
import { readSafeFacts, type SafeFacts } from "./safe-facts.ts";

export const CHAIN_REFRESH_SECS = 6 * 3600;

export interface ChainState {
  tokens: Record<string, TokenCheck>;
  detail: string;
  checkedAt: number;
}

export const chainStateFresh = (state: ChainState, now: number): boolean =>
  now - state.checkedAt < CHAIN_REFRESH_SECS && Object.keys(state.tokens).length > 0;

/** Whether donations may be offered on this state. A process that has not
 * verified the tokens yet (checkedAt 0: a cold isolate answering a passive
 * request) is not a failed check; reporting it as one would make the page
 * flip the donate widget off, then back on once the refresh lands. Only a
 * check that ran and left no token usable disables donations. The widget's own
 * /api/donate/params always waits for verification before accepting money. */
export const tokensUsable = (state: ChainState): boolean =>
  state.checkedAt === 0 || Object.keys(activeTokens(state.tokens)).length > 0;

export interface Chain {
  rpc: Rpc;
  usdRate: UsdRate;
  hasBadge: HasBadge;
  /** Holds a voting badge (the review NFT); hour-cached like `hasBadge`. */
  hasVotingBadge: HasBadge;
  /** Pass false for a snapshot that never waits on token verification. */
  state(refresh?: boolean): Promise<ChainState>;
  /** Adopt a token check another instance saved, when it is newer than ours. */
  seed(state: ChainState): void;
  activeTokens(): Promise<Record<string, [string, number]>>;
  /** What the donate form offers: the verified tokens without COUNTED_ONLY, plus ETH. */
  donorTokens(): Promise<Record<string, [string, number]>>;
  /** What a Safe's balance counts: every verified token, plus ETH. */
  countedTokens(): Promise<Record<string, [string, number]>>;
  /** Whether every configured token is verified, and so counted. One that isn't is checked
   * again first: a saved failure can be hours old. */
  allTokensCounted(): Promise<boolean>;
  verifyDonation(
    txHash: string,
    recipient: string,
    opts?: Pick<VerifyOptions, "getBlockNumber">,
  ): Promise<Verification>;
  verifySafe(address: string, signers: string[]): Promise<[boolean, string]>;
  /** A Safe the site did not deploy; throws SafeCheckError when it can't be read. */
  safeFacts(address: string, opts?: { creation?: boolean }): Promise<SafeFacts>;
  hasCode(address: string): Promise<boolean>;
  blockNumber(): Promise<number>;
}

export interface ChainOptions {
  rpc?: Rpc;
  endpoints?: string[];
  fetch?: typeof fetch;
  now?: () => number;
  tokens?: Record<string, [string, number]>;
}

export function createChain(opts: ChainOptions = {}): Chain {
  const now = opts.now ?? (() => Date.now() / 1000);
  const rpc = opts.rpc ??
    createRpc({ endpoints: opts.endpoints ?? [], fetch: opts.fetch });
  const usdRate = createPricer(rpc, now);
  const hasBadge = createBadgeChecker(rpc, now);
  const hasVotingBadge = createBadgeChecker(rpc, now, REVIEW_BADGE_CONTRACT);
  const tokens = opts.tokens ?? TOKENS;
  const st: ChainState = { tokens: {}, detail: "not yet checked", checkedAt: 0 };
  let inflight: Promise<ChainState> | null = null;

  async function refresh(): Promise<ChainState> {
    try {
      const t = await verifyTokens(rpc, tokens);
      const okN = Object.values(t).filter((x) => x.ok).length;
      st.tokens = t;
      st.detail = `${okN}/${Object.keys(t).length} tokens verified on-chain`;
      st.checkedAt = now();
    } catch (e) {
      st.detail = `chain check failed: ${String(e)}`;
      st.checkedAt = now() - CHAIN_REFRESH_SECS + 300; // retry in 5 min
    }
    return { ...st };
  }

  const recheck = async () => {
    if (!inflight) inflight = refresh().finally(() => (inflight = null));
    return await inflight;
  };
  const state = async (revalidate = true) =>
    !revalidate || chainStateFresh(st, now()) ? { ...st } : await recheck();
  const active = async () => activeTokens((await state()).tokens);
  // A saved check describes the token config of the deploy that ran it. After a
  // deploy that adds, drops or corrects a token it no longer applies, so it is
  // adopted only when its symbols, addresses and decimals match this config exactly.
  const matchesConfig = (saved: ChainState) => {
    const names = Object.keys(tokens);
    return names.length === Object.keys(saved.tokens).length &&
      names.every((sym) => {
        const check = saved.tokens[sym];
        return check?.address.toLowerCase() === tokens[sym][0].toLowerCase() &&
          check.decimals === tokens[sym][1];
      });
  };
  const seed = (saved: ChainState) => {
    if (saved.checkedAt <= st.checkedAt || !matchesConfig(saved)) return;
    st.tokens = saved.tokens;
    st.detail = saved.detail;
    st.checkedAt = saved.checkedAt;
  };

  return {
    rpc,
    usdRate,
    hasBadge,
    hasVotingBadge,
    state,
    seed,
    activeTokens: active,
    donorTokens: async () => {
      const out = Object.fromEntries(
        Object.entries(await active()).filter(([sym]) => !COUNTED_ONLY.has(sym)),
      );
      if (NATIVE_ETH) out.ETH = ["native", 18];
      return out;
    },
    countedTokens: async () => {
      const out = { ...(await active()) };
      if (NATIVE_ETH) out.ETH = ["native", 18];
      return out;
    },
    allTokensCounted: async () => {
      const all = (s: ChainState) => Object.keys(tokens).every((sym) => s.tokens[sym]?.ok);
      return all(await state()) || all(await recheck());
    },
    verifyDonation: async (txHash, recipient, opts) =>
      verifyDonationTx(rpc, usdRate, txHash, recipient, await active(), opts),
    verifySafe: (address, signers) => verifySafe(rpc, address, signers),
    safeFacts: (address, opts) => readSafeFacts(rpc, address, opts),
    hasCode: (address) => hasCode(rpc, address),
    blockNumber: () => getBlockNumber(rpc),
  };
}
