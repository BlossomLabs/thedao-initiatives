import { useAdminApi } from "~/hooks/use-admin-api";
import { sessionKey, useSession } from "~/context/session";
import { useEffect, useState } from "react";
import PageSkeleton from "~/components/layout/PageSkeleton";
import StickyAside from "~/components/layout/StickyAside";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import { useWallet } from "~/context/wallet";
import { Download, ExternalLink, FileText, MessageSquare } from "lucide-react";
import PageMain from "~/components/layout/PageMain";
import Crumbs from "~/components/layout/Crumbs";
import SectionHeading from "~/components/layout/SectionHeading";
import { StatusChip, TypeBadge } from "~/components/ui/Badge";
import { Button, LinkButton } from "~/components/ui/Button";
import Status from "~/components/ui/Status";
import FundingHead from "~/components/initiative/FundingHead";
import { dollars } from "~/lib/vote-results";
import Donations from "~/components/admin/initiative/Donations";
import InitiativeText from "~/components/admin/initiative/InitiativeText";
import OpenPoints from "~/components/admin/initiative/OpenPoints";
import PendingEdit from "~/components/admin/initiative/PendingEdit";
import Pledges from "~/components/admin/initiative/Pledges";
import Revisions from "~/components/admin/initiative/Revisions";
import type { Msg, Run } from "~/components/admin/initiative/run";
import SafeCard, {
  changedSigners,
  ConfirmSigners,
  useSafeDeploy,
} from "~/components/admin/initiative/SafeCard";
import SettingsForm from "~/components/admin/initiative/SettingsForm";
import VoteSummary from "~/components/admin/initiative/VoteSummary";
import ConfirmPrivateFields from "~/components/admin/ConfirmPrivateFields";
import CategoriesPanel from "~/components/admin/initiative/CategoriesPanel";
import { CategoryTag } from "~/components/ui/CategoryTag";
import { api, ApiError, apiText, errorMessage } from "~/lib/api";
import type { AdminInitiativePage, SafeSigners } from "~/lib/api-types";
import { walletErrorMessage } from "~/lib/donate";
import { dt } from "~/lib/format";
import GoalAwaiting from "~/components/admin/initiative/GoalAwaiting";
import { discussionKind } from "~/lib/discussion";
import { withReauthentication } from "~/lib/reauthenticate";
import { roundLoader, useRound } from "~/lib/vote-round";
import TodoSection from "~/components/admin/dashboard/TodoSection";
import PutOnBallotCard, { OnBallotChip } from "~/components/admin/vote/PutOnBallot";
import { PledgesToSign } from "~/components/admin/vote/RoundAdminQueue";
import { useBallotRuns, useRoundAdminQueue } from "~/components/admin/vote/round-admin-actions";
import { onBallotSlugs, roundDeployed } from "../../shared/vote/manifest";
import { ballotClosed, voteState } from "../../shared/vote";
import { useSiteSettings } from "~/hooks/use-site-settings";
import { initiativePath } from "@shared/initiative-path";
import { approvalError } from "@shared/raise";
import AddressCard from "~/components/admin/raise/AddressCard";
import PreviewCard from "~/components/admin/raise/PreviewCard";
import RaiseCard from "~/components/admin/raise/RaiseCard";
import { hasDraft } from "@shared/initiative-type";

/** The round the site runs now, before the page shows it. */
export const clientLoader = roundLoader;

const STATUS_HELP: Record<string, string> = {
  pending: "Submitted and waiting for review. It is not on the board yet.",
  approved: "Live on the board; its Safe takes donations.",
  rejected: "Hidden from the board. Approve it to publish it after all.",
  archived: "Hidden from the board; its public page stays reachable.",
};

/**
 * The team's page for one initiative: its text to read, status, Safe,
 * settings, pledges, donations and revisions. Its text and facts are edited
 * on the edit page the proposer uses.
 */
