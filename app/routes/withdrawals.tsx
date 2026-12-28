import { useState } from "react";
import { Link } from "react-router";
import PageMain from "~/components/layout/PageMain";
import { Button } from "~/components/ui/Button";
import Skeleton from "~/components/ui/Skeleton";
import {
  DeadlineNote,
  ExchangeNote,
  GiveQuestion,
  GREEN_PANEL,
  PhaseStatus,
  StandingChip,
  useNowSecs,
} from "~/components/withdrawals/parts";
import { useWalletPicker } from "~/context/wallet-picker";
import { useWithdraw, type WithdrawPhase } from "~/hooks/use-withdraw";
import { useDonorAddress, useWithdrawals } from "~/hooks/use-withdrawals";
import { errorMessage } from "~/lib/api";
import { dayTimeZone, dt, plural, shortAddr } from "~/lib/format";
import { explorerTx, shownAmount, sumsOf, usdCents, usdOf } from "~/lib/withdrawals";
import { cn } from "~/lib/utils";
import {
  giftTo,
  type Standing,
  standing,
  type Withdrawal,
  type Withdrawals as Data,
} from "@shared/withdrawals";
import { initiativePath } from "@shared/initiative-path";
import { generateMeta } from "~/utils/meta";

export function meta() {
  return generateMeta({ title: "Your withdrawals", url: "/withdrawals", noIndex: true });
}

type Row = { item: Withdrawal; standing: Standing };

/** Every donation the connected wallet can take back or give to its team (to TheDAO without
 * one), and those done. */
export default function Withdrawals() {
  const address = useDonorAddress();
  const { data, error, refetch } = useWithdrawals(address);
  const { openWalletPicker } = useWalletPicker();
  const now = useNowSecs();
  return (
    <PageMain detail className="min-h-[60vh]">
      <h1 className="m-0 font-inter-tight text-[clamp(30px,4vw,40px)] font-medium leading-[1.15] tracking-[-.02em]">
        Your withdrawals
      </h1>
      <p className="mb-6 mt-3 max-w-[620px] text-[15px] leading-[1.65] text-white/[.82] [text-wrap:pretty]">
        TheDAO is returning donations to initiatives the vote did not fund. For each one, take yours
        back or give it to the team, or to TheDAO when there is no team.
      </p>
      {!data
        ? error
          ? (
            <div className="panel flex flex-col items-start gap-3">
              <p className="m-0" role="alert">{errorMessage(error)}</p>
              <Button onClick={() => void refetch()}>Try again</Button>
            </div>
          )
          : <Skeleton className="h-44" />
        : !data.contract
        ? (
          <section className="panel p-6">
            <Headline>Withdrawals are not open yet.</Headline>
          </section>
        )
        : !address
        ? (
          <section
            aria-label="Connect"
            className={cn(GREEN_PANEL, "flex flex-col items-start gap-3.5 p-6")}
          >
            <Headline>Connect the wallet you donated from.</Headline>
            <Button variant="primary" onClick={openWalletPicker}>Connect wallet</Button>
            {now < data.deadline
              ? <DeadlineNote at={data.deadline} now={now} lead="Open until" />
              : <p className="m-0 small">Withdrawals closed on {dt(data.deadline)}.</p>}
            <ExchangeNote />
          </section>
        )
        : data.items.length === 0
        ? (
          <section
            aria-label="No donations"
            className="panel flex flex-col items-start gap-2.5 p-6"
          >
            <Headline>Nothing to withdraw from this wallet.</Headline>
            <p className="m-0 max-w-[560px] text-[14px] leading-[1.6] text-white/[.82]">
              Only the address that sent a donation can withdraw it, and only from initiatives the
              vote did not fund. If you used another wallet, switch to that one.
            </p>
            <Button onClick={openWalletPicker}>Switch wallet</Button>
          </section>
        )
        : <Donations key={address} address={address} data={data} now={now} />}
    </PageMain>
  );
}

const Headline = ({ children }: { children: React.ReactNode }) => (
  <p className="m-0 font-inter-tight text-[20px] font-semibold leading-[1.35]">{children}</p>
);

