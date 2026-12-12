import { clockZone, dt } from "~/lib/format";
import { tokenAmount, type WithdrawalToken } from "@shared/withdrawals";

/** "$1,418.54": a donor's own money, to the cent. */
export const usdCents = (n: number): string =>
  "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** An amount as it is shown, to 8 decimals: "0.01115747". */
export const shownAmount = (t: Pick<WithdrawalToken, "amount" | "decimals">): string =>
  tokenAmount(t.amount, t.decimals, 8);

/** The dollar value of these tokens, or null when one has no price now. */
export const usdOf = (tokens: WithdrawalToken[]): number | null =>
  tokens.some((t) => t.usd === null) ? null : tokens.reduce((n, t) => n + t.usd!, 0);

/** One line per token: "1,050 DAI, 287 USDC". */
export function sumsOf(tokens: Pick<WithdrawalToken, "symbol" | "amount" | "decimals">[]): string {
  const sums = new Map<string, { raw: bigint; decimals: number }>();
  for (const t of tokens) {
    const raw = (sums.get(t.symbol)?.raw ?? 0n) + BigInt(t.amount);
    sums.set(t.symbol, { raw, decimals: t.decimals });
  }
  return [...sums].map(([symbol, s]) =>
    `${shownAmount({ amount: s.raw.toString(), decimals: s.decimals })} ${symbol}`
  ).join(", ");
}

/** "Aug 1, 2027, 02:00 CEST": the deadline is months away, so it names its year. */
export const deadlineText = (secs: number): string => `${dt(secs)}, ${clockZone(secs)}`;

/** ETH donations come back as WETH, and the donor should not wonder why. */
export const wrappedNote = (t: WithdrawalToken): string =>
  t.wrapped === "all"
    ? "You sent ETH. It comes back as WETH."
    : t.wrapped === "some"
    ? "ETH comes back as WETH."
    : "";

export const explorerTx = (hash: string): string => `https://eth.blockscout.com/tx/${hash}`;
