import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useSession } from "~/context/session";
import { useWallet } from "~/context/wallet";
import { api } from "~/lib/api";
import type { Withdrawals } from "@shared/withdrawals";

const withdrawalsKey = (address: string | null) =>
  ["withdrawals", address?.toLowerCase() ?? null] as const;

/** The wallet whose donations are shown: the connected one, or the signed-in one while a
 * returning visitor's wallet is still being restored. */
export function useDonorAddress(): string | null {
  const { address } = useWallet();
  const { session } = useSession();
  return address ?? session?.address ?? null;
}

/** What a wallet can withdraw, and the deadline (which nobody needs a wallet to read). */
export const useWithdrawals = (address: string | null, opts: { enabled?: boolean } = {}) =>
  useQuery({
    queryKey: withdrawalsKey(address),
    queryFn: ({ signal }) =>
      api<Withdrawals>(`/api/withdrawals${address ? `/${address}` : ""}`, {
        signal,
        passive: true,
      }),
    staleTime: 30_000,
    enabled: opts.enabled ?? true,
  });

export const refetchWithdrawals = (qc: QueryClient, address: string) =>
  qc.invalidateQueries({ queryKey: withdrawalsKey(address) });

/** What just happened here, before the server's node has seen it. */
export const patchWithdrawals = (
  qc: QueryClient,
  address: string,
  change: (w: Withdrawals) => Withdrawals,
) => qc.setQueryData<Withdrawals>(withdrawalsKey(address), (w) => w && change(w));
