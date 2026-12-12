/** A withdrawal's transaction. Apart from the hook, so only a click loads the chain code. */
import { BaseError, ContractFunctionRevertedError } from "viem";
import { getPublicClient, simulateContract, switchChain, writeContract } from "wagmi/actions";
import { errorMessage } from "~/lib/api";
import { liveConnector, type WalletStore } from "~/lib/wallet-store";
import { WITHDRAW_ABI, type WithdrawalToken } from "@shared/withdrawals";

type Leaf = Pick<WithdrawalToken, "id" | "index" | "amount" | "proof">;

/** What the contract's refusals mean to the donor. */
const REFUSED: Record<string, string> = {
  AlreadyClaimed: "This donation was already withdrawn. Reload the page.",
  ClaimsClosed: "Withdrawals are closed.",
  PairSwept: "Withdrawals are closed.",
  EnforcedPause: "Withdrawals are paused for now. Try again later.",
  SanctionedRecipient: "This wallet cannot receive payments from TheDAO. Write to support.",
  InvalidProof: "The list of donations is being updated. Try again later.",
  UnknownTree: "The list of donations is being updated. Try again later.",
};

export function withdrawalError(e: unknown): string {
  const revert = e instanceof BaseError &&
    e.walk((x) => x instanceof ContractFunctionRevertedError);
  if (revert instanceof ContractFunctionRevertedError) {
    return REFUSED[revert.data?.errorName ?? ""] ??
      "The initiative's Safe could not pay this now. Try again later, or write to support.";
  }
  return errorMessage(e);
}

/** The wallet, connected to `account` and on Ethereum, or an error that says what to do. */
export async function readyWallet(store: WalletStore, account: string) {
  const wallet = await store.load();
  await wallet.restored.catch(() => {});
  const { address, status } = wallet.getConnection();
  if (status !== "connected" || !address) throw new Error("Connect your wallet first.");
  if (address.toLowerCase() !== account.toLowerCase()) {
    throw new Error("Your wallet account changed. Please try again.");
  }
  const connector = liveConnector(store.getSnapshot());
  if (wallet.getConnection().chainId !== 1) {
    await switchChain(wallet.config, { chainId: 1, connector });
  }
  return { config: wallet.config, connector, address };
}

/** Sends one transaction for all the leaves, after a dry run: a wallet is never asked to pay
 * for one that would fail. */
export async function sendWithdrawal(
  store: WalletStore,
  account: string,
  contract: `0x${string}`,
  leaves: Leaf[],
): Promise<`0x${string}`> {
  const { config, connector, address } = await readyWallet(store, account);
  const claims = leaves.map((l) => ({
    id: BigInt(l.id),
    index: BigInt(l.index),
    amount: BigInt(l.amount),
    proof: l.proof,
  }));
  const base = { address: contract, abi: WITHDRAW_ABI, account: address, chainId: 1 } as const;
  if (claims.length === 1) {
    const [c] = claims;
    const call = {
      ...base,
      functionName: "claim",
      args: [c.id, c.index, c.amount, c.proof],
    } as const;
    await simulateContract(config, call);
    return await writeContract(config, { ...call, connector });
  }
  const call = { ...base, functionName: "claimMany", args: [claims] } as const;
  await simulateContract(config, call);
  return await writeContract(config, { ...call, connector });
}

/** How the transaction ended; "unknown" when no node has seen it, as with a Safe, whose hash
 * is the Safe's own until its owners have confirmed. */
export async function withdrawalResult(
  store: WalletStore,
  hash: `0x${string}`,
): Promise<{ kind: "done"; tx: string } | { kind: "failed" | "cancelled" | "unknown" }> {
  const { config } = await store.load();
  const client = getPublicClient(config, { chainId: 1 });
  if (!client) return { kind: "unknown" };
  let cancelled = false;
  try {
    const receipt = await client.waitForTransactionReceipt({
      hash,
      timeout: 5 * 60_000,
      onReplaced: (r) => cancelled = r.reason !== "repriced",
    });
    if (cancelled) return { kind: "cancelled" };
    return receipt.status === "success"
      ? { kind: "done", tx: receipt.transactionHash }
      : { kind: "failed" };
  } catch {
    return { kind: "unknown" };
  }
}
