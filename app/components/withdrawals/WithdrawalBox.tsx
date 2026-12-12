import { useState } from "react";
import { Link } from "react-router";
import { Button } from "~/components/ui/Button";
import Skeleton from "~/components/ui/Skeleton";
import { useWalletPicker } from "~/context/wallet-picker";
import { useWithdraw } from "~/hooks/use-withdraw";
import { useDonorAddress, useWithdrawals } from "~/hooks/use-withdrawals";
import { errorMessage } from "~/lib/api";
import { dayTimeZone, dt, shortAddr } from "~/lib/format";
import { explorerTx, shownAmount, usdCents, wrappedNote } from "~/lib/withdrawals";
import { cn } from "~/lib/utils";
import {
  giftTo,
  type Standing,
  standing,
  type Withdrawal,
  type WithdrawalToken,
} from "@shared/withdrawals";
import {
  DeadlineNote,
  ExchangeNote,
  GiveQuestion,
  GREEN_PANEL,
  PhaseStatus,
  StandingChip,
  useNowSecs,
} from "./parts";

const TITLE = "Withdraw your donation";

/**
 * On the page of an initiative the vote did not fund, in place of donating and pledging: what
 * the wallet sent, to take back or give to the team (to TheDAO without one) before the
 * deadline, and what it decided.
 */
export default function WithdrawalBox({ slug }: { slug: string }) {
  const address = useDonorAddress();
  const { data, error, refetch } = useWithdrawals(address);
  const { openWalletPicker } = useWalletPicker();
  const now = useNowSecs();
  const item = data?.items.find((w) => w.slug === slug);
  const closed = Boolean(data?.contract) && now >= data!.deadline;
  return (
    <section
      aria-label="Your donation"
      className={cn(
        GREEN_PANEL,
        "flex flex-col gap-3.5 shadow-[0_0_34px_rgba(92,183,90,.07)]",
      )}
    >
      {!data
        ? (
          <>
            <Title>{TITLE}</Title>
            {error
              ? (
                <>
                  <p className="m-0 small" role="alert">{errorMessage(error)}</p>
                  <Button onClick={() => void refetch()}>Try again</Button>
                </>
              )
              : <Skeleton className="h-32" />}
          </>
        )
        : item
        ? <Donation key={address} item={item} address={address!} now={now} />
        : closed
        ? (
          <>
            <Title>{TITLE}</Title>
            <p className="m-0 small text-white/[.78]">
              Withdrawals closed on {dt(data.deadline)}. What was left went to TheDAO.
            </p>
          </>
        )
        : address
        ? (
          <>
            <Title>{TITLE}</Title>
            <p className="m-0 font-inter-tight text-[15px] font-semibold leading-[1.4]">
              This wallet did not donate here.
            </p>
            <p className="m-0 small text-white/[.78]">
              Only the address that sent a donation can withdraw it. If you used another wallet,
              switch to that one.
            </p>
            <Button onClick={openWalletPicker}>Switch wallet</Button>
            <SeeAll />
          </>
        )
        : (
          <>
            <Title>{TITLE}</Title>
            <p className="m-0 small text-white/[.78]">
              The vote did not fund this initiative, so TheDAO is returning donations. Connect the
              wallet you donated from to see yours.
            </p>
            <Button variant="primary" onClick={openWalletPicker}>Connect wallet</Button>
            {data.contract && <DeadlineNote at={data.deadline} now={now} lead="Open until" />}
            <ExchangeNote />
          </>
        )}
    </section>
  );
}

const Title = ({ children }: { children: React.ReactNode }) => (
  <h2 className="k mb-0">{children}</h2>
);

const SeeAll = () => <Link className="small" to="/withdrawals">See all your withdrawals</Link>;

/** The wallet donated here: its tokens, and the one decision or what became of it. */
function Donation({ item, address, now }: { item: Withdrawal; address: string; now: number }) {
  const { data } = useWithdrawals(address);
  const { phase, busy, withdraw, give, clear } = useWithdraw(address, data);
  const [asking, setAsking] = useState(false);
  const { deadline, paused } = data!;
  const { state, tokens } = standing(item, deadline, now);
  // Nothing the Safe has approved yet reads the same to the donor as a pause.
  const held = paused || !tokens.some((t) => t.ready);
  const send = () => void withdraw([{ slug: item.slug, tokens }]);
  const waiting = phase.kind === "wallet" || phase.kind === "sent";

  if (state !== "open") {
    const tx = tokens.find((t) => t.paid)?.paid?.tx;
    return (
      <>
        <div className="flex items-center justify-between gap-3">
          <Title>Your donation</Title>
          <StandingChip state={state} />
        </div>
        <Outcome item={item} state={state} tokens={tokens} deadline={deadline} />
        <TokenList tokens={tokens} />
        {state === "queued" && (
          <>
            <p className="m-0 small text-white/[.78]">
              {held
                ? "Withdrawals are paused for now. Your donation has not moved."
                : `Changed your mind? You can still withdraw until ${
                  item.gift?.team ? "the team is paid" : "withdrawals close"
                }.`}
            </p>
            <PhaseStatus phase={phase} />
            <Button onClick={send} loading={waiting} disabled={held || busy}>
              {waiting ? "Waiting for your wallet…" : "Withdraw instead"}
            </Button>
          </>
        )}
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
          {tx && (
            <a className="small" href={explorerTx(tx)} target="_blank" rel="noopener">
              View transaction
            </a>
          )}
          <SeeAll />
        </div>
      </>
    );
  }
  return (
    <>
      <Title>{TITLE}</Title>
      <p className="m-0 small text-white/[.78]">
        {held
          ? "Withdrawals are paused for now. Your donation has not moved. Check back soon."
          : "The vote did not fund this initiative, so TheDAO is returning what you sent."}
      </p>
      <TokenList tokens={tokens} notReady={!held} />
      <DeadlineNote at={deadline} now={now} />
      <PhaseStatus phase={phase} />
      {asking
        ? (
          <GiveQuestion
            team={item.team}
            signing={phase.kind === "signing"}
            onGive={() => void give(item)}
            onCancel={() => {
              clear();
              setAsking(false);
            }}
          />
        )
        : (
          <>
            <div className="flex flex-col gap-2.5">
              <Button variant="primary" onClick={send} loading={waiting} disabled={held || busy}>
                {phase.kind === "sent"
                  ? "Waiting for Ethereum…"
                  : waiting
                  ? "Waiting for your wallet…"
                  : "Withdraw to my wallet"}
              </Button>
              <Button
                disabled={held || busy}
                onClick={() => {
                  clear();
                  setAsking(true);
                }}
              >
                Give it to {item.team ? "the team" : "TheDAO"}
              </Button>
            </div>
            {!held && !waiting && (
              <p className="m-0 small text-white/[.78]">
                Withdrawing is one transaction and you pay the network fee. Giving is free: you only
                sign a message.
              </p>
            )}
          </>
        )}
    </>
  );
}

