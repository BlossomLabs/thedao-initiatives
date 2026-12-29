import type { RaiseBody } from "@shared/raise-body";
import { shortMark } from "@shared/raise";
import Markdown from "~/components/Markdown";
import BudgetTable from "./BudgetTable";

const NOTE = "mt-2.5 text-[13px] leading-[1.5] [&>:last-child]:mb-0";
const TITLE = "k m-0 mb-2.5";

/** A raise's budget, with its note under it. When the text has an example of a larger total,
 * its table comes after, each amount with a * that its own note explains. */
export default function Budget(
  { body, minimum }: {
    body: RaiseBody;
    /** The raise's minimum, "$1M". */
    minimum?: string | null;
  },
) {
  const { example } = body;
  return (
    <>
      {example && <h3 className={TITLE}>If we raise {minimum ?? "the minimum"}</h3>}
      <BudgetTable budget={body.budget} beyond={body.beyond} minimum={minimum} />
      {body.budgetNote && <Markdown text={body.budgetNote} className={NOTE} />}
      {example && (
        <>
          <h3 className={`${TITLE} mt-7`}>If we raise {shortMark(example.usd)} (hypothetical)</h3>
          <BudgetTable budget={example.budget} starred />
          {/* Escaped: a line that starts with "* " is a list in Markdown. */}
          {example.note && <Markdown text={`\\* ${example.note}`} className={NOTE} />}
        </>
      )}
    </>
  );
}
