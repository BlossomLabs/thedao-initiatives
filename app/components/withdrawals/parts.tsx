/** What the initiative's withdrawal box and the withdrawals page share. */
import { useEffect, useRef } from "react";
import { Clock } from "lucide-react";
import { Button } from "~/components/ui/Button";
import Status from "~/components/ui/Status";
import { useNow, utcTime } from "~/components/vote/When";
import type { WithdrawPhase } from "~/hooks/use-withdraw";
import { nearTime } from "~/lib/format";
import { openSupport } from "~/lib/support";
import { deadlineText, explorerTx } from "~/lib/withdrawals";
import { cn } from "~/lib/utils";
import { giftTo, type Standing } from "@shared/withdrawals";

export const LAST_DAY_SECS = 86_400;
export const GREEN_PANEL = "panel border-[rgba(92,183,90,.4)]";

/** Unix seconds, kept current so the deadline passes on an open page. */
export const useNowSecs = () => useNow(30_000) / 1000;

const CHIPS: Record<Exclude<Standing["state"], "open">, [string, string]> = {
  queued: ["Given", "st-approved"],
  given: ["Given", "st-approved"],
  withdrawn: ["Withdrawn", "st-approved"],
  moved: ["Paid", "st-approved"],
  closed: ["Closed", "st-archived"],
};

export function StandingChip({ state }: { state: Exclude<Standing["state"], "open"> }) {
  const [label, tone] = CHIPS[state];
  return <span className={cn("chip chip-badge flex-none", tone)}>{label}</span>;
}

/** The deadline and what happens at it; louder on its last day. */
export function DeadlineNote(
  { at, now, lead = "Withdraw by" }: { at: number; now: number; lead?: string },
) {
  const soon = at - now <= LAST_DAY_SECS;
  return (
    <div
      className={cn(
        "flex gap-[9px] rounded-[14px] border px-[13px] py-[11px] text-[12.5px] leading-[1.6]",
        soon
          ? "border-[rgba(240,180,41,.5)] text-[#ffe9b8]"
          : "border-white/[.16] text-white/[.86]",
      )}
    >
      <Clock aria-hidden="true" className="mt-0.5 size-4 flex-none" />
      <p className="m-0">
        <strong className="font-semibold text-white">
          {soon ? "Last day: closes " : `${lead} `}
          <time dateTime={new Date(at * 1000).toISOString()} title={utcTime(at)}>
            {soon ? nearTime(at, now) : deadlineText(at)}
          </time>.
        </strong>{" "}
        Anything left after that goes to TheDAO.
      </p>
    </div>
  );
}

const ALL_OF = (n: number) =>
  n === 1
    ? ""
    : n === 2
    ? " Both tokens come in this one transaction."
    : ` All ${n} tokens come in this one transaction.`;

/** What the wallet or the chain is being waited for, or what went wrong. */
export function PhaseStatus({ phase }: { phase: WithdrawPhase }) {
  if (phase.kind === "idle") return null;
  if (phase.kind === "error") return <Status kind="err">{phase.text}</Status>;
  if (phase.kind === "signing") {
    return <Status kind="wait">Sign the message in your wallet. It costs nothing.</Status>;
  }
  if (phase.kind === "wallet") {
    return (
      <Status kind="wait">
        Confirm the transaction in your wallet.{ALL_OF(phase.count)}
      </Status>
    );
  }
  return (
    <Status kind="wait">
      Sent. Waiting for Ethereum to confirm it.{" "}
      <a href={explorerTx(phase.hash)} target="_blank" rel="noopener">View transaction</a>
      <br />
      With a Safe, its owners confirm it there first. You can close this page.
    </Status>
  );
}

/** The question before a donation is signed over to the team, or to TheDAO without one. */
export function GiveQuestion(
  { team, signing, onGive, onCancel }: {
    team: string;
    signing: boolean;
    onGive: () => void;
    onCancel: () => void;
  },
) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  const title = `Give all of this to ${giftTo(team)}?`;
  return (
    <div
      ref={box}
      role="group"
      aria-label={title}
      tabIndex={-1}
      className="flex flex-col gap-3 rounded-[14px] border border-white/20 bg-black/[.14] p-3.5 outline-none"
    >
      <p className="m-0 font-inter-tight text-[15px] font-semibold leading-[1.35] text-white">
        {title}
      </p>
      <p className="m-0 small text-white/[.78]">
        There is no network fee, only a message to sign. You can change your mind until{" "}
        {team ? "the team is paid" : "withdrawals close"}.
      </p>
      <Button variant="primary" loading={signing} onClick={onGive}>
        {signing ? "Waiting for your wallet…" : "Sign and give"}
      </Button>
      <Button onClick={onCancel} disabled={signing}>Cancel</Button>
    </div>
  );
}

export function SupportLink({ children }: { children: React.ReactNode }) {
  return (
    <button
      type="button"
      className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-inherit underline hover:text-white"
      onClick={openSupport}
    >
      {children}
    </button>
  );
}

/** For a donation sent through an exchange: its address is the exchange's, not the donor's. */
export const ExchangeNote = () => (
  <p className="m-0 small text-white/[.78]">
    Donated from an exchange?{" "}
    <SupportLink>Write to support</SupportLink>: you need an address of your own to be paid.
  </p>
);
