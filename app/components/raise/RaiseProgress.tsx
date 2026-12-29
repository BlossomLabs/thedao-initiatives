import { useRef } from "react";
import { Check } from "lucide-react";
import {
  endedText,
  goalNote,
  markReachedText,
  nextMark,
  raiseSentence,
  reachedMark,
  shownTotal,
  shownUsd,
  takesMoney,
} from "@shared/raise";
import Money from "~/components/ui/Money";
import { localTime, timeLeft, useNow, When } from "~/components/vote/When";
import { useLiveRaise } from "~/hooks/use-live-raise";
import { useMedia } from "~/hooks/use-media";
import type { Initiative, PageRaise, Summary } from "~/lib/api-types";
import { dt, pctText, plural, usd } from "~/lib/format";
import { cn } from "~/lib/utils";
import GoalBar, { goalPct } from "./GoalBar";
import { useGoalCelebration } from "./useGoalCelebration";

const DAY_SECS = 86_400;

/** As the total of every initiative (FundingHead). */
const TOTAL_LINE = "m-0 font-inter-tight text-[26px] font-light";

/** Whole days in words while a day or more is left, then "5h 12m", "12m 05s". */
function TimeLeft({ to }: { to: number }) {
  const secs = to - Math.floor(useNow() / 1000);
  return (
    <span role="timer" className="tnum">
      {secs >= DAY_SECS ? plural(Math.floor(secs / DAY_SECS), "day") : timeLeft(secs) ?? "0m 00s"}
    </span>
  );
}

/** "**$900** pledged by backers", as under every initiative's bar. */
const Part = ({ value, children }: { value: React.ReactNode; children: React.ReactNode }) => (
  <span>
    <b className="text-white">{value}</b> {children}
  </span>
);

/** The foot of the box: the last goal reached, on green, and what the raise says about its
 * goals, its first sentence the strongest. */
function Strong({ children }: { children: string }) {
  return <b className="font-semibold text-white">{children}</b>;
}

function Strip(
  { reached, note, pressed }: { reached: string | null; note: string; pressed: boolean },
) {
  // What the note has in **asterisks** is strong; with none, its first sentence is.
  const marked = note.split(/\*\*(.+?)\*\*/);
  const [, first, rest] = /^(.+?[.!?])\s+(.+)$/.exec(note) ?? [null, note, ""];
  return (
    <div
      className={cn(
        "mt-5 flex items-center gap-3.5 border-t px-6 py-4 font-inter-tight text-[17px] leading-[1.4]",
        reached ? "border-dao-green/50 bg-dao-green/24" : "border-white/10 bg-[#0a1c2c]/30",
      )}
    >
      {reached && (
        <span
          className={cn(
            "flex size-8 flex-none items-center justify-center rounded-full bg-[#0a1c2c]/35",
            pressed && "animate-goal-press motion-reduce:animate-none",
          )}
        >
          <Check className="size-[17px] text-dao-bright" strokeWidth={3} aria-hidden="true" />
        </span>
      )}
      <div className="min-w-0">
        {reached && (
          <p className={cn("m-0 font-semibold", note && "mb-0.5 text-[13px]")}>{reached}</p>
        )}
        {note && (
          <p data-goal-note="" className="m-0 text-soft">
            {marked.length > 1
              ? marked.map((part, i) => i % 2 ? <Strong key={i}>{part}</Strong> : part)
              : (
                <>
                  <Strong>{first}</Strong>
                  {/* On its own line where both don't fit. */}
                  {rest && (
                    <>
                      {" "}
                      <span className="inline-block">{rest}</span>
                    </>
                  )}
                </>
              )}
          </p>
        )}
      </div>
    </div>
  );
}

/** What a raise has raised: the site's usual total and bar, for the goal it is at, then
 * when it closes and the last goal it reached. */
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
  const total = shownTotal(raise, summary.total, state);
  const reached = reachedMark(raise, total);
  const running = takesMoney(state) || state === "full";
  const line = useRef<HTMLDivElement>(null);
  const goal = useGoalCelebration(id, running && status === "approved" ? reached : -1, line);
  const still = useMedia("(prefers-reduced-motion: reduce)");
  // A goal just reached: its full bar first, then the next goal's from zero.
  const finished = goal !== null && !still && goal < raise.marks.length - 1 ? goal : null;
  const ended = endedText(raise, total, state);
  const reachedLine = !running || reached < 0
    ? null
    : ended ?? markReachedText(raise, goal ?? reached);
  const closedLine = running ? null : ended;
  const amount = (
    <b className="font-bold">
      <Money value={shownUsd(total)} />
    </b>
  );
  if (status === "archived" && !final) {
    return (
      <section aria-label="Progress" className="panel mt-2 px-6">
        <p className={TOTAL_LINE}>
          {amount} <span className="text-muted">raised</span>
        </p>
      </section>
    );
  }
  const open = takesMoney(state);
  const goalUsd = finished !== null ? raise.marks[finished].usd : nextMark(raise, total).usd;
  const note = goalNote(raise, total, state);
  return (
    <section aria-label="Progress" className="panel mt-2 overflow-hidden px-6">
      <p className={TOTAL_LINE}>
        {amount} <span className="text-muted">{open ? `of ${usd(goalUsd)}` : "raised"}</span>
      </p>
      <GoalBar
        raise={raise}
        total={total}
        label={raiseSentence(raise, total, state)}
        big
        finished={finished}
      />
      <div className="mt-2.5 flex flex-wrap gap-x-[26px] gap-y-1.5 text-[13px] text-muted">
        {/* The final total has no parts: today's would no longer add up to it. */}
        {state !== "closed" && (
          <>
            <Part value={<Money value={shownUsd(summary.pledged)} />}>pledged by backers</Part>
            <Part value={<Money value={shownUsd(summary.donated)} />}>donated on-chain</Part>
          </>
        )}
        {open && (
          <Part value={pctText(finished !== null ? 100 : goalPct(total, goalUsd))}>of goal</Part>
        )}
        {open
          ? (
            // The date itself on hover, so the line stays one line.
            <time
              dateTime={new Date(raise.closesAt * 1000).toISOString()}
              title={`${dt(raise.closesAt)}, ${localTime(raise.closesAt, "none")}`}
            >
              Closes in{" "}
              <b className="text-white">
                <TimeLeft to={raise.closesAt} />
              </b>
            </time>
          )
          : (
            <span>
              {state === "full" ? "Closes" : "Closed"}{" "}
              {/* An admin may close a full raise early. */}
              <When at={Math.min(raise.closesAt, final?.at ?? Infinity)} year />
            </span>
          )}
      </div>
      {closedLine && <p className="m-0 mt-2.5 text-[14px] font-semibold">{closedLine}</p>}
      {/* Always here, so a goal reached on an open page is announced. */}
      <div role="status" ref={line} className="-mx-6 -mb-5">
        {(reachedLine || note) && (
          <Strip key={reachedLine} reached={reachedLine} note={note} pressed={goal !== null} />
        )}
      </div>
    </section>
  );
}
