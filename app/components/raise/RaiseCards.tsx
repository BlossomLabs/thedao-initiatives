import { Suspense, useEffect, useState } from "react";
import { takesMoney } from "@shared/raise";
import { DonateStandIn, DonateWidget, preloadDonate } from "~/components/donate/LazyDonate";
import PledgeRequestLink from "~/components/initiative/PledgeRequestLink";
import {
  DiscussionCard,
  DONATE_SETUP,
  MoreCards,
  type Revisions,
} from "~/components/initiative/SideCards";
import StickyAside from "~/components/layout/StickyAside";
import { Button } from "~/components/ui/Button";
import { useLiveRaise } from "~/hooks/use-live-raise";
import type { InitiativePage, PageRaise } from "~/lib/api-types";
import { cn } from "~/lib/utils";

/** Under both buttons while the raise waits for approval. */
const OPENS = "Opens when this proposal is approved.";
const UNAVAILABLE = "Donations are temporarily unavailable.";
const NOTE = "m-0 text-[13px] leading-[1.5] text-soft";

/** The cards beside a raise. See RaiseMain for their order on phones. */
export default function RaiseCards(
  { page, onDonated, revisions }: {
    page: InitiativePage;
    onDonated?: () => void;
    revisions?: Revisions;
  },
) {
  return (
    <StickyAside className="flex flex-col gap-3.5 max-[960px]:contents">
      {page.raise && (
        <MoneyCards key={page.initiative.id} page={page} raise={page.raise} onDonated={onDonated} />
      )}
      <div className="contents max-[960px]:order-5 max-[960px]:mt-3.5 max-[960px]:flex max-[960px]:flex-col max-[960px]:gap-3.5 max-[960px]:empty:hidden">
        <DiscussionCard url={page.initiative.discourseUrl} />
        <MoreCards page={page} revisions={revisions} />
      </div>
    </StickyAside>
  );
}

/** Pledge and Donate: only while the raise takes money, and disabled until it is approved.
 * A donation under way or done keeps its card, for no new ones, until the visitor leaves. */
function MoneyCards(
  { page, raise: served, onDonated }: {
    page: InitiativePage;
    raise: PageRaise;
    onDonated?: () => void;
  },
) {
  const r = page.initiative;
  const { state, notes } = useLiveRaise(served, page.summary.total);
  const pending = r.status === "pending";
  const shown = takesMoney(state) && (pending || r.status === "approved");
  const donating = shown && page.donationsEnabled;
  const [started, setStarted] = useState(false);
  // The donate panel carries the wallet stack: it comes in right after the page shows.
  useEffect(() => {
    if (donating) void preloadDonate();
  }, [donating]);
  if (!shown && !started) return null;
  const reached = state === "reached";
  return (
    <>
      {shown && (
        <div className="panel max-[960px]:order-3 max-[960px]:mt-7">
          <span className="k">Pledge to this initiative</span>
          <p className={NOTE}>{reached ? notes.pledgeReached : notes.pledge}</p>
          {pending
            ? (
              <>
                <Button variant="primary" className="mt-3 w-full" disabled>Pledge</Button>
                <Opens />
              </>
            )
            : <PledgeRequestLink initiativeId={r.id} />}
        </div>
      )}
      <div
        className={cn(
          "panel border-[rgba(92,183,90,.45)] max-[960px]:order-3",
          shown ? "max-[960px]:mt-3.5" : "max-[960px]:mt-7",
        )}
      >
        <span className="k">Donate to this initiative</span>
        <p className={cn(NOTE, "mb-3.5")}>
          {!shown
            ? "New donations are closed."
            : started && !donating && !pending
            ? UNAVAILABLE
            : reached
            ? notes.donateReached
            : notes.donate}
        </p>
        {pending
          ? (
            <>
              <DonateStandIn />
              <Opens />
            </>
          )
          : donating || started
          ? (
            <Suspense fallback={<DonateStandIn />}>
              <DonateWidget
                key={r.id}
                initiativeId={r.id}
                slug={r.slug}
                safeAddress={r.safeAddress}
                onConfirmed={onDonated}
                onStarted={() => setStarted(true)}
                closed={!donating}
              />
            </Suspense>
          )
          : (
            <p className="m-0 small">
              {r.safeAddress ? UNAVAILABLE : DONATE_SETUP}
            </p>
          )}
      </div>
    </>
  );
}

const Opens = () => <p className="m-0 mt-2.5 text-[13px] text-soft">{OPENS}</p>;
