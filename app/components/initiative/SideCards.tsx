import { Suspense, useEffect } from "react";
import { MessageSquare, PencilLine, Settings2 } from "lucide-react";
import StickyAside from "~/components/layout/StickyAside";
import { DonateStandIn, DonateWidget, preloadDonate } from "~/components/donate/LazyDonate";
import PledgeRequestLink from "./PledgeRequestLink";
import { LinkButton } from "~/components/ui/Button";
import RevisionPanel, { type ViewMode } from "~/components/initiative/RevisionBar";
import KeyFacts from "~/components/initiative/KeyFacts";
import WithdrawalBox from "~/components/withdrawals/WithdrawalBox";
import Skeleton from "~/components/ui/Skeleton";
import { useSession } from "~/context/session";
import type { Initiative, InitiativePage, Summary } from "~/lib/api-types";
import { openDiscussion } from "~/lib/discussion";
import { WHAT_NEXT } from "~/data/what-next";
import RatingCard from "~/components/ratings/RatingCard";
import { initiativePath } from "@shared/initiative-path";
import { hasDraft } from "@shared/initiative-type";

/** What the donate card says while an initiative has no donation address yet. */
export const DONATE_SETUP = "This initiative's donation address is being set up. Check back soon.";
/** What it says while the initiative waits for review: there is nothing to set up yet. */
export const DONATE_PENDING = "Donations open once this initiative is approved.";
const noDonations = (r: Initiative) => r.status === "pending" ? DONATE_PENDING : DONATE_SETUP;

/**
 * The cards every visitor sees, in the page's order. The initiative page
 * renders them from the API, the submit preview from the draft.
 */
export function PublicCards(
  {
    r,
    summary,
    links,
    donate = noDonations(r),
    withdrawal,
    rating,
    placeholder = false,
    funded = false,
  }: {
    r: Initiative;
    summary: Summary;
    /** The links of the text on screen; defaults to the initiative's. */
    links?: string[];
    /** The donate card's body: the widget, or a line saying why there is none. */
    donate?: React.ReactNode;
    /** The withdrawal box, in place of pledging and donating once donations are returned. */
    withdrawal?: React.ReactNode;
    /** The rating card, under the key facts (only admins get one for now). */
    rating?: React.ReactNode;
    placeholder?: boolean;
    /** Fully funded (raised, or by TheDAO's vote): no pledge or donate card. */
    funded?: boolean;
  },
) {
  return (
    <>
      {
        // Pledging comes first, above donating. An archived initiative takes no pledges (#87).
        r.status !== "archived" && !withdrawal && !funded && (
          <div className="panel border-[rgba(255,59,56,.35)]">
            <span className="k">Pledge to this initiative</span>
            <p className="m-0 small dim">
              Commit publicly now and pay only when the entire funding goal has been reached.
            </p>
            {r.id && r.status === "approved" && <PledgeRequestLink initiativeId={r.id} />}
          </div>
        )
      }
      {withdrawal ||
        (!funded && (
          <div className="panel border-[rgba(92,183,90,.35)] shadow-[0_0_34px_rgba(92,183,90,.07)]">
            <span className="k">Donate to this initiative</span>
            {typeof donate === "string" ? <p className="m-0 small">{donate}</p> : donate}
          </div>
        ))}
      {placeholder
        ? <Skeleton className="h-28" />
        : hasDraft(r) && <KeyFacts r={r} summary={summary} links={links} />}
      {rating}
      <DiscussionCard url={r.discourseUrl} />
      {
        // An archived initiative has no next step (#87), nor one whose donations go back.
        r.status !== "archived" && !withdrawal && hasDraft(r) && (
          <>
            <div className="panel">
              <span className="k">What happens next</span>
              <p className="m-0 small dim">{WHAT_NEXT[r.type]}</p>
            </div>
          </>
        )
      }
    </>
  );
}

export function DiscussionCard({ url }: { url: string }) {
  if (!url) return null;
  return (
    <div className="panel border-[rgba(90,200,250,.35)]">
      <span className="k">Join the discussion</span>
      <p className="m-0 mb-2 small dim">This initiative is being shaped in public.</p>
      <a
        className="btn btn-discuss mt-1 w-full"
        href={url}
        target="_blank"
        rel="noopener"
      >
        <MessageSquare className="size-[15px]" />
        {openDiscussion(url)}
      </a>
    </div>
  );
}