function Donations({ address, data, now }: { address: string; data: Data; now: number }) {
  const { phase, busy, withdraw, give, clear } = useWithdraw(address, data);
  const [asking, setAsking] = useState<string | null>(null);
  const rows: Row[] = data.items.map((item) => ({
    item,
    standing: standing(item, data.deadline, now),
  }));
  const open = rows.filter((r) => r.standing.state === "open")
    .sort((a, b) => (usdOf(b.standing.tokens) ?? 0) - (usdOf(a.standing.tokens) ?? 0));
  const done = rows.filter((r) => r.standing.state !== "open");
  const ready = data.paused ? [] : open.flatMap((r) => r.standing.tokens).filter((t) => t.ready);
  const all = open.flatMap((r) => r.standing.tokens);
  // What one transaction takes now; all of it while paused.
  const taken = ready.length ? ready : all;
  const later = all.filter((t) => !taken.includes(t));
  const total = usdOf(taken);
  const send = (from: Row[]) =>
    void withdraw(from.map((r) => ({ slug: r.item.slug, tokens: r.standing.tokens })));
  const waitingAll = open.length > 1 && (phase.kind === "wallet" || phase.kind === "sent") &&
    phase.slugs.length > 1;
  // A one-initiative withdrawal says how it goes on its own row.
  const rowPhase = (slug: string): WithdrawPhase =>
    phase.kind !== "idle" && phase.slugs.length === 1 && phase.slugs[0] === slug
      ? phase
      : { kind: "idle" };
  return (
    <>
      {open.length > 0
        ? (
          <>
            <section
              aria-label="Ready to withdraw"
              className={cn(GREEN_PANEL, "flex flex-wrap items-center gap-x-10 gap-y-5 p-6")}
            >
              <div className="flex min-w-0 flex-[999_1_400px] flex-col gap-1.5 max-[500px]:flex-[1_1_100%]">
                <h2 className="k mb-0">Ready to withdraw</h2>
                <p className="m-0 tnum font-inter-tight text-[34px] font-bold leading-[1.2]">
                  {total === null ? sumsOf(taken) : usdCents(total)}{" "}
                  <span className="text-[15px] font-normal text-white/[.82]">
                    from {plural(
                      open.filter((r) => r.standing.tokens.some((t) => taken.includes(t))).length,
                      "initiative",
                    )}
                  </span>
                </p>
                {total !== null && (
                  <p className="m-0 text-[14px] leading-[1.6] text-white/[.86]">{sumsOf(taken)}</p>
                )}
                {later.length > 0 && (
                  <p className="m-0 small text-white/[.78]">
                    Not ready yet: {sumsOf(later)}. Check back soon.
                  </p>
                )}
              </div>
              <div className="flex flex-[1_1_290px] flex-col gap-2">
                <Button
                  variant="primary"
                  loading={waitingAll}
                  disabled={busy || !ready.length}
                  onClick={() => send(open)}
                >
                  {waitingAll
                    ? phase.kind === "sent" ? "Waiting for Ethereum…" : "Waiting for your wallet…"
                    : "Withdraw everything"}
                </Button>
                <p className="m-0 small text-white/[.78]">
                  {ready.length
                    ? "One transaction for all of it. You pay the network fee."
                    : "Withdrawals are paused for now. Your donations have not moved. Check back soon."}
                </p>
              </div>
              <div className="flex flex-[1_1_100%] flex-col gap-3">
                {phase.kind !== "idle" && phase.slugs.length > 1 && <PhaseStatus phase={phase} />}
                <DeadlineNote at={data.deadline} now={now} />
              </div>
            </section>
            <ul className="m-0 mt-4 flex list-none flex-col gap-3 p-0">
              {open.map((r) => {
                const { slug, team } = r.item;
                const held = data.paused || !r.standing.tokens.some((t) => t.ready);
                return (
                  <DonationRow key={slug} row={r} deadline={data.deadline}>
                    {asking !== slug && (
                      <div className="flex flex-[1_1_290px] gap-2">
                        <Button
                          sm
                          className="min-h-11 flex-1"
                          aria-label={`Withdraw from ${r.item.title}`}
                          disabled={busy || held}
                          onClick={() => send([r])}
                        >
                          Withdraw
                        </Button>
                        <Button
                          sm
                          variant="ghost"
                          className="min-h-11 flex-[1.3]"
                          aria-label={team
                            ? `Give to the team of ${r.item.title}`
                            : `Give to TheDAO what you sent to ${r.item.title}`}
                          disabled={busy || held}
                          onClick={() => {
                            clear();
                            setAsking(slug);
                          }}
                        >
                          Give to {team ? "the team" : "TheDAO"}
                        </Button>
                      </div>
                    )}
                    <RowStatus phase={rowPhase(slug)} />
                    {asking === slug && (
                      <div className="flex-[1_1_100%]">
                        <GiveQuestion
                          team={team}
                          signing={phase.kind === "signing"}
                          onGive={() => void give(r.item).then(() => setAsking(null))}
                          onCancel={() => {
                            clear();
                            setAsking(null);
                          }}
                        />
                      </div>
                    )}
                  </DonationRow>
                );
              })}
            </ul>
          </>
        )
        : (
          <section aria-label="Nothing left" className={cn(GREEN_PANEL, "p-6")}>
            <Headline>Nothing left to withdraw.</Headline>
            <p className="m-0 mt-1.5 text-[14px] leading-[1.6] text-white/[.82]">
              {done.some((r) => r.standing.state === "closed")
                ? `Withdrawals closed on ${dt(data.deadline)}.`
                : "You have decided on every donation sent from this wallet."}
            </p>
          </section>
        )}
      {done.length > 0 && (
        <>
          <h2 className="h2 mb-3 mt-[34px]">Done</h2>
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {done.map((r) => {
              const { slug, title } = r.item;
              const state = r.standing.state as Exclude<Standing["state"], "open">;
              const tx = r.standing.tokens.find((t) => t.paid)?.paid?.tx;
              return (
                <DonationRow key={slug} row={r} deadline={data.deadline}>
                  <div className="flex flex-[1_1_290px] flex-wrap items-center justify-between gap-2.5">
                    <StandingChip state={state} />
                    {state === "queued" && (
                      <Button
                        sm
                        variant="ghost"
                        className="min-h-11"
                        aria-label={`Withdraw from ${title} instead`}
                        disabled={busy || data.paused || !r.standing.tokens.some((t) => t.ready)}
                        onClick={() => send([r])}
                      >
                        Withdraw instead
                      </Button>
                    )}
                    {tx && (
                      <a className="small" href={explorerTx(tx)} target="_blank" rel="noopener">
                        View transaction
                      </a>
                    )}
                  </div>
                  <RowStatus phase={rowPhase(slug)} />
                </DonationRow>
              );
            })}
          </ul>
        </>
      )}
    </>
  );
}

