import { ChevronDown } from "lucide-react";
import type { Question } from "@shared/raise-body";
import Markdown from "~/components/Markdown";

/** Questions that open on their answer, with the browser's own disclosure: the keyboard and
 * find-in-page work, and the answers are in the page from the start. */
export default function Questions({ questions }: { questions: Question[] }) {
  return (
    <div className="panel py-1.5">
      {questions.map((q) => (
        <details
          key={q.question}
          className="group border-0 border-t border-solid border-white/14 first:border-t-0"
        >
          <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 rounded-md py-2 font-inter-tight text-[17px] font-semibold leading-[1.35] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dao-bright [&::-webkit-details-marker]:hidden">
            {q.question}
            <ChevronDown
              aria-hidden="true"
              className="size-[18px] flex-none transition-transform duration-150 group-open:rotate-180 motion-reduce:transition-none"
            />
          </summary>
          <Markdown text={q.answer} className="pb-1" />
        </details>
      ))}
    </div>
  );
}
