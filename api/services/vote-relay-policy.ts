/** Sponsorship limits, not ballot validity limits: voters can always pay for their own
 * transaction. Ten million gas leaves room above the heaviest mainnet ballots so far
 * (2.65M used, 3.2M padded) and an ordinary smart-wallet signature, well under the
 * protocol's 16.7M per-transaction cap. The relayer pays at most 7 gwei, and at most
 * 0.015 ETH a ballot: over either, a ballot waits for gas to fall to its own limit (7 gwei,
 * or less for a heavy one: a 3.2M-gas ballot waits for about 4.7 gwei). The page keeps
 * polling `/relay-fee` and sends once the price is under it. */
export const BALLOT_RELAY_GAS = 10_000_000n;
export const CONTRACT_SIGNATURE_GAS = 500_000n;
export const BALLOT_RELAY_FEE = 7_000_000_000n; // 7 gwei
export const BALLOT_RELAY_COST = 15_000_000_000_000_000n; // 0.015 ETH

export class RelayBudgetError extends Error {
  constructor(
    readonly reason: "signature" | "gas" | "quote" | "fee" | "cost",
    /** For "fee" and "cost": the most a gas unit may cost for this ballot to be sent. */
    readonly cap?: bigint,
  ) {
    super(`Ballot relay ${reason} budget exceeded`);
    this.name = "RelayBudgetError";
  }
}

/** Gas is too dear right now for this ballot (over 7 gwei, or over 0.015 ETH in all): it
 * can be sent once the price falls to `cap`. Every other budget failure is final. */
export const waitsForGas = (e: unknown): e is RelayBudgetError & { cap: bigint } =>
  e instanceof RelayBudgetError && (e.reason === "fee" || e.reason === "cost") &&
  e.cap !== undefined;

/** Pin every cost-bearing field before signing. A later RPC estimate or a wallet's
 * state-dependent signature cannot raise the amount the sponsor authorizes. */
export function ballotRelayBudget(
  estimate: bigint,
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
) {
  if (estimate <= 0n || estimate > BALLOT_RELAY_GAS) throw new RelayBudgetError("gas");
  const padded = (estimate * 120n + 99n) / 100n;
  const gas = padded > BALLOT_RELAY_GAS ? BALLOT_RELAY_GAS : padded;
  const { maxFeePerGas, maxPriorityFeePerGas } = fees;
  if (maxFeePerGas <= 0n || maxPriorityFeePerGas < 0n || maxPriorityFeePerGas > maxFeePerGas) {
    throw new RelayBudgetError("quote");
  }
  // The price this ballot can be sent at: 7 gwei, less when its gas would cost more.
  const byCost = BALLOT_RELAY_COST / gas;
  const cap = byCost < BALLOT_RELAY_FEE ? byCost : BALLOT_RELAY_FEE;
  if (maxFeePerGas > BALLOT_RELAY_FEE) throw new RelayBudgetError("fee", cap);
  if (gas * maxFeePerGas > BALLOT_RELAY_COST) throw new RelayBudgetError("cost", cap);
  return { gas, maxFeePerGas, maxPriorityFeePerGas };
}