/** What became of a donation, in a headline and a line. */
function Outcome(
  { item, state, tokens, deadline }: {
    item: Withdrawal;
    state: Exclude<Standing["state"], "open">;
    tokens: WithdrawalToken[];
    deadline: number;
  },
) {
  const [title, line] = outcomeText(item, state, tokens, deadline);
  return (
    <div className="flex flex-col gap-1">
      <p className="m-0 font-inter-tight text-[16px] font-semibold leading-[1.35]">{title}</p>
      {line && <p className="m-0 small text-white/[.78]">{line}</p>}
    </div>
  );
}

function outcomeText(
  item: Withdrawal,
  state: Exclude<Standing["state"], "open">,
  tokens: WithdrawalToken[],
  deadline: number,
): [string, string] {
  const paid = tokens.find((t) => t.paid)?.paid;
  // The team the donor signed for, whoever the initiative names now; "" is TheDAO.
  const team = item.gift?.team ?? item.team;
  const to = giftTo(team);
  switch (state) {
    case "withdrawn":
      return [
        "It is back in your wallet.",
        paid ? `Sent to ${shortAddr(paid.to)} on ${dayTimeZone(paid.at)}.` : "",
      ];
    case "queued":
      return [
        `Thank you. It goes to ${to}.`,
        `You signed on ${dayTimeZone(item.gift!.signedAt)}. ` +
        (team
          ? `TheDAO pays the team before withdrawals close on ${dt(deadline)}.`
          : `TheDAO receives it once withdrawals close on ${dt(deadline)}.`),
      ];
    case "given":
      return paid?.safe
        ? [
          `Thank you. It goes to ${to}.`,
          `Kept for ${team ? "the team" : to} in the initiative's Safe since ${
            dayTimeZone(paid.at)
          }.`,
        ]
        : !team && !paid
        ? [`Thank you. It goes to ${to}.`, `Withdrawals closed on ${dt(deadline)}.`]
        : [
          `${team ? "The team" : to} has it. Thank you.`,
          paid ? `Paid to ${to} on ${dayTimeZone(paid.at)}.` : "",
        ];
    case "moved":
      if (!paid) {
        return [
          "This donation was already paid.",
          "The payment can't be read from Ethereum right now. Check back soon.",
        ];
      }
      return paid.safe
        ? [
          "It was returned to the initiative's Safe.",
          `TheDAO returned it on ${dayTimeZone(paid.at)}.`,
        ]
        : [
          "It was paid to another address.",
          `TheDAO sent it to ${shortAddr(paid.to)} on ${dayTimeZone(paid.at)}.`,
        ];
    case "closed":
      return [
        `Withdrawals closed on ${dt(deadline)}.`,
        item.gift
          ? "It was not paid to the team in time, so it goes to TheDAO."
          : "You did not withdraw this donation in time, so it goes to TheDAO.",
      ];
  }
}

function TokenList(
  { tokens, notReady = false }: {
    tokens: WithdrawalToken[];
    /** Say which tokens can't be paid yet, when others can. */
    notReady?: boolean;
  },
) {
  return (
    <ul className="m-0 flex list-none flex-col p-0">
      {tokens.map((t) => {
        const note = notReady && !t.ready
          ? "Not ready to withdraw yet. Check back soon."
          : wrappedNote(t);
        return (
          <li
            key={`${t.id}:${t.index}`}
            className="flex flex-col border-0 border-t border-solid border-white/10 py-[9px]"
          >
            <span className="flex items-baseline justify-between gap-3">
              <span className="tnum font-inter-tight text-[17px] font-semibold leading-[1.4] [overflow-wrap:anywhere]">
                {shownAmount(t)} <span className="font-normal text-white/80">{t.symbol}</span>
              </span>
              {t.usd !== null && (
                <span className="tnum text-[12.5px] text-white/[.78]">{usdCents(t.usd)}</span>
              )}
            </span>
            {note && <span className="text-[12px] leading-[1.5] text-white/[.74]">{note}</span>}
          </li>
        );
      })}
    </ul>
  );
}
