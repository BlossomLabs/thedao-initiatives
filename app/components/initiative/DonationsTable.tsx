import { useState } from "react";
import SectionHeading from "~/components/layout/SectionHeading";
import Identity from "~/components/wallet/Identity";
import type { Donation, LedgerStatus, SwapGroup } from "~/lib/api-types";
import { ago, dt, shortAddr, usd } from "~/lib/format";

/** Last saved check; refreshes are driven by visitors rather than a schedule. */
export function ledgerLine(l: LedgerStatus | null | undefined): string {
  if (!l) return "";
  const within = l.intervalMinutes
    ? ` Refreshes when viewed after ${l.intervalMinutes} minutes.`
    : "";
  if (l.checkedAt === null) return "Not checked yet." + within;
  if (!l.ok) return `Last check ${ago(l.checkedAt)} failed. Showing saved donations; will retry.`;
  return `Checked ${ago(l.checkedAt)}.` + within;
}

const qty = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n < 100 ? 4 : 0 });
/** "1.5 WETH for 2,660 DAI"; only what came in when what was sold is unknown. */
const swapText = (sold: number | null, amount: number, g: SwapGroup) =>
  `${sold === null ? "" : `${qty(sold)} ${g.soldToken} `}for ${qty(amount)} ${g.token}`;

function TxLink({ txHash }: { txHash: string }) {
  return (
    <a href={`https://eth.blockscout.com/tx/${txHash}`} target="_blank" rel="noopener">
      {shortAddr(txHash)}
    </a>
  );
}

/** One row per swap: money that was already counted when it was given. */
function SwapRow({ swap }: { swap: SwapGroup }) {
  const [open, setOpen] = useState(false);
  const { parts } = swap;
  return (
    <>
      <tr className="text-muted">
        <td>{dt(parts.at(-1)!.at)}</td>
        <td colSpan={3}>Swapped {swapText(swap.sold, swap.amount, swap)}</td>
        <td className="mono">
          {parts.length === 1 ? <TxLink txHash={parts[0].txHash} /> : (
            <button
              type="button"
              className="cursor-pointer underline"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              {parts.length} trades
            </button>
          )}
        </td>
      </tr>
      {open && parts.map((p) => (
        <tr key={p.txHash} className="small text-muted">
          <td>{dt(p.at)}</td>
          <td colSpan={3} className="pl-6!">{swapText(p.sold, p.amount, swap)}</td>
          <td className="mono">
            <TxLink txHash={p.txHash} />
          </td>
        </tr>
      ))}
    </>
  );
}

export default function DonationsTable(
  { donations, swaps = [], ledger, updating = false }: {
    donations: Donation[];
    swaps?: SwapGroup[];
    ledger?: LedgerStatus | null;
    updating?: boolean;
  },
) {
  const line = ledgerLine(ledger);
  const rows = [
    ...donations.map((d) => ({ at: d.confirmedAt ?? d.createdAt, d, swap: undefined })),
    ...swaps.map((swap) => ({ at: swap.parts.at(-1)!.at, d: undefined, swap })),
  ].sort((a, b) => b.at - a.at);
  return (
    <>
      <SectionHeading count={donations.length}>On-chain donations</SectionHeading>
      {/* Screen readers only: a visible line would push the page down mid-refresh. */}
      {updating && <p className="sr-only" role="status">Updating donations…</p>}
      {line && <p className="m-0 mb-2 small dim">{line}</p>}
      {rows.length
        ? (
          <div className="tblbox" aria-busy={updating}>
            <table className="tbl">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Donor</th>
                  <th className="amt">Amount</th>
                  <th>Token</th>
                  <th>Tx</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ d, swap }) =>
                  swap ? <SwapRow key={swap.parts[0].txHash} swap={swap} /> : (
                    <tr
                      key={`${d.txHash}:${d.tokenAddress}`}
                      className="motion-safe:animate-in motion-safe:fade-in duration-500"
                    >
                      <td>{dt(d.confirmedAt)}</td>
                      <td>
                        {d.donor
                          ? (
                            <Identity
                              address={d.donor}
                              size={18}
                              nameClassName="text-[12.5px] font-normal text-white"
                            />
                          )
                          : <span className="mono">—</span>}
                      </td>
                      <td className="amt">{usd(d.amountUsd)}</td>
                      <td>{d.tokenSymbol}</td>
                      <td className="mono">
                        <TxLink txHash={d.txHash} />
                      </td>
                    </tr>
                  )
                )}
              </tbody>
            </table>
          </div>
        )
        : (
          <p className="text-muted">
            {ledger && ledger.checkedAt === null
              ? "No saved donations yet."
              : "No on-chain donations yet. Be the first."}
          </p>
        )}
    </>
  );
}
