import { useState } from "react";
import { useNowSecs } from "~/components/withdrawals/parts";
import { Switch } from "@base-ui/react/switch";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import Crumbs from "~/components/layout/Crumbs";
import PageMain from "~/components/layout/PageMain";
import { Button } from "~/components/ui/Button";
import Skeleton from "~/components/ui/Skeleton";
import { sessionKey, useSession } from "~/context/session";
import { useAdminApi } from "~/hooks/use-admin-api";
import { api, errorMessage } from "~/lib/api";
import { dayTimeZone, plural, shortAddr } from "~/lib/format";
import { deadlineText, shownAmount, sumsOf } from "~/lib/withdrawals";
import type { Gift, WithdrawalsOverview, WithdrawalToken } from "@shared/withdrawals";
import { initiativePath } from "@shared/initiative-path";
import { generateMeta } from "~/utils/meta";

type GiftRow = Omit<Gift, "tokens"> & {
  tokens: (Gift["tokens"][number] & { status: WithdrawalToken["status"] | "gone" })[];
};

const STATUS: Record<GiftRow["tokens"][number]["status"], string> = {
  open: "To pay",
  given: "Paid",
  withdrawn: "Withdrawn by the donor",
  moved: "Paid",
  swept: "Closed",
  gone: "Changed since it was signed",
};

export function meta() {
  return generateMeta({ title: "Donor withdrawals", url: "/admin/withdrawals", noIndex: true });
}

type Row = WithdrawalsOverview["initiatives"][number];

/** Opening withdrawals per initiative, and the donations donors gave to the team, for the
 * Safe's owners to pay (#160). */
