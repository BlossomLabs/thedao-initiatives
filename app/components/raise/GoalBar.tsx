import { nextMark, type RaiseFacts } from "@shared/raise";
import { cn } from "~/lib/utils";

/** How far a total is to a goal: 0 to 100 in tenths, rounded down (99.99% is not there yet). */
export const goalPct = (total: number, goalUsd: number): number =>
  Math.max(0, Math.min(100, Math.floor((total / goalUsd) * 1000 + 1e-6) / 10));

/** The site's bar (`Bar`) for the goal a raise is at. Its fill grows from zero each time it
 * is drawn for another total or goal. */
export default function GoalBar(
  { raise, total, label, big, finished = null, className }: {
    raise: RaiseFacts;
    total: number;
    /** What a screen reader hears. */
    label: string;
    big?: boolean;
    /** Show the goal just reached (a mark's index), full, instead of the next one. */
    finished?: number | null;
    className?: string;
  },
) {
  const goalUsd = finished !== null ? raise.marks[finished].usd : nextMark(raise, total).usd;
  const pct = finished !== null ? 100 : goalPct(total, goalUsd);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.floor(pct)}
      className={cn("bar", big && "bar-big", className)}
    >
      {total > 0 && (
        <i
          key={`${goalUsd}:${finished !== null ? "full" : Math.floor(total)}`}
          data-fill=""
          className="animate-stage-fill motion-reduce:animate-none"
          style={{ width: `${pct}%` }}
        />
      )}
    </div>
  );
}
