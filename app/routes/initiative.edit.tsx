import { useEffect, useMemo, useState } from "react";
import ConfirmPrivateFields from "~/components/admin/ConfirmPrivateFields";
import { useAdminApi } from "~/hooks/use-admin-api";
import StickyAside from "~/components/layout/StickyAside";
import { Link, useNavigate, useParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Settings2 } from "lucide-react";
import Crumbs from "~/components/layout/Crumbs";
import PageMain from "~/components/layout/PageMain";
import Skeleton from "~/components/ui/Skeleton";
import Status from "~/components/ui/Status";
import { LinkButton } from "~/components/ui/Button";
import Identity from "~/components/wallet/Identity";
import InitiativeForm from "~/components/initiative-form/InitiativeForm";
import { fromRaise, raisePayload } from "~/components/raise-form/raise-draft";
import type { SubmitPayload } from "~/components/initiative-form/types";
import { fromInitiative } from "~/components/initiative-form/useDraft";
import { useSession } from "~/context/session";
import { initiativeKey, useInitiative } from "~/hooks/use-initiative";
import { useRevision } from "~/hooks/use-revision";
import { api, ApiError, errorMessage } from "~/lib/api";
import type {
  DraftInitiative,
  GoalRequestJson,
  Initiative,
  InitiativePage,
  PageRaise,
  Pledge,
} from "~/lib/api-types";
import GoalAwaiting from "~/components/admin/initiative/GoalAwaiting";
import { pageFactsPatch, rowFacts, textBody, textChanged } from "~/lib/edit-initiative";
import { CONTACT_EMAIL, CONTACT_MAILTO, SITE_NAME } from "~/data/site";
import { generateMeta } from "~/utils/meta";
import { initiativePath } from "@shared/initiative-path";
import { hasDraft } from "@shared/initiative-type";
import type { RaiseBody } from "@shared/raise-body";

export function meta() {
  return generateMeta({ title: "Edit initiative" });
}

/**
 * The proposer's edit page, on the same form as the submit page. Sections,
 * milestones, links, title, summary and categories are always editable and
 * every save is a new public revision. While the initiative is pending the page facts
 * (type, goal, duration, recipient, reviewer, forum link) and the private
 * fields can change too; after approval those belong to the team, except the
 * goal, which the proposer may change with the milestones in an edit. It is the
 * team's editor as well: an admin works under the same rules, tagged as the
 * team, and the facts are never locked for them. The proposer's edit to an
 * approved initiative does not go live: it waits for the team, the form then
 * starts from that edit, and saving again replaces it.
 */
