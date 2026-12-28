/** A raise's money on the front page, in the words of its page (RaiseProgress): its card's
 * lines, and the cells of its row in the list. */
import { Check } from "lucide-react";
import {
  endedText,
  goalText,
  minimumOf,
  raiseSentence,
  reachedMark,
  shortMark,
  shownTotal,
  shownUsd,
  takesMoney,
} from "@shared/raise";
import Money from "~/components/ui/Money";
import { WhenDay } from "~/components/vote/When";
import type { PageRaise } from "~/lib/api-types";
import { pctText, usd } from "~/lib/format";
import { cn } from "~/lib/utils";
import GoalBar, { goalPct } from "./GoalBar";

interface Props {
  /** As it is now (useLiveRaise). */
  raise: PageRaise;
  /** What it raised so far (the card's summary). */
  total: number;
}

/** The small bar of the goal it is at. */
export function RaiseBar({ raise, total: raised, className }: Props & { className?: string }) {
  const total = shownTotal(raise, raised, raise.state);
  return (
    <GoalBar
      raise={raise}
      total={total}
      label={raiseSentence(raise, total, raise.state)}
      className={className}
    />
  );
}

/** Under its card's bar: "$1,100,000 raised. Next goal: $3,000,000", and when it closes; once
 * it takes no more money, how it ended. */
export function RaiseCardMoney({ raise, total: raised }: Props) {
  const total = shownTotal(raise, raised, raise.state);
  const ended = endedText(raise, total, raise.state);
  return (
    <div className="mt-2 flex flex-wrap justify-between gap-x-3 gap-y-1 text-[13px] text-white/80">
      <span>
        <b className="font-inter-tight font-medium text-white">
          <Money value={shownUsd(total)} />
        </b>{" "}
        {goalText(raise, total, raise.state)}
      </span>
      {takesMoney(raise.state)
        ? (
          <span className="whitespace-nowrap">
            Closes <WhenDay at={raise.closesAt} />
          </span>
        )
        : ended && <span className="basis-full">{ended}</span>}
    </div>
  );
}

/** Its row's percentage: of the minimum until that is reached, then the last goal it reached. */
export function RaiseRowProgress({ raise, total: raised }: Props) {
  const total = shownTotal(raise, raised, raise.state);
  const reached = reachedMark(raise, total);
  const pct = goalPct(total, minimumOf(raise));
  return (
    <span
      data-raise-progress=""
      className={cn(
        "inline-flex items-center gap-1",
        reached >= 0 || pct >= 1 ? "text-dao-green" : "text-white/40",
      )}
    >
      {reached < 0
        ? (
          <>
            {pctText(pct)} <span className="sr-only">of the minimum</span>
          </>
        )
        : (
          <>
            <Check className="size-[13px] flex-none" aria-hidden="true" />
            {shortMark(raise.marks[reached].usd)} <span className="sr-only">reached</span>
          </>
        )}
    </span>
  );
}

/** Its row's amount, over the goal it is at and when it closes. On phones, one line that wraps. */
export function RaiseRowMoney({ raise, total: raised }: Props) {
  const total = shownTotal(raise, raised, raise.state);
  // "raised. Next goal: $3,000,000" without its first word: the amount stands over it.
  const goal = goalText(raise, total, raise.state).replace(/^raised\.? /, "");
  const dot = (
    <span className="hidden text-white/50 @max-[720px]/list:inline" aria-hidden="true">·</span>
  );
  const part = "block text-[11.5px] @max-[720px]/list:inline @max-[720px]/list:text-[12px]";
  return (
    <span className="whitespace-normal text-white/80">
      <b className="font-medium text-white">{usd(shownUsd(total))}</b> {takesMoney(raise.state)
        ? (
          <>
            <span className={cn(part, "whitespace-nowrap")}>
              {goal.startsWith("of ") ? goal : <>{dot} {goal}</>}
            </span>{" "}
            {/* On a phone the three don't fit one line: this has its own, and no dot. */}
            <span className={cn(part, "whitespace-nowrap @max-[460px]/list:block")}>
              <span
                className="hidden text-white/50 @max-[720px]/list:inline @max-[460px]/list:hidden"
                aria-hidden="true"
              >
                ·{" "}
              </span>
              Closes <WhenDay at={raise.closesAt} />
            </span>
          </>
        )
        : (
          <span className={part}>
            {dot} {endedText(raise, total, raise.state) ?? goal}
          </span>
        )}
    </span>
  );
}
