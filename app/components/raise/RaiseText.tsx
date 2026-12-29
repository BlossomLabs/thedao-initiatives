import type { RaiseBody } from "@shared/raise-body";
import SectionHeading from "~/components/layout/SectionHeading";
import Markdown from "~/components/Markdown";
import Budget from "./Budget";
import Questions from "./Questions";

/** The text of a raise, as its page and the editor's preview show it. */
export default function RaiseText(
  { body, minimum }: { body: RaiseBody; minimum?: string | null },
) {
  return (
    <>
      <SectionHeading>Summary</SectionHeading>
      <Markdown text={body.intro} />
      <SectionHeading>Why fund this</SectionHeading>
      <Markdown text={body.why} />
      <SectionHeading>What we're funding</SectionHeading>
      <Budget body={body} minimum={minimum} />
      <SectionHeading>How it works</SectionHeading>
      <Markdown text={body.how} className="md-steps" />
      <SectionHeading>FAQ</SectionHeading>
      <Questions questions={body.questions} />
    </>
  );
}
