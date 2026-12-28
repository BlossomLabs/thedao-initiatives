import { useId } from "react";
import { usd } from "@shared/draft/amount";
import type { BudgetLine } from "@shared/raise-body";
import Markdown from "~/components/Markdown";
import { cn } from "~/lib/utils";
import TeamTags from "./TeamTags";

const TIGHT = "leading-[1.5] [&>:last-child]:mb-0";

/** What the money pays for: a card per budget line, then the note about all of them. */
export default function BudgetGroups({ budget, note }: { budget: BudgetLine[]; note: string }) {
  return (
    <>
      <div className="flex flex-col gap-3.5">
        {budget.map((line) => <Group key={line.name} line={line} />)}
      </div>
      {note && <Markdown text={note} className={cn("mt-4 text-[15px]", TIGHT)} />}
    </>
  );
}

function Group({ line }: { line: BudgetLine }) {
  const title = useId();
  const range = `${usd(line.minUsd)} to ${usd(line.maxUsd)}`;
  return (
    <section
      aria-labelledby={title}
      data-range={range}
      // The corner block lies over an empty float of its size, so it takes its room in the
      // text without pushing it down, and comes after the name. A full strip on phones.
      className={cn(
        "panel relative before:invisible before:float-right before:-mr-7 before:-mt-6 before:ml-5 before:whitespace-nowrap before:pl-[23px] before:pr-7 before:text-[20px] before:font-bold before:content-[attr(data-range)] max-[600px]:before:hidden",
        line.each ? "before:h-[79px]" : "before:h-[57px]",
        "px-7 py-6 max-[600px]:flex max-[600px]:flex-col max-[600px]:px-[22px] max-[600px]:py-5",
      )}
    >
      <h3
        id={title}
        className="m-0 font-inter-tight text-[20px] font-bold leading-[1.25] text-white"
      >
        {line.name}
      </h3>
      <div
        data-amount=""
        className="absolute right-0 top-0 flex flex-col gap-px rounded-[0_19px_0_16px] border-b border-l border-[rgba(165,236,176,.3)] bg-[rgba(0,255,136,.09)] pb-3.5 pl-[22px] pr-7 pt-4 text-right max-[600px]:static max-[600px]:-mx-[22px] max-[600px]:my-3 max-[600px]:rounded-none max-[600px]:border-l-0 max-[600px]:border-t max-[600px]:px-[22px] max-[600px]:py-[9px] max-[600px]:text-left"
      >
        <strong className="whitespace-nowrap text-[20px] font-bold leading-[1.3] text-[#a5ecb0] max-[600px]:text-[18px]">
          {range}
        </strong>
        {line.each && <span className="text-[14px] text-soft">for each team</span>}
      </div>
      <div>
        {line.intro && (
          <Markdown
            text={line.intro}
            className={cn("mt-[13px] text-[16px] text-white/90 max-[600px]:mt-0", TIGHT)}
          />
        )}
        <TeamTags tags={line.tags} className="mt-3" />
        {line.items.length > 0 && (
          <div
            className={cn(
              "clear-both mt-[18px] grid gap-x-7 gap-y-[18px] border-t border-white/14 pt-[18px] max-[600px]:grid-cols-1",
              line.items.length > 1 && "grid-cols-2",
            )}
          >
            {line.items.map((item) => (
              <div key={item.title} className="flex min-w-0 flex-col gap-[5px]">
                <h4 className="m-0 font-inter-tight text-[16px] font-semibold leading-[1.35] text-white">
                  {item.title}
                </h4>
                {item.text && <Markdown text={item.text} className={cn("text-[15px]", TIGHT)} />}
                <TeamTags tags={item.tags} />
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
