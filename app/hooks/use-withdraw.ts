import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useWalletStore } from "~/context/wallet";
import { api, errorMessage } from "~/lib/api";
import { holdUpgrade } from "~/lib/app-upgrade";
import { patchWithdrawals, refetchWithdrawals } from "~/hooks/use-withdrawals";
import {
  giftMessage,
  sameLeaf,
  type Withdrawal,
  type Withdrawals,
  type WithdrawalToken,
} from "@shared/withdrawals";

export type WithdrawPhase =
  | { kind: "idle" }
  /** The wallet is asked to send: `slugs` are the initiatives in it. */
  | { kind: "wallet"; slugs: string[]; count: number }
  | { kind: "sent"; slugs: string[]; hash: string; leaves: WithdrawalToken[] }
  | { kind: "signing"; slugs: string[] }
  | { kind: "error"; slugs: string[]; text: string };

/** How often the chain is asked whether a sent withdrawal landed (a Safe's may take hours). */
const POLL_MS = 10_000;
/** Until the server's node has surely seen what this page saw. */
const SETTLE_MS = 15_000;

/** Withdrawing and giving, for the initiative's box and the withdrawals page. */
export function useWithdraw(address: string | null, data: Withdrawals | undefined) {
  const store = useWalletStore();
  const qc = useQueryClient();
  const [phase, setPhase] = useState<WithdrawPhase>({ kind: "idle" });
  const busy = phase.kind === "wallet" || phase.kind === "sent" || phase.kind === "signing";
  // Another wallet starts afresh, and an answer for the one before it changes nothing here.
  const run = useRef(0);
  useEffect(() => {
    setPhase({ kind: "idle" });
    return () => void run.current++;
  }, [address]);
  // The visitor may be away in their wallet: the page is not reloaded under them.
  useEffect(() => busy ? holdUpgrade() : undefined, [busy]);

  const sent = phase.kind === "sent" ? phase : null;
  useEffect(() => {
    if (!sent || !address) return;
    const timer = setInterval(() => void refetchWithdrawals(qc, address), POLL_MS);
    return () => clearInterval(timer);
  }, [sent, address, qc]);
  const landed = sent?.leaves.every((l) =>
    data?.items.some((w) => w.tokens.some((t) => sameLeaf(t, l) && t.status !== "open"))
  );
  useEffect(() => {
    if (!landed) return;
    run.current++; // Stops waiting for the receipt.
    setPhase({ kind: "idle" });
  }, [landed]);

  const start = () => {
    const mine = ++run.current;
    return (p: WithdrawPhase) => {
      if (run.current === mine) setPhase(p);
      return run.current === mine;
    };
  };
  /** Takes an error off the page; a wallet or a transaction still waited for stays. */
  const clear = () => setPhase((p) => p.kind === "error" ? { kind: "idle" } : p);

  /** One transaction for every token of these initiatives that is ready. */
  const withdraw = async (from: { slug: string; tokens: WithdrawalToken[] }[]) => {
    const leaves = from.flatMap((w) => w.tokens.filter((t) => t.ready));
    if (busy || !address || !data?.contract || !leaves.length) return;
    const slugs = from.filter((w) => w.tokens.some((t) => t.ready)).map((w) => w.slug);
    const set = start();
    set({ kind: "wallet", slugs, count: leaves.length });
    let tx: typeof import("~/lib/withdraw-tx") | undefined;
    try {
      tx = await import("~/lib/withdraw-tx");
      const hash = await tx.sendWithdrawal(store, address, data.contract, leaves);
      const sentPhase: WithdrawPhase = { kind: "sent", slugs, hash, leaves };
      if (!set(sentPhase)) return;
      let result = await tx.withdrawalResult(store, hash);
      // No node has seen it yet, or none answered: the polling above sees it land, and this
      // sees it fail.
      while (result.kind === "unknown") {
        await new Promise((r) => setTimeout(r, POLL_MS));
        if (!set(sentPhase)) return;
        result = await tx.withdrawalResult(store, hash);
      }
      if (result.kind !== "done") {
        set({
          kind: "error",
          slugs,
          text: result.kind === "cancelled"
            ? "The transaction was cancelled in your wallet. Nothing was withdrawn."
            : "The transaction failed on Ethereum. Nothing was withdrawn.",
        });
        return;
      }
      const paid = {
        tx: result.tx,
        at: Math.floor(Date.now() / 1000),
        to: address.toLowerCase(),
        safe: false,
      };
      patchWithdrawals(qc, address, (w) => ({
        ...w,
        items: w.items.map((item) => ({
          ...item,
          tokens: item.tokens.map((t) =>
            leaves.some((l) => sameLeaf(l, t)) ? { ...t, status: "withdrawn", paid } : t
          ),
        })),
      }));
      // Also when its initiative was closed meanwhile, and is no longer in the list.
      set({ kind: "idle" });
      setTimeout(() => void refetchWithdrawals(qc, address), SETTLE_MS);
    } catch (e) {
      set({ kind: "error", slugs, text: (tx?.withdrawalError ?? errorMessage)(e) });
    }
  };

  /** Signs the donation over to the team. No transaction: TheDAO pays the team later. */
  const give = async (w: Withdrawal): Promise<void> => {
    if (busy || !address || !data?.contract) return;
    const slugs = [w.slug];
    const set = start();
    set({ kind: "signing", slugs });
    let tx: typeof import("~/lib/withdraw-tx") | undefined;
    try {
      tx = await import("~/lib/withdraw-tx");
      const { connector, address: account } = await tx.readyWallet(store, address);
      const signedAt = Math.floor(Date.now() / 1000);
      const tokens = w.tokens.filter((t) => t.status === "open");
      const signature = await store.signMessage({
        message: giftMessage({ ...w, account, contract: data.contract, signedAt, tokens }),
        account,
        connector,
      });
      await api("/api/withdrawals/gifts", {
        json: { slug: w.slug, address: account, signedAt, signature },
      });
      const gift = {
        signedAt,
        team: w.team,
        leaves: tokens.map(({ id, index }) => ({ id, index })),
      };
      patchWithdrawals(qc, address, (all) => ({
        ...all,
        items: all.items.map((x) => x.slug === w.slug ? { ...x, gift } : x),
      }));
      set({ kind: "idle" });
    } catch (e) {
      set({ kind: "error", slugs, text: (tx?.withdrawalError ?? errorMessage)(e) });
    }
  };

  return { phase, busy, withdraw, give, clear };
}