export default function EditInitiative() {
  const { slug = "" } = useParams();
  const { session, address } = useSession();
  const { data: page, isLoading, error, isPlaceholderData } = useInitiative(slug);

  useEffect(() => {
    if (page) document.title = `Edit · ${page.initiative.title} · ${SITE_NAME}`;
  }, [page]);

  const r = page?.initiative;
  const mine = Boolean(
    session && r?.proposer && session.address.toLowerCase() === r.proposer.toLowerCase(),
  );
  const team = Boolean(session?.isAdmin);
  const allowed = mine || team;
  const open = r?.status === "pending" || r?.status === "approved";
  // Approval is a review of the text: the proposer's edit to it waits for the
  // team, an admin's edit to their own initiative included.
  const hold = (!team || mine) && r?.status === "approved";
  const waitingN = hold && r?.pendingRevision ? r.pendingRevision : null;
  const waiting = useRevision(slug, waitingN);
  const edit = waitingN ? waiting.data : undefined;
  // The row the form starts from: the edit in review when there is one.
  const base = useMemo(
    () =>
      r && edit
        ? {
          ...r,
          title: edit.title,
          summary: edit.summary,
          details: edit.details,
          sections: edit.sections,
          milestones: edit.milestones,
          links: edit.links,
          categories: edit.categories ?? r.categories,
          goalUsd: edit.goalUsd ?? r.goalUsd,
        }
        : r,
    [r, edit],
  );

  let body: React.ReactNode;
  // the board placeholder has no pledges, and the form reads its draft once
  if (isLoading || isPlaceholderData || (waitingN && !edit && !waiting.error)) {
    body = (
      <div className="panel mt-2 flex flex-col gap-3">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  } else if (!page || !r) {
    const gone = error instanceof ApiError && error.status === 404;
    body = (
      <div className="panel mt-2 flex flex-col gap-3">
        <p className="m-0 font-inter-tight text-[15px] font-semibold">
          {gone && !session
            ? "Sign in with the wallet that proposed this initiative"
            : "This initiative could not be loaded."}
        </p>
        <p className="m-0 small dim">
          {gone && !session
            ? "Use the Connect wallet button in the top right. A submission under review is only visible to its proposer."
            : gone
            ? "There is no initiative at this address that this wallet can edit."
            : errorMessage(error)}
        </p>
        <Link className="btn self-start" to="/">All initiatives</Link>
      </div>
    );
  } else if (!allowed) {
    body = (
      <div className="panel mt-2 flex flex-col gap-3">
        <p className="m-0 font-inter-tight text-[15px] font-semibold">
          Only the proposer can edit this initiative
        </p>
        <p className="m-0 small dim inline-flex flex-wrap items-center gap-1.5">
          {r.proposer
            ? (
              <>
                It was proposed by <Identity address={r.proposer} size={18} />
                {address && <>; you are signed in as {<Identity address={address} size={18} />}.</>}
              </>
            )
            : "It was published from a content file, so it has no proposer wallet."}
        </p>
        <LinkButton className="self-start" to={initiativePath(r)}>
          Back to the initiative
        </LinkButton>
      </div>
    );
  } else if (!open) {
    body = (
      <div className="panel mt-2 flex flex-col gap-3">
        <p className="m-0 font-inter-tight text-[15px] font-semibold">
          This initiative is no longer open for edits
        </p>
        <p className="m-0 small dim">
          It is {r.status}. Email <a href={CONTACT_MAILTO}>{CONTACT_EMAIL}</a>{" "}
          if it should be reopened.
        </p>
        <LinkButton className="self-start" to={initiativePath(r)}>
          Back to the initiative
        </LinkButton>
      </div>
    );
  } else if (!hasDraft(r) && !(team && page.raise && r.raiseBody)) {
    body = (
      <div className="panel mt-2 flex flex-col gap-3">
        <p className="m-0 font-inter-tight text-[15px] font-semibold">
          Only the team can edit a raise
        </p>
        <LinkButton className="self-start" to={initiativePath(r)}>
          Back to the initiative
        </LinkButton>
      </div>
    );
  } else {
    body = null;
  }

  return (
    <PageMain detail>
      <Crumbs
        items={[
          { label: "Initiatives", to: "/" },
          ...(r ? [{ label: r.title, to: initiativePath(r) }] : []),
        ]}
      />
      <h1 className="mb-3 mt-1.5 font-inter-tight text-[clamp(26px,4vw,40px)] font-medium leading-[1.12] tracking-[-.02em]">
        Edit initiative
      </h1>
      <p className="mt-3.5 max-w-[760px] font-inter-tight text-[15px] font-light leading-[1.65] text-muted">
        {hold
          ? "This initiative is approved, so your edit goes to the team first: the public page keeps the approved version until the team accepts it. Every published version is kept in the history on the initiative page."
          : r && !hasDraft(r) && r.status === "pending"
          ? "Changes show on the page as soon as you save, to everyone with the preview password. Every version is kept; the public history starts once it is approved."
          : "Changes go live as soon as you save. Every version is kept and anyone can browse the history on the initiative page."}
      </p>
      {edit && body === null && (
        <Status kind="wait" className="mt-4 max-w-[760px]">
          Your last edit is waiting for review. The form starts from it, and saving again replaces
          it.
        </Status>
      )}

      {body === null && page && r && base && hasDraft(base)
        ? (
          <PrivateEditor
            key={r.id}
            r={base}
            pledges={page.pledges}
            team={team}
            mine={mine}
            hold={hold}
            onBallot={Boolean(page.onBallot)}
            goalRequest={page.goalRequest}
            liveGoal={r.goalUsd}
          />
        )
        : body === null && r?.raiseBody && page?.raise
        ? <RaiseEditor key={r.id} page={page} raise={page.raise} body={r.raiseBody} />
        : (
          <div className="mt-4 grid grid-cols-[1fr_340px] items-start gap-9 max-[960px]:grid-cols-1">
            <div className="min-w-0">{body}</div>
            <StickyAside className="flex flex-col gap-3.5 max-[960px]:static max-[960px]:order-first">
              <WhatYouCanChange
                status={r?.status}
                manage={session?.isAdmin && r ? `/admin/initiatives/${r.slug}` : undefined}
                hold={hold}
              />
              <RevisionsCard hold={hold} />
            </StickyAside>
          </div>
        )}
    </PageMain>
  );
}

/** What can change, by status; an admin also gets the way to everything else (`manage`). */
function WhatYouCanChange(
  { status, manage, hold }: { status?: Initiative["status"]; manage?: string; hold?: boolean },
) {
  return (
    <div className="panel">
      <span className="k">What you can change</span>
      <p className="m-0 small dim">
        {manage && hold
          ? "As an admin you can change the facts here directly. This is your own initiative, so text edits and the goal wait for another admin to accept them, like any proposer's. Categories alone change at once, unless an edit of yours is already waiting."
          : manage
          ? "As an admin you can change everything here, the facts locked after approval included. The same checks apply, and your edits are tagged as the team's."
          : status === "pending"
          ? "Everything you submitted can still be changed here. Backers are added by the team."
          : (
            <>
              Locked after approval: type, duration, recipient and the private fields. Email{" "}
              <a href={CONTACT_MAILTO}>{CONTACT_EMAIL}</a>{" "}
              to change them. The goal can change with the milestones: the team reviews it with your
              edit.
            </>
          )}
      </p>
      {manage && (
        <LinkButton variant="ghost" className="mt-3 w-full" to={manage}>
          <Settings2 className="size-[15px]" />Manage initiative
        </LinkButton>
      )}
    </div>
  );
}

/** On the ballot the round leads (#149): what that means for this form, and a new goal
 * that is waiting for a round admin to sign it. */
function OnTheBallot(
  { goalRequest, liveGoal }: { goalRequest?: GoalRequestJson; liveGoal: number },
) {
  return (
    <div className="panel">
      <span className="k">On the ballot</span>
      <p className="m-0 small dim">
        Type and affiliations change only on the round. A new goal waits for a round admin to sign
        it.
      </p>
      {goalRequest && <GoalAwaiting className="mt-3" request={goalRequest} current={liveGoal} />}
    </div>
  );
}

function RevisionsCard({ hold }: { hold: boolean }) {
  return (
    <div className="panel">
      <span className="k">Revisions</span>
      <p className="m-0 small dim">
        {hold
          ? "Once the team accepts it, your edit is a new revision with your wallet as its author."
          : "Each save is a new revision with your wallet as its author."}{" "}
        Older revisions stay readable, with a word-by-word view of what changed.
      </p>
    </div>
  );
}

/** The form snapshots its initial fields. Background polls must not replace
 * an in-progress draft when the five-minute private-read window ends. */
function PrivateEditor(
  props: {
    r: DraftInitiative;
    pledges: Pledge[];
    team: boolean;
    mine: boolean;
    hold: boolean;
    onBallot: boolean;
    goalRequest?: GoalRequestJson;
    liveGoal: number;
  },
) {
  const [initial, setInitial] = useState<DraftInitiative | null>(() =>
    props.r.contact !== undefined && props.r.funders !== undefined ? props.r : null
  );
  if (initial) return <EditForm {...props} r={initial} />;
  return (
    <ConfirmPrivateFields
      onConfirm={async () => {
        const fresh = await api<InitiativePage>(
          `/api/initiatives/${encodeURIComponent(props.r.slug)}`,
        );
        if (
          fresh.initiative.id !== props.r.id || fresh.initiative.contact === undefined ||
          fresh.initiative.funders === undefined
        ) throw new Error("Private contacts are unavailable for this wallet.");
        if (hasDraft(fresh.initiative)) setInitial(fresh.initiative);
      }}
    />
  );
}

/** A raise in the same form. It starts from the page as it was when it opened: a background
 * refresh never replaces what the admin is typing, and the server refuses a save over a newer
 * text. */
function RaiseEditor(props: { page: InitiativePage; raise: PageRaise; body: RaiseBody }) {
  const [{ page, raise, body }] = useState(props);
  const r = page.initiative;
  const [initial] = useState(() => fromRaise(r, raise, body));
  const navigate = useNavigate();
  const qc = useQueryClient();
  const adminApi = useAdminApi();
  const manage = `/admin/initiatives/${r.slug}`;
  return (
    <InitiativeForm
      mode="edit"
      initial={initial}
      categories={{}}
      showTypePicker={false}
      submitLabel="Save as a new revision"
      previewAs={{
        status: r.status,
        createdAt: r.createdAt,
        live: { raise, summary: page.summary },
      }}
      onSubmit={async (_payload, draft) => {
        await adminApi(`/api/initiatives/${encodeURIComponent(r.slug)}/revisions`, {
          json: { ...raisePayload(draft, initial), initiativeId: r.id, revision: r.revision },
        });
        await qc.invalidateQueries({ queryKey: initiativeKey(r.slug) });
        void qc.invalidateQueries({ queryKey: ["board"] });
        void qc.invalidateQueries({ queryKey: ["admin"] });
        void qc.invalidateQueries({ queryKey: ["revision", r.slug] });
        navigate(manage);
      }}
      asideTop={
        <div className="panel">
          <span className="k">What you can change</span>
          <p className="m-0 small dim">
            Everything on the page{r.status === "pending"
              ? ""
              : ", except the goals: they are fixed since it was approved"}. Its Safe, address and
            preview password are on its admin page. Uploading its content file later replaces what
            you write here.
          </p>
          <LinkButton variant="ghost" className="mt-3 w-full" to={manage}>
            <Settings2 className="size-[15px]" />Manage initiative
          </LinkButton>
        </div>
      }
      asideBottom={<RevisionsCard hold={false} />}
      footer={
        <p className="m-0 mt-3.5 text-center">
          <Link className="btn btn-ghost btn-sm" to={manage}>Cancel</Link>
        </p>
      }
    />
  );
}

function EditForm(
  { r, pledges, team, mine, hold, onBallot, goalRequest, liveGoal }: {
    /** The row with the text the form starts from (the edit in review, if any). */
    r: DraftInitiative;
    pledges: Pledge[];
    team: boolean;
    mine: boolean;
    /** Saving sends the edit for review instead of publishing it. */
    hold: boolean;
    /** On the production ballot (#149): the round leads the type, affiliations and goal. */
    onBallot: boolean;
    goalRequest?: GoalRequestJson;
    /** The goal the page has now (an edit in review may carry another). */
    liveGoal: number;
  },
) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { requireSession } = useSession();
  const adminApi = useAdminApi();
  // The facts lock on approval for the proposer, never for the team.
  const open = r.status === "pending" || team;
  // The team comes from the admin page and goes back to it.
  const back = team && !mine ? `/admin/initiatives/${r.slug}` : initiativePath(r);
  const initial = useMemo(() => fromInitiative(r, pledges), [r, pledges]);
  const path = `/api/initiatives/${encodeURIComponent(r.slug)}`;

  async function onSubmit(payload: SubmitPayload) {
    await requireSession();
    // A held edit carries the goal, with the milestones that add up to it.
    const facts = open ? withoutHeldGoal(pageFactsPatch(payload, r), hold) : null;
    const text = textChanged(payload, r);
    // Categories are part of the proposal: they change with the text, in the revision.
    const cats = payload.categories.join() !== r.categories.join()
      ? { categories: payload.categories }
      : null;
    // After approval the goal is the one fact the proposer can still change:
    // it travels in the edit, with the milestones that add up to it.
    const goal = hold && payload.goal !== rowFacts(r).goal;
    if (!facts && !text && !cats && !goal) throw new Error("Nothing changed.");
    let patched = false;
    try {
      if (facts) {
        const request = team ? adminApi : api;
        await request(path, {
          method: "PATCH",
          json: { ...facts, initiativeId: r.id, revision: r.revision },
        });
        patched = true;
      }
      if (text || cats || goal) {
        // Sent with any text of a held edit, so one that already set the goal keeps it.
        const edited = text || goal
          ? { ...textBody(payload), ...(hold ? { goal: payload.goal } : null) }
          : null;
        await api(`${path}/revisions`, {
          json: { ...edited, ...cats, initiativeId: r.id, revision: r.revision },
        });
      }
    } catch (err) {
      // the facts are saved even when the text was refused: show the row as it is now
      if (patched) void qc.invalidateQueries({ queryKey: initiativeKey(r.slug) });
      throw err;
    }
    await qc.invalidateQueries({ queryKey: initiativeKey(r.slug) });
    void qc.invalidateQueries({ queryKey: ["board"] });
    void qc.invalidateQueries({ queryKey: ["admin"] });
    void qc.invalidateQueries({ queryKey: ["mine"] });
    void qc.invalidateQueries({ queryKey: ["revision", r.slug] });
    navigate(back);
  }

  return (
    <InitiativeForm
      mode="edit"
      initial={initial}
      locked={!open}
      goalOpen={hold}
      onSubmit={onSubmit}
      categories={{}}
      submitLabel={hold ? "Send edit for review" : "Save as a new revision"}
      showBackers={false}
      showPrivate={open}
      showTypePicker={open && !onBallot}
      showRules={false}
      autosaveKey={null}
      previewAs={r}
      asideTop={
        <>
          {onBallot && <OnTheBallot goalRequest={goalRequest} liveGoal={liveGoal} />}
          <WhatYouCanChange
            status={r.status}
            manage={team ? `/admin/initiatives/${r.slug}` : undefined}
            hold={hold}
          />
        </>
      }
      asideBottom={<RevisionsCard hold={hold} />}
      footer={
        <p className="m-0 mt-3.5 text-center">
          <Link className="btn btn-ghost btn-sm" to={back}>Cancel</Link>
        </p>
      }
    />
  );
}

/** The facts to PATCH, less the goal when it travels in a held edit; null when nothing is left. */
function withoutHeldGoal<T extends Record<string, unknown>>(facts: T | null, hold: boolean) {
  if (!facts || !hold || !("goal" in facts)) return facts;
  const { goal: _, ...rest } = facts;
  return Object.keys(rest).length ? rest : null;
}
