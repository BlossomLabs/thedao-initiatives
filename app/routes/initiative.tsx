import { useEffect, useState } from "react";
import Stamp from "~/components/ui/Stamp";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import PageMain from "~/components/layout/PageMain";
import Crumbs from "~/components/layout/Crumbs";
import SectionHeading from "~/components/layout/SectionHeading";
import { TypeBadge } from "~/components/ui/Badge";
import { CategoryLink, CategoryTag } from "~/components/ui/CategoryTag";
import Skeleton from "~/components/ui/Skeleton";
import PageSkeleton from "~/components/layout/PageSkeleton";
import Markdown from "~/components/Markdown";
import FundingHead from "~/components/initiative/FundingHead";
import { useRound } from "~/lib/vote-round";
import { onBallotSlugs } from "@shared/vote/manifest";
import { dollars } from "~/lib/vote-results";
import Backers from "~/components/initiative/Backers";
import DonationsTable from "~/components/initiative/DonationsTable";
import SideCards from "~/components/initiative/SideCards";
import RulesPanel from "~/components/initiative/RulesPanel";
import MarkdownLink from "~/components/initiative/MarkdownLink";
import Sections from "~/components/initiative/Sections";
import Milestones from "~/components/initiative/Milestones";
import Links from "~/components/initiative/Links";
import { DiffBlock, type ViewMode } from "~/components/initiative/RevisionBar";
import CommentsClosed from "~/components/comments/CommentsClosed";
import CommentsSection from "~/components/comments/CommentsSection";
import DraftBanner from "~/components/raise/DraftBanner";
import PasswordGate from "~/components/raise/PasswordGate";
import RaiseCards from "~/components/raise/RaiseCards";
import RaiseMain, { RAISE_LAYOUT } from "~/components/raise/RaiseMain";
import Identity from "~/components/wallet/Identity";
import { initiativeKey, useInitiative } from "~/hooks/use-initiative";
import { useRevision } from "~/hooks/use-revision";
import { useSiteSettings } from "~/hooks/use-site-settings";
import { ApiError, errorMessage } from "~/lib/api";
import { diffCategories, diffRevisions } from "~/lib/revision-diff";
import type { RevisionState, RevisionText } from "~/lib/api-types";
import Status from "~/components/ui/Status";
import InitiativeVideo from "~/components/ui/InitiativeVideo";
import { SITE_NAME, SITE_URL } from "~/data/site";
import { dt, usd } from "~/lib/format";
import { discussionKind } from "~/lib/discussion";
import { generateMeta } from "~/utils/meta";
import { isStructured } from "@shared/draft/mod";
import { initiativePath } from "@shared/initiative-path";
import { hasDraft } from "@shared/initiative-type";

/** What the chip says when the version on screen is an edit that is not public. */
const UNPUBLISHED: Partial<Record<RevisionState, string>> = {
  pending: "edit in review",
  rejected: "edit not accepted",
};

export function meta() {
  return generateMeta({ title: "Initiative", url: null });
}

