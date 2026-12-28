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
/** How soon the tokens are checked again when one couldn't be read. */
const CHAIN_RETRY_SECS = 300;
/** How long a token stays ok on its last real check while the RPC gives no answer. */
const TOKEN_KEEP_SECS = 24 * 3600;

export interface ChainState {
  tokens: Record<string, TokenCheck>;
  detail: string;
  checkedAt: number;
  /** When it is due again, if that is sooner than usual: a token couldn't be read. */
  retryAt?: number;
}

export const chainStateFresh = (state: ChainState, now: number): boolean =>
  now < (state.retryAt ?? state.checkedAt + CHAIN_REFRESH_SECS) &&
  Object.keys(state.tokens).length > 0;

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
  /** Adopt a token check another instance saved: of each token, the later answer from the
   * chain. */
  seed(state: ChainState): void;
  activeTokens(): Promise<Record<string, [string, number]>>;
  /** What the donate form offers: the verified tokens without COUNTED_ONLY, plus ETH. */
  donorTokens(): Promise<Record<string, [string, number]>>;
  /** What a Safe's balance counts: every verified token, plus ETH. */
  countedTokens(): Promise<Record<string, [string, number]>>;
  /** Whether every configured token is right, and so counted, as the chain answers now: for a
   * decision that can't be undone, no earlier result is used, saved or kept. */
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
  let inflight: Promise<Record<string, TokenCheck>> | null = null;

  /** Take a check's results. Where the RPC gave no answer, what the chain last said stays. */
  function take(results: Record<string, TokenCheck>) {
    const next = { ...st.tokens };
    for (const [sym, t] of Object.entries(results)) {
      next[sym] = !t.unread
        ? { ...t, readAt: now() }
        : next[sym]?.readAt === undefined
        ? t
        : { ...next[sym], unread: true };
    }
    st.tokens = next;
  }

  /** What is known now: a result kept too long without an answer is no longer ok. */
  function known(): ChainState {
    if (!Object.keys(st.tokens).length) return { ...st };
    const checks = Object.fromEntries(
      Object.entries(st.tokens).map(([sym, t]) => [
        sym,
        t.ok && t.unread && now() - t.readAt! >= TOKEN_KEEP_SECS
          ? { ...t, ok: false, detail: "no answer from the RPC for 24 hours" }
          : t,
      ]),
    );
    const ok = Object.values(checks).filter((t) => t.ok);
    const kept = ok.filter((t) => t.unread).length;
    const detail = `${ok.length - kept}/${Object.keys(checks).length} tokens verified on-chain` +
      (kept ? `, ${kept} kept from an earlier check (the RPC gave no answer)` : "");
    return { ...st, tokens: checks, detail };
  }

  /** Check every token. Answers what this read found, not what is kept from before. */
  async function refresh(): Promise<Record<string, TokenCheck>> {
    const results = await verifyTokens(rpc, tokens);
    take(results);
    st.checkedAt = now();
    st.retryAt = Object.values(results).some((t) => t.unread)
      ? now() + CHAIN_RETRY_SECS
      : undefined;
    return results;
  }
  /** One read at a time; those who ask meanwhile share it, though it began before. */
  const readNow = () => inflight ??= refresh().finally(() => (inflight = null));

  const state = async (revalidate = true) => {
    if (revalidate && !chainStateFresh(st, now())) await readNow();
    return known();
  };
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
    if (!matchesConfig(saved)) return;
    st.tokens = Object.fromEntries(
      Object.entries(saved.tokens).map(([sym, t]) => {
        // Saved before a check kept its own time: that of the whole.
        const theirs = t.readAt === undefined && !t.unread ? { ...t, readAt: saved.checkedAt } : t;
        const ours = st.tokens[sym];
        if (!ours) return [sym, theirs];
        const { unread: _, ...last } = (theirs.readAt ?? 0) >= (ours.readAt ?? 0) ? theirs : ours;
        // A check that got no answer marks it, unless the chain answered since.
        const unread = [[theirs, saved.checkedAt], [ours, st.checkedAt]] as const;
        return [
          sym,
          unread.some(([x, at]) => x.unread && at > (last.readAt ?? 0))
            ? { ...last, unread: true as const }
            : last,
        ];
      }),
    );
    if (saved.checkedAt > st.checkedAt) {
      st.checkedAt = saved.checkedAt;
      st.retryAt = saved.retryAt;
    }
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
      // One already under way may have asked some tokens long ago, and may fail: let it end.
      // Waiting even when there is none lets those who ask together share the one after it.
      await inflight?.catch(() => {});
      return Object.values(await readNow()).every((t) => t.ok);
    },
    verifyDonation: async (txHash, recipient, opts) =>
      verifyDonationTx(rpc, usdRate, txHash, recipient, await active(), opts),
    verifySafe: (address, signers) => verifySafe(rpc, address, signers),
    safeFacts: (address, opts) => readSafeFacts(rpc, address, opts),
    hasCode: (address) => hasCode(rpc, address),
    blockNumber: () => getBlockNumber(rpc),
  };
}