/** History navigation state owned by the page. */
export type Revisions = {
  viewing: number;
  current: number;
  mode: ViewMode;
  onMode: (m: ViewMode) => void;
};

/** The cards after the public ones, on every type's page: its history, then what its
 * proposer and the admins can do. */
export function MoreCards({ page, revisions }: { page: InitiativePage; revisions?: Revisions }) {
  const r = page.initiative;
  const { session } = useSession();
  const mine = Boolean(
    session && r.proposer && session.address.toLowerCase() === r.proposer.toLowerCase(),
  );
  // Only an admin edits a raise, from its admin page.
  const editable = hasDraft(r) && (r.status === "pending" || r.status === "approved");
  return (
    <>
      {revisions && (
        <RevisionPanel path={initiativePath(r)} revisions={page.revisions} {...revisions} />
      )}
      {mine && editable && (
        <div className="panel border-[rgba(90,200,250,.35)]">
          <span className="k">Your initiative</span>
          <p className="m-0 mb-2 small dim">
            {r.status === "pending"
              ? "You proposed this initiative. While it waits for review you can change everything here; every version stays in the history."
              : session?.isAdmin
              ? "You proposed this initiative. Edits to the text, milestones, links and goal go to another admin for review, and this page keeps the approved version until they accept; as an admin you can still change the other facts directly."
              : "You proposed this initiative. Edits to the text, categories, milestones and links go to the team for review, and this page keeps the approved version until they accept; the money facts are locked."}
          </p>
          <LinkButton variant="ghost" className="mt-1 w-full" to={`/initiative/${r.slug}/edit`}>
            <PencilLine className="size-[15px]" />Edit initiative
          </LinkButton>
        </div>
      )}
      {session?.isAdmin && (
        <div className="panel border-[rgba(255,180,50,.32)]">
          <span className="k">Only admins</span>
          <p className="m-0 mb-2 small dim">Approve, fund, sync or edit this initiative.</p>
          <LinkButton variant="ghost" className="mt-1 w-full" to={`/admin/initiatives/${r.slug}`}>
            <Settings2 className="size-[15px]" />Manage initiative
          </LinkButton>
        </div>
      )}
    </>
  );
}

export default function SideCards(
  { page, placeholder = false, onDonated, revisions, links, funded = page.funded }: {
    /** The page is still the board card's placeholder: the facts are unknown. */
    placeholder?: boolean;
    page: InitiativePage;
    onDonated?: () => void;
    /** History navigation state owned by the page; omitted when there is nothing to browse. */
    revisions?: Revisions;
    /** The links of the text on screen, when it is not the current one. */
    links?: string[];
    /** Fully funded, raised or by TheDAO's vote: no pledge or donate card. */
    funded?: boolean;
  },
) {
  const r = page.initiative;
  // The donate panel carries the wallet stack: it comes in right after the page shows,
  // not with the page's own code.
  useEffect(() => {
    if (page.donationsEnabled && !funded) void preloadDonate();
  }, [page.donationsEnabled, funded]);
  return (
    <StickyAside className="flex flex-col gap-3.5 max-[960px]:static">
      <PublicCards
        r={r}
        summary={page.summary}
        links={links}
        withdrawal={page.returning && <WithdrawalBox slug={r.slug} />}
        placeholder={placeholder}
        funded={funded}
        rating={(r.status === "approved" || r.status === "archived") && (
          <RatingCard initiativeId={r.id} canRate={r.status === "approved"} />
        )}
        donate={page.donationsEnabled
          ? (
            <Suspense fallback={<DonateStandIn />}>
              <DonateWidget
                key={r.id}
                initiativeId={r.id}
                slug={r.slug}
                safeAddress={r.safeAddress}
                onConfirmed={onDonated}
              />
            </Suspense>
          )
          : r.status === "archived"
          ? "This initiative is archived: it no longer takes donations."
          : !r.safeAddress
          ? noDonations(r)
          : "Donations are temporarily unavailable."}
      />
      <MoreCards page={page} revisions={revisions} />
    </StickyAside>
  );
}
