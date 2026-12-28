import { useRef } from "react";
import { Check } from "lucide-react";
import {
  goalText,
  markReachedText,
  minimumOf,
  raiseSentence,
  reachedMark,
  shortMark,
  shownUsd,
  takesMoney,
} from "@shared/raise";
import Money from "~/components/ui/Money";
import { timeLeft, useNow, When } from "~/components/vote/When";
import { useLiveRaise } from "~/hooks/use-live-raise";
import { useMedia } from "~/hooks/use-media";
import type { Initiative, PageRaise, Summary } from "~/lib/api-types";
import { plural, usd } from "~/lib/format";
import { cn } from "~/lib/utils";
import StageBar, { endsStage } from "./StageBar";
import { useGoalCelebration } from "./useGoalCelebration";

const DAY_SECS = 86_400;

const TOTAL_LINE = "m-0 mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 font-inter-tight";
const TOTAL =
  "text-[54px] font-bold leading-[1.05] tracking-[-.02em] max-[600px]:text-[42px] max-[360px]:text-[36px]";

/** Whole days in words while a day or more is left, then "5h 12m", "12m 05s". */
function TimeLeft({ to }: { to: number }) {
  const secs = to - Math.floor(useNow() / 1000);
  return (
    <span role="timer" className="tnum">
      {secs >= DAY_SECS ? plural(Math.floor(secs / DAY_SECS), "day") : timeLeft(secs) ?? "0m 00s"}
    </span>
  );
}

function Fact(
  { label, value, note, className }: {
    label: string;
    value: React.ReactNode;
    note?: React.ReactNode;
    className?: string;
  },
) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-0.5", className)}>
      <span className="text-[13px] text-white/80">{label}</span>
      <strong className="text-[18px] font-bold leading-[1.4] max-[600px]:text-[16px]">
        {value}
      </strong>
      {note && <span className="text-[13px] text-soft">{note}</span>}
    </div>
  );
}

/** What a raise has raised: the total, the bar of its current stage, the last goal it
 * reached, and when it closes. */
export default function RaiseProgress(
  { id, raise: served, summary, status }: {
    id: string;
    raise: PageRaise;
    summary: Summary;
    /** Only an approved raise celebrates; an archived one without a result shows its total. */
    status: Initiative["status"];
  },
) {
  const raise = useLiveRaise(served, summary.total);
  const { state, final } = raise;
  // Closed: the total that was confirmed, whatever the ETH price does later.
  const total = state === "closed" && final ? final.totalUsd : summary.total;
  const reached = reachedMark(raise, total);
  const running = takesMoney(state) || state === "full";
  const line = useRef<HTMLDivElement>(null);
  const goal = useGoalCelebration(id, running && status === "approved" ? reached : -1, line);
  const still = useMedia("(prefers-reduced-motion: reduce)");
  // A stage just finished: its full bar first, then the next one from zero.
  const finished = goal !== null && !still && endsStage(raise, goal) ? goal : null;
  const reachedLine = !running || reached < 0
    ? null
    : state === "full"
    ? "This raise reached its maximum."
    : markReachedText(raise, goal ?? reached);
  const closedLine = state === "closing"
    ? "Closed. We're confirming the final total."
    : state === "closed"
    ? `This raise closed with ${usd(shownUsd(total))}.`
    : state === "missed"
    ? `This raise closed under ${shortMark(minimumOf(raise))}. No pledge comes due.`
    : null;
  if (status === "archived" && !final) {
    return (
      <section
        aria-label="Progress"
        className="panel px-7 py-[26px] max-[600px]:px-[22px] max-[600px]:py-5"
      >
        <p className={cn(TOTAL_LINE, "mb-0")}>
          <strong className={TOTAL}>
            <Money value={shownUsd(total)} />
          </strong>{" "}
          <span className="text-[17px] text-white/88">raised</span>
        </p>
      </section>
    );
  }
  return (
    <section
      aria-label="Progress"
      className="panel px-7 py-[26px] max-[600px]:px-[22px] max-[600px]:py-5"
    >
      <p className={TOTAL_LINE}>
        <strong className={TOTAL}>
          <Money value={shownUsd(total)} />
        </strong>{" "}
        <span className="text-[17px] text-white/88">
          {finished !== null ? "raised" : goalText(raise, total, state)}
        </span>
      </p>
      <StageBar
        raise={raise}
        total={total}
        label={raiseSentence(raise, total, state)}
        finished={finished}
        celebrating={goal}
      />
      {/* Always here, so a goal reached on an open page is announced. */}
      <div role="status" ref={line} className="w-fit">
        {reachedLine && (
          <p
            key={reachedLine}
            className={cn(
              "m-0 mt-2.5 inline-flex items-center gap-2 rounded-full border border-dao-green bg-dao-green/24 py-1.5 pl-2 pr-3.5 text-[15px] font-semibold leading-[1.4]",
              goal !== null && "animate-goal-press motion-reduce:animate-none",
            )}
          >
            <Check className="size-[18px] flex-none text-[#a5ecb0]" aria-hidden="true" />
            {reachedLine}
          </p>
        )}
        {closedLine && <p className="m-0 mt-3 text-[15px] font-semibold">{closedLine}</p>}
      </div>
      <div className="mt-[18px] grid grid-cols-3 gap-3 max-[380px]:grid-cols-2 border-t border-white/14 pt-4 font-inter-tight">
        {/* The final total has no parts: today's would no longer add up to it. */}
        {state !== "closed" && (
          <>
            <Fact label="Pledged" value={<Money value={shownUsd(summary.pledged)} />} />
            <Fact label="Donated" value={<Money value={shownUsd(summary.donated)} />} />
          </>
        )}
        {takesMoney(state)
          ? (
            <Fact
              label="Closes in"
              className="max-[380px]:col-span-full"
              value={<TimeLeft to={raise.closesAt} />}
              note={<When at={raise.closesAt} year />}
            />
          )
          : (
            <Fact
              label={state === "full" ? "Closes" : "Closed"}
              // An admin may close a full raise early.
              value={<When at={Math.min(raise.closesAt, final?.at ?? Infinity)} year />}
              className="max-[600px]:col-span-full"
            />
          )}
      </div>
    </section>
  );
}