export default function AdminWithdrawals() {
  const { session } = useSession();
  const { data, error, refetch } = useQuery({
    queryKey: ["admin", "withdrawals", sessionKey(session)] as const,
    queryFn: ({ signal }) =>
      api<WithdrawalsOverview & { gifts: GiftRow[] }>("/api/admin/withdrawals", { signal }),
    enabled: Boolean(session?.isAdmin),
  });
  // Past the deadline nothing can be paid, unless the admin Safe extends it.
  const closed = useNowSecs() >= (data?.deadline || Infinity);
  // One given to TheDAO ("") needs no payment: it is in what is owed above.
  const gifts = (data?.gifts ?? []).filter((g) => g.team);
  // By the team each donor signed for: an initiative whose team changed has two payees.
  const groups = new Map<string, GiftRow[]>();
  for (const g of gifts) {
    const key = JSON.stringify([g.slug, g.team]);
    groups.set(key, [...(groups.get(key) ?? []), g]);
  }
  const teams = [...groups].map(([key, rows]) => ({
    key,
    slug: rows[0].slug,
    title: rows[0].title,
    team: rows[0].team,
    rows,
  }));
  // A gift whose donation changed has to be signed again: it would stop the whole payment.
  const payable = gifts.filter((g) => !g.tokens.some((t) => t.status === "gone"));
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify({ gifts: payable }, null, 2)], { type: "application/json" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = "gifts.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <PageMain detail>
      <Crumbs items={[{ label: "Initiatives", to: "/" }, { label: "Admin", to: "/admin" }]} />
      <h1 className="m-0 font-inter-tight text-[clamp(26px,4vw,40px)] font-medium tracking-[-.02em]">
        Donor withdrawals
      </h1>
      <p className="small dim mt-2.5 max-w-[720px]">
        Opening an initiative shows donors the withdrawal box on its page and ends its donations and
        pledges. Closing it hides the box; the contract still pays donors who call it directly.
        {data?.contract && ` Withdrawals close on ${deadlineText(data.deadline)}.`}
        {data?.paused && " The contract is paused: nobody can withdraw now."}
      </p>
      {error
        ? <p className="alert" role="alert">{errorMessage(error)}</p>
        : !data
        ? <Skeleton className="mt-4 h-40" />
        : (
          <>
            {data.initiatives.length
              ? (
                <ul className="m-0 mt-5 flex list-none flex-col gap-3 p-0">
                  {data.initiatives.map((x) => (
                    <OpenRow
                      key={x.id}
                      row={x}
                      onSaved={() => refetch()}
                    />
                  ))}
                </ul>
              )
              : (
                <p className="text-muted">
                  No trees on-chain in this version of the site yet: run{" "}
                  <code>claims-deploy --deployed</code> and{" "}
                  <code>--added</code>, then deploy the files they write.
                </p>
              )}
            <div className="mt-10 flex flex-wrap items-center justify-between gap-x-5 gap-y-3">
              <h2 className="h2 m-0">Donations given to teams</h2>
              <Button sm variant="ghost" onClick={download} disabled={!payable.length}>
                Download JSON
              </Button>
            </div>
            <p className="small dim mt-2.5 max-w-[720px]">
              These donors signed a message to give their donation to the team. Pay each team before
              withdrawals close: download the file, then run{" "}
              <code className="[overflow-wrap:anywhere]">
                deno task claims-deploy --pay-gifts gifts.json --slug &lt;slug&gt; --team
                &quot;&lt;team&gt;&quot; --to &lt;team address&gt;
              </code>{" "}
              to write the Safe's transaction. Ask the team for its address yourself: the site does
              not have it. Donations given to TheDAO need no payment: they go there with the rest
              once withdrawals close.
            </p>
            {!gifts.length && (
              <p className="text-muted">Nobody has given a donation to a team yet.</p>
            )}
            {teams.map((t) => {
              const due = closed
                ? []
                : t.rows.flatMap((g) => g.tokens.filter((x) => x.status === "open"));
              return (
                <section key={t.key} aria-label={`${t.title}: ${t.team}`} className="mt-7">
                  <h3 className="m-0 font-inter-tight text-[16px] font-semibold">
                    <Link to={`/initiative/${t.slug}`}>{t.title}</Link>
                  </h3>
                  <p className="small m-0 mt-1.5">
                    To {t.team}. {due.length ? `To pay: ${sumsOf(due)}.` : "Nothing left to pay."}
                  </p>
                  <div className="tblbox mt-3">
                    <table className="tbl">
                      <thead>
                        <tr>
                          <th>Donor</th>
                          <th>Donation</th>
                          <th>Signed</th>
                        </tr>
                      </thead>
                      <tbody>
                        {t.rows.map((g) => (
                          <tr key={g.account}>
                            <td title={g.account}>{shortAddr(g.account)}</td>
                            <td>
                              {g.tokens.map((x) => (
                                <div key={`${x.id}:${x.index}`}>
                                  {sumsOf([x])}{" "}
                                  <span className="small dim">
                                    {closed && x.status === "open"
                                      ? "Not paid in time"
                                      : STATUS[x.status]}
                                  </span>
                                </div>
                              ))}
                            </td>
                            <td className="small whitespace-nowrap">{dayTimeZone(g.signedAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              );
            })}
          </>
        )}
    </PageMain>
  );
}

/** "288 USDC still owed: 287 USDC to 1 donor, 1 USDC to the team from 1 donor". */
function owedText(t: Row["tokens"][number]): string {
  const sum = (amount: bigint) =>
    `${shownAmount({ amount: amount.toString(), decimals: t.decimals })} ${t.symbol}`;
  if (t.swept) return `${t.symbol}: closed, what was left went to TheDAO`;
  if (!t.left) return `${t.symbol}: everyone is paid (${plural(t.donors, "donor")})`;
  const given = BigInt(t.given.amount), kept = BigInt(t.kept.amount);
  const back = BigInt(t.owed) - given - kept;
  const donors = t.left - t.given.donors - t.kept.donors;
  const parts = [
    donors > 0 && `${sum(back)} to ${plural(donors, "donor")}`,
    t.given.donors > 0 && `${sum(given)} to the team from ${plural(t.given.donors, "donor")}`,
    t.kept.donors > 0 && `${sum(kept)} to TheDAO from ${plural(t.kept.donors, "donor")}`,
  ].filter(Boolean);
  return `${sum(BigInt(t.owed))} still owed: ${parts.join(", ")}`;
}

/** One initiative: what its Safe still owes, whether it can pay it, and the switch. */
function OpenRow({ row, onSaved }: { row: Row; onSaved: () => Promise<unknown> }) {
  const adminApi = useAdminApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const swept = row.tokens.some((t) => t.swept);
  const short = row.tokens.filter((t) => !t.ready && !t.swept).map((t) => t.symbol);
  const save = async (open: boolean) => {
    setBusy(true);
    setError("");
    try {
      await adminApi(`/api/admin/withdrawals/${row.id}`, { json: { open } });
      await onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="panel flex flex-wrap items-center gap-x-6 gap-y-3">
      <div className="min-w-[220px] flex-1">
        <Link
          to={initiativePath(row)}
          className="font-inter-tight text-[16px] font-semibold text-white"
        >
          {row.title}
        </Link>
        <ul className="small m-0 mt-1 list-none p-0">
          {row.tokens.map((t) => <li key={t.symbol}>{owedText(t)}</li>)}
        </ul>
        {short.length > 0 && (
          <p className="small m-0 mt-1 text-[#ffe9b8]">
            Its Safe has to hold and approve the {short.join(", ")} before everyone can be paid.
          </p>
        )}
        {error && <p className="small m-0 mt-1 text-[#ffd7d6]" role="alert">{error}</p>}
      </div>
      <div className="flex flex-none items-center gap-2.5 font-inter-tight text-[13px]">
        <span className={row.open ? "text-dao-green" : "text-muted"} aria-hidden="true">
          {row.open ? "Open" : "Closed"}
        </span>
        <Switch.Root
          checked={row.open}
          disabled={busy || (!row.open && (swept || short.length > 0))}
          onCheckedChange={(open) => void save(open)}
          aria-label={`Withdrawals from ${row.title}`}
          className="relative h-5 w-9 flex-none cursor-pointer rounded-full border-0 bg-white/15 p-0 transition-colors duration-150 data-[checked]:bg-dao-green data-[disabled]:cursor-default data-[disabled]:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dao-bright"
        >
          <Switch.Thumb className="block size-4 translate-x-0.5 rounded-full bg-white shadow transition-transform duration-150 data-[checked]:translate-x-[18px]" />
        </Switch.Root>
      </div>
    </li>
  );
}