export default function ManageInitiative() {
  const adminApi = useAdminApi();
  const { session, signIn } = useSession();
  const { slug = "" } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const key = ["admin", "initiative", slug, sessionKey(session)] as const;
  const { data, isLoading, error } = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api<AdminInitiativePage>(`/api/admin/initiatives/${slug}`, { signal }),
    enabled: Boolean(session?.isAdmin),
  });
  // Once resolved, keep the editor on this ID even if its public URL is reused.
  const initiativeId = data?.initiative.id;
  useEffect(() => {
    if (initiativeId && slug !== initiativeId) {
      navigate(`/admin/initiatives/${initiativeId}`, { replace: true });
    }
  }, [initiativeId, slug, navigate]);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["admin"] });
  // Each section gets its own `run`, and the answer renders in that section
  // (`said`): the page is long, and a box under the title is off screen for
  // someone pressing "Add pledge" or "Recheck" far below it.
  const [msg, setMsg] = useState<(NonNullable<Msg> & { at: string }) | null>(null);
  // What its existing Safe's signers are now, when that stopped a restore.
  const [signersNow, setSignersNow] = useState<SafeSigners | null>(null);
  const { isConnected } = useWallet();
  const safe = useSafeDeploy(data?.initiative.id ?? "", refresh);
  // Waiting for a round admin, this initiative's part: only while the real round is open.
  const ROUND = useRound();
  const realOpen = ROUND.kind === "real" && roundDeployed(ROUND) &&
    Date.now() / 1000 < ROUND.closesAt;
  const queue = useRoundAdminQueue(
    "production",
    Boolean(session?.isAdmin) && realOpen && data?.initiative.status === "approved",
  );
  const runs = useBallotRuns("production");
  // The vote settings: past the deadline to qualify, the queue lists nothing ready.
  const site = useSiteSettings();
  const runAt = (at: string): Run => async (fn, ok) => {
    setMsg(null);
    try {
      const result = await fn();
      const text = typeof ok === "function" ? ok(result) : ok;
      if (text) setMsg({ at, kind: "ok", text });
      refresh();
      return true;
    } catch (e) {
      setMsg({ at, kind: "err", text: errorMessage(e) });
      return false;
    }
  };
  const said = (at: string, className = "mt-3") =>
    msg?.at === at && (
      // Brought into view when it lands below the fold ("nearest" is a no-op otherwise).
      <div ref={(el) => el?.scrollIntoView?.({ block: "nearest", behavior: "smooth" })}>
        <Status kind={msg.kind} className={className}>{msg.text}</Status>
      </div>
    );

  if (isLoading) return <PageSkeleton />;
  if (error || !data) {
    return (
      <PageMain detail>
        <Crumbs
          items={[{ label: "Initiatives", to: "/" }, { label: "Admin", to: "/admin" }]}
        />
        <p className="alert">
          {error instanceof ApiError && error.status === 404
            ? "There is no initiative at this address. It may have been deleted, or the link is wrong."
            : errorMessage(error)}
        </p>
      </PageMain>
    );
  }
  const r = data.initiative;
  const base = `/api/admin/initiatives/${r.id}`;
  const pct = r.goalUsd > 0 ? (data.summary.total / r.goalUsd) * 100 : 0;
  // Deploy first, approve second: the wallet prompt is the admin's sign-off on the Safe.
  // A raise that names a Safe waits for an admin to confirm it: none is deployed for it.
  const needsSafe = !r.safeAddress && Boolean(data.proposedSafe);
  const canApprove = !needsSafe && (Boolean(r.safeAddress) || isConnected);
  const tagged = r.categories.length > 0;
  const raiseProblem = r.type === "raise"
    ? approvalError(data.raise, r.goalUsd, Date.now() / 1000)
    : null;
  // The real vote is over: the server says so, or the latest it could end has passed.
  const voteOver = Boolean(data.voteClosed) ||
    (ROUND.kind === "real" && ROUND.closesAt > 0 && Date.now() / 1000 >= ROUND.closesAt);
  const onBallot = !voteOver && onBallotSlugs(ROUND).has(r.slug);
  // What the closed vote gave it: funded in full, its share gold on the bar (as the public page).
  const award = data.voteAward
    ? { ...data.voteAward, usd: dollars(data.voteAward.micro), extra: data.extraUsd }
    : undefined;
  // The queue's entry is the source of truth for Qualified and its blockers; a Put on the
  // ballot under way keeps its card until the page leaves.
  const ballotRun = runs.find((x) => x.ready.id === r.id);
  const ready = queue.data?.ready.find((x) => x.id === r.id && x.blocker?.kind !== "already");
  const ballotCard = ballotRun?.ready ??
    (r.status === "approved" && !onBallot && realOpen ? ready : undefined);
  const toSign = onBallot ? queue.data?.toSign.filter((x) => x.rfpId === r.id) ?? [] : [];
  // Qualified, not on the ballot, and the deadline to qualify has passed: where the Put on the
  // ballot card would be, a line says so (the real round only).
  const vote = site.data?.vote;
  const ballotShut = !ballotCard && r.status === "approved" && r.type !== "raise" &&
    !onBallot && realOpen &&
    Boolean(vote) && ballotClosed(vote!, Date.now() / 1000) &&
    voteState(data.summary.total, r.goalUsd, vote!).kind === "eligible";
  const run = runAt("status");
  const approve = (action: "approve" | "unarchive", ok: string, confirmed?: SafeSigners) =>
    run(async () => {
      // The Safe card reports the deploy itself; here it is why nothing was approved.
      if (!r.safeAddress) {
        await safe.ensureDeployed().catch((e) => {
          throw new Error("Not approved: " + walletErrorMessage(e));
        });
      }
      const signers = confirmed &&
        { threshold: confirmed.threshold, owners: confirmed.owners };
      try {
        await adminApi(`${base}/status`, { json: { action, signers } });
        setSignersNow(null);
      } catch (e) {
        setSignersNow(changedSigners(e));
        throw e;
      }
    }, ok);

  return (
    <PageMain detail>
      <Crumbs items={[{ label: "Initiatives", to: "/" }, { label: "Admin", to: "/admin" }]} />
      <h1 className="m-0 mb-3 mt-1.5 font-inter-tight text-[clamp(28px,4vw,44px)] font-bold leading-[1.1] tracking-[-.02em]">
        {r.title}
      </h1>
      <p className="m-0 flex flex-wrap items-center gap-3">
        <TypeBadge type={r.type} inline />
        {onBallot && <OnBallotChip />}
        {/* The status has its own panel below; the categories sit together. */}
        {r.categories.length > 0 && (
          <span className="flex flex-wrap items-center gap-1.5" data-categories="">
            {r.categories.map((slug) => <CategoryTag key={slug} slug={slug} />)}
          </span>
        )}
        <span className="small dim">
          created {dt(r.createdAt)} · <span className="mono">{r.slug}</span>
        </span>
      </p>

      <div className="mt-4 grid grid-cols-[1fr_340px] items-start gap-9 max-[960px]:grid-cols-1">
        <div className="min-w-0">
          <FundingHead
            summary={data.summary}
            goal={r.goalUsd}
            pct={pct}
            funded={r.type !== "raise" && r.goalUsd > 0 && data.summary.total >= r.goalUsd}
            award={award}
          />
          {data.goalRequest && (
            <GoalAwaiting
              className="mt-3"
              request={data.goalRequest}
              current={r.goalUsd}
              onDiscard={() =>
                void runAt("goal")(
                  () => api(`/api/admin/initiatives/${r.id}/goal-request`, { method: "DELETE" }),
                  "Goal change discarded.",
                )}
            />
          )}
          {said("goal")}

          <PendingEdit r={r} run={runAt("edit")} />
          {said("edit")}

          <InitiativeText r={r} />

          {r.status === "approved" && r.type !== "raise" && (
            <>
              <SectionHeading>Vote card summary</SectionHeading>
              <VoteSummary r={r} run={runAt("summary")} />
              {said("summary")}
            </>
          )}

          <SectionHeading>Settings</SectionHeading>
          {r.contact === undefined && (
            <ConfirmPrivateFields onConfirm={() => qc.invalidateQueries({ queryKey: key })} />
          )}
          <SettingsForm r={r} run={runAt("settings")} onBallot={Boolean(data.onBallot)} />
          {said("settings")}

          <SectionHeading count={data.pledges.length}>Backer pledges</SectionHeading>
          <Pledges page={data} base={base} run={runAt("pledges")} />
          {said("pledges")}
          {toSign.length > 0 && (
            <TodoSection
              title="Pledges to sign"
              count={toSign.length}
              empty=""
              className="mt-3.5"
            >
              <PledgesToSign items={toSign} asOf={queue.dataUpdatedAt} oneInitiative />
            </TodoSection>
          )}

          <SectionHeading count={data.donations.length}>Donations</SectionHeading>
          <Donations page={data} base={base} run={runAt("donations")} />
          {said("donations")}

          <SectionHeading count={data.revisions.length}>Revisions</SectionHeading>
          <Revisions page={data} base={base} run={runAt("revisions")} />
          {said("revisions")}
        </div>

        <StickyAside className="flex flex-col gap-3.5 max-[960px]:static">
          <div className="panel">
            <span className="k">Status</span>
            <p className="m-0 flex items-center gap-2.5">
              <StatusChip status={r.status} />
              <span className="small dim">{STATUS_HELP[r.status]}</span>
            </p>
            <div className="mt-3.5 flex flex-wrap gap-2">
              {r.status !== "approved" && r.status !== "archived" && (
                <Button
                  variant="primary"
                  sm
                  disabled={!canApprove || !tagged || raiseProblem !== null}
                  loading={safe.busy}
                  title={!tagged
                    ? "Add at least one category to approve."
                    : needsSafe
                    ? "Confirm its Safe to approve."
                    : raiseProblem
                    ? raiseProblem
                    : canApprove
                    ? undefined
                    : "Connect a wallet: approving deploys the Safe"}
                  onClick={() =>
                    approve(
                      "approve",
                      r.safeAddress
                        ? "Initiative approved."
                        : "Safe deployed and initiative approved.",
                    )}
                >
                  Approve
                </Button>
              )}
              {r.status === "pending" && (
                <Button
                  variant="danger"
                  sm
                  onClick={() =>
                    run(
                      () => adminApi(`${base}/status`, { json: { action: "reject" } }),
                      "Rejected.",
                    )}
                >
                  Reject
                </Button>
              )}
              {r.status === "approved" && (
                <Button
                  variant="ghost"
                  sm
                  onClick={() =>
                    run(
                      () => adminApi(`${base}/status`, { json: { action: "archive" } }),
                      "Archived.",
                    )}
                >
                  Archive
                </Button>
              )}
              {r.status === "archived" && (
                <Button
                  sm
                  disabled={!canApprove || !tagged || raiseProblem !== null}
                  loading={safe.busy}
                  title={!tagged
                    ? "Add at least one category to approve."
                    : needsSafe
                    ? "Confirm its Safe to approve."
                    : raiseProblem
                    ? raiseProblem
                    : canApprove
                    ? undefined
                    : "Connect a wallet: approving deploys the Safe"}
                  onClick={() => approve("unarchive", "Re-approved.")}
                >
                  Re-approve
                </Button>
              )}
              {r.status !== "approved" && (
                <LinkButton variant="ghost" sm to={initiativePath(r)}>Public page</LinkButton>
              )}
            </div>
            {!tagged && r.status !== "approved" && (
              <p className="m-0 mt-2.5 small text-dao-amber">
                Add at least one category to approve.
              </p>
            )}
            {needsSafe && r.status !== "approved" && (
              <p className="m-0 mt-2.5 small text-dao-amber">Confirm its Safe to approve.</p>
            )}
            {raiseProblem && r.status !== "approved" && (
              <p className="m-0 mt-2.5 small text-dao-amber">{raiseProblem}</p>
            )}
            {said("status")}
            {signersNow && r.status === "archived" && (
              <ConfirmSigners
                safe={signersNow}
                onConfirm={() => void approve("unarchive", "Re-approved.", signersNow)}
              />
            )}
          </div>

          <RaiseCard page={data} />
          {data.previewPassword && <PreviewCard page={data} />}

          {ballotCard && <PutOnBallotCard ready={ballotCard} />}
          {ballotShut && (
            <div className="panel">
              <p className="small dim m-0">No more initiatives can be added to the ballot.</p>
            </div>
          )}

          <CategoriesPanel r={r} run={runAt("categories")} />
          {said("categories")}

          <SafeCard page={data} safe={safe} onChange={refresh} />
          <AddressCard page={data} />

          {hasDraft(r) && <OpenPoints r={r} pledges={data.pledges} />}

          <div className="panel">
            <span className="k">Links</span>
            <ul className="m-0 flex list-none flex-col gap-2 p-0 small">
              <li>
                <Link to={initiativePath(r)}>
                  Public page{r.status !== "approved" && " (unlisted)"}
                </Link>
              </li>
              <li>
                <a
                  href={`/initiative/${r.slug}.md`}
                  target="_blank"
                  rel="noopener"
                  title="The public initiative as a content file"
                >
                  <FileText className="mr-1.5 inline size-3.5 align-[-2px]" />
                  Public markdown file
                </a>
              </li>
              <li>
                <button
                  type="button"
                  className="cursor-pointer border-0 bg-transparent p-0 text-dao-green hover:underline"
                  title="With status, proposer, contact and funders. Never share it."
                  onClick={() =>
                    runAt("links")(async () => {
                      const md = await withReauthentication(
                        () => apiText(`/initiative/${r.slug}-PRIVATE.md`),
                        signIn,
                      );
                      const url = URL.createObjectURL(new Blob([md], { type: "text/markdown" }));
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = `${r.slug}-PRIVATE.md`;
                      a.click();
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                    })}
                >
                  <Download className="mr-1.5 inline size-3.5 align-[-2px]" />
                  Private markdown file (download)
                </button>
              </li>
              {r.discourseUrl && (
                <li>
                  <a href={r.discourseUrl} target="_blank" rel="noopener">
                    <MessageSquare className="mr-1.5 inline size-3.5 align-[-2px]" />
                    {discussionKind(r.discourseUrl) === "telegram"
                      ? "Group discussion"
                      : "Forum thread"}
                  </a>
                </li>
              )}
              {r.safeAddress && (
                <li>
                  <a
                    href={`https://eth.blockscout.com/address/${r.safeAddress}`}
                    target="_blank"
                    rel="noopener"
                  >
                    <ExternalLink className="mr-1.5 inline size-3.5 align-[-2px]" />
                    Safe on Blockscout
                  </a>
                </li>
              )}
            </ul>
            {said("links")}
          </div>
        </StickyAside>
      </div>
    </PageMain>
  );
}