export default function Initiative() {
  const slug = (useParams().slug ?? "").toLowerCase();
  const { data: page, isLoading, error, locked, refetch, isPlaceholderData, isUpdatingLedger } =
    useInitiative(slug);
  const qc = useQueryClient();

  // One address per initiative: an old slug, other capitals, or /initiative/ for one that
  // has its own address at the root (and the other way round) give way to it.
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const path = page && initiativePath(page.initiative);
  useEffect(() => {
    if (!path || pathname.replace(/\/+$/, "") === path) return;
    void navigate({ pathname: path, search, hash }, { replace: true, preventScrollReset: true });
  }, [path, pathname, search, hash, navigate]);

  // ?rev=N opens an older revision in place of the current text. The history
  // list comes with the page; the older text is fetched on demand.
  const [params] = useSearchParams();
  const current = page?.initiative.revision ?? 0;
  const asked = Number(params.get("rev"));
  const viewing = Number.isInteger(asked) && asked > 0 && asked !== current ? asked : current;
  // Not before the page itself is in: it says which revision is current, and a private one
  // would be refused until its password is given.
  const loaded = Boolean(page) && !isPlaceholderData && !locked;
  const older = useRevision(slug, loaded && viewing !== current ? viewing : null);
  const { data: site } = useSiteSettings();
  // The production round (the page is public); empty until TopBar has loaded it.
  const round = useRound();
  // The real vote is over: the server says so, or the latest it could end has passed (a
  // page served before it knew). Nothing is on a ballot or qualifying any more.
  const voteOver = Boolean(page?.voteClosed) ||
    (round.kind === "real" && round.closesAt > 0 && Date.now() / 1000 >= round.closesAt);
  const onBallot = !voteOver && onBallotSlugs(round).has(slug);
  const revisions = page?.revisions ?? [];
  const idx = revisions.findIndex((v) => v.n === viewing);
  const [mode, setMode] = useState<ViewMode>("rendered");
  const prevMeta = idx > 0 ? revisions[idx - 1] : null;
  const prev = useRevision(slug, mode === "changes" && prevMeta ? prevMeta.n : null);

  useEffect(() => {
    if (locked) document.title = `Private proposal · ${SITE_NAME}`;
    else if (page) document.title = `${page.initiative.title} · ${SITE_NAME}`;
  }, [page, locked]);

  // Also over a page already read: its password changed since.
  if (locked) return <PasswordGate key={slug} slug={slug} onOpen={refetch} />;

  if (error instanceof ApiError && error.status === 404) {
    // At the root any address may be meant, not only an initiative's.
    const atRoot = !/^\/initiative\//i.test(pathname);
    return (
      <PageMain detail center className="min-h-[50vh]">
        <h1 className="font-inter-tight text-[40px] font-medium tracking-[-.02em]">404</h1>
        <p className="text-muted">
          {atRoot ? "Page not found." : "That initiative does not exist or is not published."}
        </p>
        <Link className="btn mt-4" to="/">All initiatives</Link>
      </PageMain>
    );
  }
  // Any other failure (the API is down, a 500): say so instead of a skeleton forever.
  if (error && !page) {
    return (
      <PageMain detail center className="min-h-[50vh]">
        <h1 className="font-inter-tight text-[28px] font-medium tracking-[-.02em]">
          This initiative could not be loaded
        </h1>
        <p className="text-muted" role="alert">{errorMessage(error)}</p>
        <div className="mt-4 flex justify-center gap-2.5">
          <button type="button" className="btn" onClick={() => void refetch()}>Try again</button>
          <Link className="btn" to="/">All initiatives</Link>
        </div>
      </PageMain>
    );
  }
  if (isLoading || !page) return <PageSkeleton />;
  const r = page.initiative;
  // A raise waiting for approval is private, and open for feedback.
  const feedback = r.type === "raise" && r.status === "pending";
  // Archived before anyone approved it: still private, so no public record.
  const neverPublic = r.type === "raise" && !r.approvedAt;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: initiativeKey(slug) });
    void qc.invalidateQueries({ queryKey: ["board"] });
  };
  // The text on screen: the current one, or the older revision once loaded.
  const showingOld = viewing !== current && !older.error && Boolean(older.data);
  const text: RevisionText = showingOld ? older.data! : r;
  // An edit that was never published (in review, rejected) is not in the
  // history: its changes are against the live text, not a revision before it.
  const unpublished = showingOld && older.data!.state !== "live";
  const diff = mode === "changes" && !older.error && !prev.error &&
      (unpublished || prev.data || !prevMeta)
    ? diffRevisions(unpublished ? r : prev.data ?? null, text, r.type)
    : null;
  // The categories of the version on screen; one written before revisions
  // recorded them shows the current ones, and its changes view marks none.
  const categories = showingOld ? older.data!.categories : r.categories;
  const before = unpublished ? r.categories : prevMeta ? prev.data?.categories ?? null : [];
  const tags = (diff && diffCategories(before, categories)) ||
    (categories ?? r.categories).map((slug) => ({ slug, added: false, removed: false }));
  // Structured rows render their sections, milestones and links; a legacy
  // revision (or one side of a diff) still shows the details blob.
  const structured = isStructured(text) || Boolean(diff?.structured);
  const showBar = revisions.length > 1 || viewing !== current;
  // The closed vote chose it: TheDAO pays what its goal is missing, gold on the bar.
  const award = page.voteAward
    ? { ...page.voteAward, usd: dollars(page.voteAward.micro) }
    : undefined;
  const funded = !award?.missing && (page.funded || Boolean(award));
  // The comments, the donations and who proposed it: the end of every type's page.
  const thread = (
    <>
      {r.status === "approved" || r.status === "archived" || feedback
        ? (
          <CommentsSection
            key={r.id}
            initiativeId={r.id}
            slug={r.slug}
            open={r.status === "approved" || feedback}
            feedback={feedback}
          />
        )
        : <CommentsClosed status={r.status} />}
      {isPlaceholderData
        ? (
          <>
            <SectionHeading>On-chain donations</SectionHeading>
            <Skeleton className="h-11" />
          </>
        )
        : (
          <DonationsTable
            donations={page.donations}
            swaps={page.swaps}
            ledger={page.ledger}
            updating={isUpdatingLedger}
          />
        )}
      <p className="mt-7 flex flex-wrap items-center gap-2 border-t border-white/[.08] pt-4 text-[13.5px] text-muted">
        {!isPlaceholderData && r.proposer && (
          <>
            Proposed by <Identity address={r.proposer} size={20} />
            <span>on {dt(r.createdAt)}</span>
          </>
        )}
        {(r.status === "approved" || (r.status === "archived" && !neverPublic)) && (
          <MarkdownLink slug={r.slug} />
        )}
      </p>
    </>
  );
  const history = showBar ? { viewing, current, mode, onMode: setMode } : undefined;
  return (
    <PageMain detail>
      <link rel="canonical" href={SITE_URL + initiativePath(r)} />
      {/* Only approved pages are for search engines: pending ones open by link (#73), archived ones stay as a record (#87). */}
      {r.status !== "approved" && <meta name="robots" content="noindex" />}
      <Crumbs items={[{ label: "Initiatives", to: "/" }]} />
      {feedback && <DraftBanner text={page.raise?.draft ?? ""} />}
      {r.status === "pending" && !feedback && (
        <div className="review-banner" role="note" aria-label="In review">
          <TriangleAlert aria-hidden="true" className="review-banner-icon" />
          <div>
            <strong>In review. Not approved yet.</strong>
            <p>
              The team has not checked this initiative. The text, the milestones and any backers
              listed are the proposer's own and may change. It is not on the board and cannot
              receive donations until it is approved.
            </p>
          </div>
        </div>
      )}
      {r.status === "archived" && (
        // The first thing a visitor sees (#87): the same stamp a counted ballot gets.
        <div
          role="note"
          aria-label="Archived"
          className="mb-4 mt-2 flex items-start gap-3 rounded-xl border border-[#f08a5d]/40 bg-[#f08a5d]/[.07] p-3"
        >
          <Stamp tone="ended">Archived</Stamp>
          <div className="min-w-0 space-y-1">
            <p className="m-0 font-inter-tight text-[16px] font-semibold text-white">
              This initiative is archived.
            </p>
            <p className="m-0 text-[13.5px] leading-relaxed text-white/72">
              {neverPublic
                ? "It was never approved and is not on the board. Only people with the password can read it."
                : "It is no longer raising funds and is not on the board. The page stays as a record: the funding below is final."}
            </p>
          </div>
        </div>
      )}
      <h1 className="m-0 mb-3 mt-1.5 font-inter-tight text-[clamp(28px,4vw,44px)] font-bold leading-[1.1] tracking-[-.02em]">
        {diff ? <DiffBlock chunks={diff.title} /> : text.title}
      </h1>
      <p className="m-0 flex flex-wrap items-center gap-3">
        <TypeBadge type={r.type} inline />
        {tags.length > 0 && (
          <span className="flex flex-wrap items-center gap-1.5" data-categories="">
            {tags.map(({ slug, added, removed }) =>
              added
                ? (
                  <ins key={slug} className="tag-added">
                    <CategoryTag slug={slug} />
                  </ins>
                )
                : removed
                ? (
                  <del key={slug} className="tag-removed">
                    <CategoryTag slug={slug} />
                  </del>
                )
                : <CategoryLink key={slug} slug={slug} />
            )}
          </span>
        )}
        {r.status === "pending" && (
          <span
            className="chip chip-badge st-pending"
            title={feedback
              ? "Only people with the password can read it until it is approved"
              : "Anyone with the link can read it; it is not listed until it is approved"}
          >
            pending review
          </span>
        )}
        {r.status === "rejected" && (
          <span
            className="chip chip-badge st-rejected"
            title="Only you and the team can see it"
          >
            not accepted
          </span>
        )}
        {showingOld && (
          <span
            className="chip chip-badge st-pending"
            title={older.data!.state === "live"
              ? "An older revision of the text is open"
              : "This edit was never published; only you and the team can see it"}
          >
            {UNPUBLISHED[older.data!.state] ?? "superseded"}
          </span>
        )}
      </p>
      {r.pendingRevision && viewing !== r.pendingRevision && (
        <Status kind="wait" className="mt-4">
          An edit to this initiative is waiting for the team's review. This page shows the approved
          version. <Link to={`${initiativePath(r)}?rev=${r.pendingRevision}`}>See the edit</Link>
        </Status>
      )}
      {unpublished && older.data!.goalUsd !== null && older.data!.goalUsd !== r.goalUsd && (
        <Status kind="wait" className="mt-4">
          This edit also changes the funding goal, from {usd(r.goalUsd)} to{" "}
          {usd(older.data!.goalUsd)}.
        </Status>
      )}
      {viewing !== current && older.error && (
        <p className="alert" role="alert">
          That revision is not available. Showing the current text instead.
        </p>
      )}

      {r.type === "raise"
        ? (
          <div className={RAISE_LAYOUT}>
            <RaiseMain page={page} placeholder={isPlaceholderData} text={text} diff={diff}>
              {thread}
            </RaiseMain>
            <RaiseCards page={page} onDonated={refresh} revisions={history} />
          </div>
        )
        : (
          <div className="mt-4 grid grid-cols-[1fr_340px] items-start gap-9 max-[960px]:grid-cols-1">
            <div className="min-w-0">
              <FundingHead
                summary={page.summary}
                goal={r.goalUsd}
                pct={page.pct}
                funded={page.funded}
                vote={r.status === "approved" && !voteOver ? site?.vote : undefined}
                onBallot={onBallot}
                returning={page.returning}
                award={award}
              />
              {r.videos?.length > 0 && (
                <div className="mt-6">
                  <InitiativeVideo r={r} />
                </div>
              )}
              {!isPlaceholderData && <Backers pledges={page.pledges} />}
              <SectionHeading>Summary</SectionHeading>
              {diff
                ? <DiffBlock chunks={diff.summary} className="diff-body" />
                : <p className="md m-0 whitespace-pre-line">{text.summary}</p>}
              {isPlaceholderData
                ? (
                  <>
                    <SectionHeading>Full initiative details</SectionHeading>
                    <Skeleton className="h-40" />
                  </>
                )
                : !hasDraft(r)
                ? null
                : structured
                ? (
                  <>
                    <Sections type={r.type} sections={text.sections ?? {}} diff={diff} />
                    <Milestones
                      type={r.type}
                      topup={r.type === "grant" && r.topup}
                      milestones={text.milestones ?? []}
                      completed={showingOld ? [] : r.completed}
                      diff={diff}
                    />
                    {diff && <Links diff={diff} />}
                    {diff && diff.details.length > 0 && (
                      <>
                        <SectionHeading>Full initiative details</SectionHeading>
                        <DiffBlock chunks={diff.details} className="mono text-[13px]" />
                      </>
                    )}
                  </>
                )
                : (
                  <>
                    <SectionHeading>Full initiative details</SectionHeading>
                    {diff
                      ? (diff.details.length
                        ? <DiffBlock chunks={diff.details} className="mono text-[13px]" />
                        : <p className="text-muted">No details in either revision.</p>)
                      : text.details
                      ? <Markdown text={text.details} />
                      : (
                        <p className="text-muted">
                          The complete spec (scope, milestones, budget breakdown) is being written.
                          {r.discourseUrl && (
                            <>
                              Follow and shape it{" "}
                              <a href={r.discourseUrl} target="_blank" rel="noopener">
                                {discussionKind(r.discourseUrl) === "telegram"
                                  ? "in the group discussion"
                                  : "on the forum thread"}
                              </a>.
                            </>
                          )}
                        </p>
                      )}
                  </>
                )}
              {!isPlaceholderData && hasDraft(r) && <RulesPanel r={r} />}
              {thread}
            </div>
            <SideCards
              page={page}
              placeholder={isPlaceholderData}
              onDonated={refresh}
              funded={funded}
              links={structured ? text.links ?? [] : []}
              revisions={history}
            />
          </div>
        )}
    </PageMain>
  );
}