const RowStatus = ({ phase }: { phase: WithdrawPhase }) =>
  phase.kind === "idle" ? null : (
    <div className="flex-[1_1_100%]">
      <PhaseStatus phase={phase} />
    </div>
  );

function DonationRow(
  { row: { item, standing: s }, deadline, children }: {
    row: Row;
    deadline: number;
    children: React.ReactNode;
  },
) {
  const usd = usdOf(s.tokens);
  return (
    <li className="panel flex flex-wrap items-center gap-x-7 gap-y-3.5">
      <div className="flex min-w-0 flex-[999_1_300px] flex-col gap-[5px] max-[500px]:flex-[1_1_100%]">
        <Link
          to={initiativePath(item)}
          className="font-inter-tight text-[16px] font-semibold leading-[1.35] text-white"
        >
          {item.title}
        </Link>
        <span className="small text-white/[.78]">{rowText(item, s, deadline)}</span>
      </div>
      <div className="flex flex-[1_1_190px] flex-col gap-0.5">
        {s.tokens.map((t) => (
          <span
            key={`${t.id}:${t.index}`}
            className="tnum font-inter-tight text-[15px] font-semibold leading-[1.45]"
          >
            {shownAmount(t)} {t.symbol}
          </span>
        ))}
        {usd !== null && <span className="tnum small text-white/[.78]">{usdCents(usd)}</span>}
      </div>
      {children}
    </li>
  );
}

/** What a row says under its title. */
function rowText(item: Withdrawal, s: Standing, deadline: number): string {
  const paid = s.tokens.find((t) => t.paid)?.paid;
  // The team the donor signed for, whoever the initiative names now; "" is TheDAO.
  const team = item.gift?.team ?? item.team;
  const to = giftTo(team);
  switch (s.state) {
    case "open":
      // What is open is given to the team it names now.
      return (item.team ? `Grant to ${item.team}` : "No team chosen yet") +
        (s.tokens.some((t) => t.wrapped !== "none") ? ". ETH comes back as WETH." : "");
    case "queued":
      return team
        ? `Goes to ${team}. You can still withdraw until the team is paid.`
        : `Goes to ${to} once withdrawals close. You can still withdraw until then.`;
    case "withdrawn":
      return "Back in your wallet" + (paid ? ` since ${dayTimeZone(paid.at)}` : "");
    case "given":
      return paid?.safe
        ? `Kept for ${to} in the initiative's Safe since ${dayTimeZone(paid.at)}`
        : !team && !paid
        ? `Given to ${to}`
        : `Paid to ${to}` + (paid ? ` on ${dayTimeZone(paid.at)}` : "");
    case "moved":
      return paid?.safe
        ? `Returned to the initiative's Safe on ${dayTimeZone(paid.at)}`
        : paid
        ? `Paid to ${shortAddr(paid.to)} on ${dayTimeZone(paid.at)}`
        : "Already paid. The payment can't be read from Ethereum right now";
    case "closed":
      return `Not withdrawn by ${dt(deadline)}, so it goes to TheDAO`;
  }
}
