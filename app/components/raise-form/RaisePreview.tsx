import { marksError, minimumOf } from "@shared/raise";
import type { PreviewAs } from "~/components/initiative-form/PreviewPane";
import type { Draft } from "~/components/initiative-form/types";
import DraftBanner from "~/components/raise/DraftBanner";
import RaiseProgress from "~/components/raise/RaiseProgress";
import RaiseText from "~/components/raise/RaiseText";
import type { PageRaise, Summary } from "~/lib/api-types";
import { usdShort } from "~/lib/format";
import { closesAtOf, marksOf, raiseOf, readDraft, withLogos } from "./raise-draft";

const NOTHING: Summary = {
  pledged: 0,
  received: 0,
  donated: 0,
  total: 0,
  live: false,
  ledger: 0,
  paidOut: 0,
};

/** The draft of a raise as its page shows it, with the money it has now. */
export default function RaisePreview({ draft, as }: { draft: Draft; as?: PreviewAs }) {
  const p = raiseOf(draft);
  const { body } = readDraft(p);
  const marks = p.marks ? marksOf(p.marks) : as?.live?.raise?.marks;
  const closesAt = p.closes ? closesAtOf(p.closes) : as?.live?.raise?.closesAt;
  const raise: PageRaise | null = marks && !marksError(marks) && closesAt
    ? {
      minimumReachedAt: null,
      topMark: -1,
      final: null,
      state: "open",
      ...as?.live?.raise,
      marks,
      closesAt,
      draft: p.draft ?? "",
      notes: p.notes,
    }
    : null;
  return (
    <div className="mt-4 max-w-[760px]">
      {p.draft !== null && <DraftBanner text={p.draft} />}
      {/* As one that isn't on the site: a preview celebrates no goal. */}
      {raise && (
        <RaiseProgress
          id="preview"
          raise={raise}
          summary={as?.live?.summary ?? NOTHING}
          status="pending"
        />
      )}
      {body
        ? (
          <RaiseText
            body={withLogos(body, p.logos)}
            minimum={raise && usdShort(minimumOf(raise))}
          />
        )
        : <p className="mt-6 text-muted">The text shows here once nothing in it needs fixing.</p>}
    </div>
  );
}
