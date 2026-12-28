import { Check } from "lucide-react";
import { currentStage, type RaiseFacts, reachedMark, shortMark } from "@shared/raise";
import { cn } from "~/lib/utils";

/** The mark ends a stage with another one after it: its full bar gives way to the next. */
export const endsStage = (r: RaiseFacts, i: number): boolean =>
  i < r.marks.length - 1 && r.marks[i].label !== r.marks[i + 1].label;

const clampPct = (x: number) => Math.max(0, Math.min(100, x));
const at = (x: number) => `${Number(x.toFixed(2))}%`;

/**
 * A raise's bar for the stage it is in, true to scale: one fill from zero to the total, and
 * a thin line at each goal still ahead inside it. `lg` has the amounts under it; `sm` is the
 * bar alone. The fill grows from zero each time it is drawn for another total or stage.
 */
export default function StageBar(
  { raise, total, label, size = "lg", finished = null, celebrating = null, className }: {
    raise: RaiseFacts;
    total: number;
    /** What a screen reader hears. */
    label: string;
    size?: "lg" | "sm";
    /** Show the finished stage that ends at this mark, full, instead of the current one. */
    finished?: number | null;
    /** The mark whose tick appears only once the bar is full. */
    celebrating?: number | null;
    className?: string;
  },
) {
  const reached = reachedMark(raise, total);
  const stage = currentStage(raise, total);
  const end = finished ?? stage.marks.length - 1;
  const endUsd = raise.marks[end].usd;
  const pct = finished !== null ? 100 : clampPct((total / endUsd) * 100);
  const marks = raise.marks.slice(0, end + 1);
  // The marks of this stage: those that share the last one's label.
  let first = end;
  while (first > 0 && marks[first - 1].label === marks[end].label) first--;
  const next = Math.min(reached + 1, end);
  // Between two amounts there is room for their label; between more it takes a row of its own.
  const between = end - first === 1;
  return (
    <div className={className}>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.floor(pct)}
        className={cn(
          "relative overflow-hidden rounded-full bg-white/[.17]",
          size === "lg" ? "h-[18px]" : "h-2",
        )}
      >
        {marks.map((m, i) =>
          i > reached && i < end && (
            <span
              key={m.usd}
              data-goal-line=""
              className="absolute top-0 -ml-px h-full w-0.5 bg-white/45"
              style={{ left: at((m.usd / endUsd) * 100) }}
            />
          )
        )}
        {pct > 0 && (
          <span
            // Another total or stage is another fill: it starts from zero again.
            key={`${end}:${finished !== null ? "full" : Math.floor(total)}`}
            data-fill=""
            className="absolute left-0 top-0 h-full min-w-0.5 animate-stage-fill rounded-full bg-gradient-to-r from-dao-green to-dao-bright motion-reduce:animate-none"
            style={{ width: at(pct) }}
          />
        )}
      </div>
      {size === "lg" && (
        <div
          className={cn(
            "relative mt-[7px]",
            // On phones a shared label always has a row of its own.
            between ? "h-6 max-[600px]:h-[42px]" : "h-[42px]",
          )}
        >
          {end === 0 && (
            <span className="absolute left-0 top-0 text-[14px] leading-[22px] text-soft">$0</span>
          )}
          {marks.map((m, i) => (
            <span
              key={m.usd}
              data-mark={i}
              className={cn(
                "absolute top-0 flex flex-col whitespace-nowrap text-white",
                i === end ? "right-0 items-end" : "-translate-x-1/2 items-center",
              )}
              style={i === end ? undefined : { left: at((m.usd / endUsd) * 100) }}
            >
              <span
                className={cn(
                  "flex items-center gap-[3px] max-[360px]:gap-0.5",
                  i === next
                    ? "text-[17px] font-bold max-[360px]:text-[15px]"
                    : "text-[14px] font-medium max-[360px]:text-[12.5px]",
                  "leading-[22px] max-[360px]:leading-[22px]",
                )}
              >
                {i <= reached && (
                  <Check
                    className={cn(
                      "size-[13px] flex-none text-[#a5ecb0] max-[600px]:size-[11px] max-[360px]:size-2.5",
                      i === celebrating && "animate-goal-press motion-reduce:animate-none",
                    )}
                    aria-hidden="true"
                  />
                )}
                {shortMark(m.usd)}
              </span>
              {i === end && first === end && (
                <span className="text-[13px] leading-[18px] text-white/90">{m.label}</span>
              )}
            </span>
          ))}
          {first < end && (
            <span
              data-target=""
              className={cn(
                "absolute flex items-center gap-2.5 whitespace-nowrap text-[13px] leading-[22px] text-[#a5ecb0]",
                between
                  ? "left-[calc(var(--from)+32px)] top-0 max-[600px]:left-[var(--from)] max-[600px]:right-0 max-[600px]:top-[22px]"
                  : "left-[var(--from)] right-0 top-[22px]",
                between && (end <= reached || end === next ? "right-[74px]" : "right-[58px]"),
              )}
              style={{ "--from": at((marks[first].usd / endUsd) * 100) } as React.CSSProperties}
            >
              <span aria-hidden="true" className="h-px min-w-0 flex-1 bg-[#a5ecb0]/70" />
              {marks[end].label}
              <span aria-hidden="true" className="h-px min-w-0 flex-1 bg-[#a5ecb0]/70" />
            </span>
          )}
        </div>
      )}
    </div>
  );
}
