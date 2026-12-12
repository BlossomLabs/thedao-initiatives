/** Example donations to take back, for tests. */
import type { Withdrawal, Withdrawals, WithdrawalToken } from "@shared/withdrawals";

/** Dec 12, 2026, 13:05 UTC. */
export const NOW = 1_797_080_700;
/** Aug 1, 2027, 00:00 UTC. */
export const DEADLINE = 1_817_078_400;
export const DONOR = "0x59E4000000000000000000000000000000000679";
export const CONTRACT = "0x1111111111111111111111111111111111111111";
export const PAID = {
  tx: "0x" + "ab".repeat(32),
  at: NOW,
  to: DONOR.toLowerCase(),
  safe: false,
};

export const token = (over: Partial<WithdrawalToken> = {}): WithdrawalToken => ({
  id: 0,
  index: 0,
  symbol: "USDC",
  decimals: 6,
  amount: "287000000",
  proof: [],
  usd: 287,
  status: "open",
  ready: true,
  wrapped: "none",
  paid: null,
  ...over,
});

export const weth = (over: Partial<WithdrawalToken> = {}) =>
  token({
    id: 1,
    symbol: "WETH",
    decimals: 18,
    amount: "11157470000000000",
    usd: 31.5,
    wrapped: "all",
    ...over,
  });

export const item = (over: Partial<Withdrawal> = {}): Withdrawal => ({
  slug: "alerts",
  title: "Alerts for all",
  team: "Alerts core team",
  tokens: [token(), weth()],
  gift: null,
  ...over,
});

export const withdrawals = (over: Partial<Withdrawals> = {}): Withdrawals => ({
  contract: CONTRACT,
  deadline: DEADLINE,
  paused: false,
  items: [item()],
  ...over,
});
