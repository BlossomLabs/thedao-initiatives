import { minimumOf } from "@shared/raise";
import Backers from "~/components/initiative/Backers";
import { DiffBlock } from "~/components/initiative/RevisionBar";
import SectionHeading from "~/components/layout/SectionHeading";
import Markdown from "~/components/Markdown";
import InitiativeVideo from "~/components/ui/InitiativeVideo";
import Skeleton from "~/components/ui/Skeleton";
import type { InitiativePage, RevisionText } from "~/lib/api-types";
import { usdShort } from "~/lib/format";
import { changed, type TextDiff } from "~/lib/revision-diff";
import BudgetTable from "./BudgetTable";
import Questions from "./Questions";
import RaiseProgress from "./RaiseProgress";

/**
 * A raise's page: this column and its cards (RaiseCards). On phones both columns give up
 * their boxes and their parts share one order: progress, the text, Pledge, Donate,
 * comments and donations, the other cards.
 */
export const RAISE_LAYOUT =
  "mt-4 grid grid-cols-[1fr_340px] items-start gap-9 max-[960px]:flex max-[960px]:flex-col max-[960px]:items-stretch max-[960px]:gap-0";

export default function RaiseMain(
  { page, placeholder, text, diff, children }: {
    page: InitiativePage;
    /** Only the board card is here yet. */
    placeholder: boolean;
    /** The text on screen: the current one or an older revision. */
    text: RevisionText;
    diff: TextDiff | null;
    /** The comments and what follows them. */
    children: React.ReactNode;
  },
) {
  const r = page.initiative;
  const { raiseBody: body } = text;
  const minimum = page.raise && usdShort(minimumOf(page.raise));
  return (
    <div className="min-w-0 max-[960px]:contents">
      <div className="min-w-0 max-[960px]:order-1">
        {page.raise
          ? (
            <RaiseProgress
              key={r.id}
              id={r.id}
              raise={page.raise}
              summary={page.summary}
              status={r.status}
            />
          )
          : <Skeleton className="h-[220px] rounded-[18px]" />}
      </div>
      <div className="min-w-0 max-[960px]:order-2">
        {r.videos?.length > 0 && (
          <div className="mt-6">
            <InitiativeVideo r={r} />
          </div>
        )}
        <Backers pledges={page.pledges} />
        {diff
          ? (
            <>
              {changed(diff.summary) && (
                <>
                  <SectionHeading>Short summary</SectionHeading>
                  <DiffBlock chunks={diff.summary} className="diff-body" />
                </>
              )}
              <SectionHeading>Changes</SectionHeading>
              <DiffBlock chunks={diff.raise} className="diff-body" />
            </>
          )
          : body
          ? (
            <>
              <SectionHeading>Summary</SectionHeading>
              <Markdown text={body.intro} />
              <SectionHeading>Why fund this</SectionHeading>
              <Markdown text={body.why} />
              <SectionHeading>What we're funding</SectionHeading>
              <BudgetTable budget={body.budget} beyond={body.beyond} minimum={minimum} />
              {body.budgetNote && (
                <Markdown
                  text={body.budgetNote}
                  className="mt-2.5 text-[13px] leading-[1.5] [&>:last-child]:mb-0"
                />
              )}
              <SectionHeading>How it works</SectionHeading>
              <Markdown text={body.how} className="md-steps" />
              <SectionHeading>Questions</SectionHeading>
              <Questions questions={body.questions} />
            </>
          )
          : placeholder && (
            <>
              <SectionHeading>Summary</SectionHeading>
              <Skeleton className="h-40" />
            </>
          )}
      </div>
      <div className="min-w-0 max-[960px]:order-4">{children}</div>
    </div>
  );
}
