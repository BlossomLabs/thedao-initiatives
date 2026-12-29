import type { BeyondLine, BudgetLine } from "@shared/raise-body";
import { shortMark } from "@shared/raise";
import Markdown from "~/components/Markdown";
import { cn } from "~/lib/utils";
import TeamTags from "./TeamTags";

/** Text in a box: small, so never justified. */
const TEXT = "text-left font-normal leading-[1.5] [hyphens:manual] [&>:last-child]:mb-0";

const NAME = "m-0 font-inter-tight text-[16px] font-semibold leading-[1.3] text-white";

/** The line of an example that repeats the budget before it: its amount is no guess. */
const ALL_ABOVE = "All of the above";

/** "$150k", or "$150k to $900k" for a line with a range. */
const amount = (l: BudgetLine) =>
  l.minUsd === l.maxUsd ? shortMark(l.minUsd) : `${shortMark(l.minUsd)} to ${shortMark(l.maxUsd)}`;

const HEAD = cn(NAME, "px-[22px] pt-4 text-left align-baseline");
const AMOUNT =
  "tnum whitespace-nowrap pr-[22px] pt-4 text-right align-baseline font-inter-tight text-[16px] font-semibold leading-[1.3] text-white";

/** What the money pays for: a row per budget line, its name and its amount, and under them
 * a row with what that covers. Last, what comes above the minimum, with no amount. */
export default function BudgetTable(
  { budget, beyond = [], minimum, starred = false }: {
    budget: BudgetLine[];
    beyond?: BeyondLine[];
    /** The raise's minimum, "$1M", for "Above $1M". */
    minimum?: string | null;
    /** A * after each amount but `ALL_ABOVE`'s, for a note under the table. */
    starred?: boolean;
  },
) {
  return (
    <div className="panel p-0">
      <table className="w-full border-collapse text-left">
        <thead className="sr-only">
          <tr>
            <th scope="col">What it pays for</th>
            <th scope="col">Amount</th>
          </tr>
        </thead>
        {budget.map((line) => {
          const more = line.intro || line.tags.length > 0 || line.items.length > 0;
          return (
            <tbody key={line.name} className="border-t border-white/10 first-of-type:border-t-0">
              <tr>
                <th scope="rowgroup" className={cn(HEAD, !more && "pb-4")}>
                  {line.name}
                </th>
                <td className={cn(AMOUNT, !more && "pb-4")}>
                  {amount(line)}
                  {starred && line.name !== ALL_ABOVE && <em>*</em>}{" "}
                  {line.each && <span className="text-[13px] font-normal text-muted">each</span>}
                </td>
              </tr>
              {more && (
                <tr>
                  <td colSpan={2} className="px-[22px] pb-4 pt-2">
                    {line.intro && (
                      <Markdown text={line.intro} className={cn("text-[14px] [&_li]:my-1", TEXT)} />
                    )}
                    <TeamTags tags={line.tags} className="mt-3.5" />
                    {line.items.map((item) => (
                      <div key={item.title} className="mt-3 flex min-w-0 flex-col gap-1">
                        <strong className="text-[14px] font-semibold text-white">
                          {item.title}
                        </strong>
                        {item.text && (
                          <Markdown text={item.text} className={cn("text-[14px]", TEXT)} />
                        )}
                        <TeamTags tags={item.tags} />
                      </div>
                    ))}
                  </td>
                </tr>
              )}
            </tbody>
          );
        })}
        {beyond.map((x) => (
          <tbody key={x.title} className="border-t border-white/10">
            <tr>
              <th scope="rowgroup" className={HEAD}>{x.title}</th>
              <td className={AMOUNT}>Above {minimum ?? "the minimum"}</td>
            </tr>
            <tr>
              <td colSpan={2} className="px-[22px] pb-4 pt-2">
                <Markdown text={x.text} className={cn("text-[14px]", TEXT)} />
              </td>
            </tr>
          </tbody>
        ))}
      </table>
    </div>
  );
}
