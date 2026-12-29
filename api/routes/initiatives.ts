import { type Context, Hono } from "hono";
import type { Deps, Vars } from "../middleware/context.ts";
import { HttpError } from "../lib/errors.ts";
import { assertOffBallot } from "../services/ballot-lock.ts";
import { goalStop } from "../../shared/vote/ballot-facts.ts";
import {
  assertGoalOpen,
  ballotFor,
  goalRequestJson,
  requestGoal,
  settleOnRead,
} from "../services/goal-requests.ts";
import { requireClientIp } from "../middleware/ip.ts";
import { assertInitiativeIdentity, assertSameRevision } from "../lib/initiative-identity.ts";
import { assertFields, jsonBody, s } from "../lib/body.ts";
import { auditAs } from "../services/audit.ts";
import { addRaise, RAISE_FIELDS, reviseRaise } from "../services/raise-edit.ts";
import { assertRecentAuth, requireAuth } from "../middleware/auth.ts";
import { isPrivate, previewLock, unlockTries } from "../lib/preview-lock.ts";
import { canReadPrivateFields } from "../lib/private-fields.ts";
import {
  adminInitiative,
  donationJson,
  pledgeJson,
  publicInitiative,
  raiseJson,
  revisionJson,
  revisionMeta,
  rootPathJson,
  swapsJson,
} from "../lib/json.ts";
import { cleanText, parseGoal, validateForumUrl } from "../lib/validate.ts";
import { pctOf } from "./board.ts";
import { voteOutcomeFor } from "../services/vote-final-awards.ts";
import { applyAward, awardContext, servedSummary } from "../services/award-funding.ts";
import { isDaoPayment } from "../lib/dao-payment.ts";
import {
  MAX_FUNDERS,
  REVISIONS_PER_HOUR_PER_ADDRESS,
  SUBMISSIONS_PER_HOUR_PER_IP,
  TOKENS,
} from "../config.ts";
import type { Initiative, Pledge, Revision, Session } from "../db/types.ts";
import { isLive, publicFrom } from "../db/revisions.ts";
import { rewriteBriefSoon } from "../services/vote-briefs.ts";
import { isPublished, pickText } from "../db/initiatives.ts";
import { ledgerStatus, refreshLedger, safeApiPausedUntil } from "../services/ledger.ts";
import { sharedChainState } from "../services/chain-state.ts";
import { chainStateFresh, tokensUsable } from "../chain/mod.ts";
import {
  assertNoErrors,
  mergeFindings,
  readBackers,
  readStructured,
  TEXT_FIELDS,
} from "../lib/structured.ts";
import { PAGE_FACT_FIELDS, readPageFacts } from "../lib/page-facts.ts";
import { takesMoney } from "../../shared/raise.ts";
import { readCategories } from "../../shared/categories.ts";
import { ownsUpload } from "./uploads.ts";
import {
  bodyKey,
  type CheckBacker,
  checkSubmission,
  type DraftType,
  type Finding,
  isStructured,
  LIMITS,
  parseAmount,
} from "../../shared/draft/mod.ts";

export const decimalsOf = (sym: string): number | undefined => TOKENS[sym]?.[1];

/** Stored pledges as the backers the rules read (withdrawn ones do not count). */
export const pledgeBackers = (pledges: Pledge[]): CheckBacker[] =>
  pledges.filter((p) => p.status !== "withdrawn" && p.company)
    .map((p) => ({ org: p.company, amountUsd: p.amountUsd, url: p.url }));

/** The text rules of an edit: title, summary, sections, milestones against
 * the goal (the stored one, or the one the edit sets), links. The other page
 * facts and backers are checked where they are edited; the stored pledges still count as backers here, since a top-up's
 * adoption floor is measured against what this grant raises. */
export function editChecks(
  initiative: Pick<Initiative, "topup" | "goalUsd"> & { type: DraftType },
  text: {
    title: string;
    summary: string;
    sections: Initiative["sections"];
    milestones: Initiative["milestones"];
    links: Initiative["links"];
  },
  backers: CheckBacker[],
) {
  return checkSubmission({
    type: initiative.type,
    topup: Boolean(initiative.topup),
    page: {
      title: text.title,
      summary: text.summary,
      goal: initiative.goalUsd,
      duration: "",
      recipient: "",
      funders: "",
      contact: "",
    },
    sections: text.sections,
    milestones: text.milestones,
    links: text.links,
    backers,
  }, "edit");
}

export function initiativeRoutes(deps: Deps) {
  /** 409 when the ballot initiative in `slot` settled or was withdrawn (#149). */
  const assertGoalChangeable = async (slot: number) => {
    const stop = goalStop(await deps.ballotStanding?.() ?? null, slot);
    if (stop) throw new HttpError(409, stop);
  };
  const r = new Hono<Vars>();
  const { db, config } = deps;
  const lock = previewLock(deps);
  const countTry = unlockTries(deps);

  /** Site nickname or ENS primary name (ENS answers are cached server-side). */
  const hasDisplayName = async (address: string) =>
    Boolean((await db.profiles.get(address)).nickname) ||
    Boolean((await deps.ens.reverse(address)).name);

  const isProposer = (initiative: Initiative, user: Session | null) =>
    Boolean(
      user && initiative.proposer &&
        initiative.proposer.toLowerCase() === user.address.toLowerCase(),
    );

  /**
   * Published rows for everyone, and a pending one too: its link works for
   * anyone who has it (#73), though nothing lists it (board, feeds, <slug>.md)
   * and the page is served noindex. A rejected one is for its proposer and
   * admins, so it can be read again. A pending raise also needs its password
   * (lib/preview-lock.ts).
   */
  /** Slug → id as this isolate last read them (the page polls every 15 s). */
  const slugIds = new Map<string, string>();
  const rememberSlug = (slug: string, id: string) => {
    if (slugIds.get(slug) === id) return;
    if (slugIds.size >= 500) slugIds.delete(slugIds.keys().next().value!);
    slugIds.set(slug, id);
  };

  const visibleOr404 = async (
    c: Context<Vars>,
    mutation?: Record<string, unknown>,
    /** The slug's id, when the caller already read it. */
    knownId?: string | null,
    /** Its row, when the caller already read that too. */
    knownRow?: Initiative | null,
  ): Promise<Initiative> => {
    const slug = c.req.param("slug")!;
    const user = c.var.user;
    const initiative = knownId === undefined
      ? await db.initiatives.bySlug(slug)
      : knownId
      ? knownRow !== undefined ? knownRow : await db.initiatives.get(knownId)
      : null;
    if (initiative) await lock.assertCanRead(c.req.raw, initiative, user);
    if (initiative && mutation) {
      await assertInitiativeIdentity(db, slug, initiative, mutation.initiativeId);
    }
    const ok = initiative && (
      ["approved", "archived", "pending"].includes(initiative.status) ||
      (initiative.status === "rejected" && (user?.isAdmin || isProposer(initiative, user)))
    );
    if (!ok) throw new HttpError(404, "not found");
    return initiative;
  };

  /** The proposer (or an admin) may act on this row; everyone else is refused. */
  /** Throws unless `user` may edit the row: its proposer, or an admin. */
  const assertEditor = (initiative: Initiative, user: Session) => {
    if (!isProposer(initiative, user) && !user.isAdmin) {
      throw new HttpError(403, "Only the proposer can edit this initiative.");
    }
  };
  const editableBy = async (c: Context<Vars>, body: Record<string, unknown>) => {
    const user = c.var.user!;
    const initiative = await visibleOr404(c, body);
    assertEditor(initiative, user);
    return { initiative, proposer: isProposer(initiative, user) };
  };

  /** The admin's note when the proposer's latest edit was turned down and
   * nothing was saved since; null otherwise. */
  const lastRejection = async (x: Initiative) => {
    if (x.pendingRevision || !x.lastRevision || x.lastRevision <= x.revision) return null;
    const last = await db.revisions.get(x.id, x.lastRevision);
    return last?.state === "rejected"
      ? { n: last.n, note: last.note ?? "", at: last.reviewedAt ?? last.createdAt }
      : null;
  };

  /** What the signed-in wallet proposed, any status, newest first. Before "/:slug". */
  r.get("/mine", requireAuth, async (c) => {
    const user = c.var.user!;
    const rows = await db.initiatives.list(["pending", "approved", "rejected", "archived"]);
    const initiatives = await Promise.all(
      rows
        .filter((x) => isProposer(x, user))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(async (x) => ({
          slug: x.slug,
          ...rootPathJson(x),
          title: x.title,
          type: x.type,
          status: x.status,
          goalUsd: x.goalUsd,
          createdAt: x.createdAt,
          editInReview: Boolean(x.pendingRevision),
          editRejected: await lastRejection(x),
        })),
    );
    return c.json({ initiatives });
  });

  /** Affiliations by slug, for the vote deploy (scripts/vote-deploy.ts). Not UI: the page
   * never shows them; they ship in the round file and /vote/llms.txt anyway. */
  r.get("/affiliations", async (c) => {
    const rows = await db.initiatives.cards("approved");
    return c.json({
      affiliations: Object.fromEntries(
        rows.filter((x) => x.affiliations?.length).map((x) => [x.slug, x.affiliations]),
      ),
    });
  });

  r.get("/:slug", async (c) => {
    const user = c.var.user;
    const slug = c.req.param("slug");
    // The page's rows need only the id: read them alongside the row, not after it. The
    // id this isolate last found for the slug saves the index read on a poll; the row
    // must still carry the slug, or the index is read (a moved or reused slug).
    const knownId = slugIds.get(slug);
    let id = knownId ?? await db.initiatives.idBySlug(slug);
    let rowsRead = id ? db.cards.pageRows(id) : null;
    rowsRead?.catch(() => {});
    let row = id ? await db.initiatives.get(id) : null;
    if (knownId && row?.slug !== slug) {
      slugIds.delete(slug);
      id = await db.initiatives.idBySlug(slug);
      rowsRead = id ? db.cards.pageRows(id) : null;
      rowsRead?.catch(() => {});
      row = id ? await db.initiatives.get(id) : null;
    }
    let initiative = await visibleOr404(c, undefined, id, row);
    rememberSlug(slug, initiative.id);
    // A pending row has no Safe and takes no money: its link (#73) reads, and
    // never starts a ledger or chain refresh.
    const asked = c.req.query("refresh") === "1" && isPublished(initiative);
    const paused = asked && await deps.maintenance.on();
    const refresh = asked && !paused;
    if (refresh) await refreshLedger(deps, initiative);
    // Pledges, donations and the revision list come as one value (db/cards.ts pageRows).
    const [page, chainState, ledger, pausedUntil, ballot] = await Promise.all([
      // A refresh may have saved donations since the early read.
      refresh ? db.cards.pageRows(initiative.id) : rowsRead!,
      sharedChainState(deps, refresh),
      ledgerStatus(deps, initiative),
      safeApiPausedUntil(deps),
      ballotFor(db, initiative, { recent: true }),
    ]);
    const { pledges, donations: rows } = page;
    const from = publicFrom(initiative);
    const revisions = page.revisions.filter((v) => user?.isAdmin || (!v.archived && v.n >= from));
    const donations = rows.filter((d) => d.status === "confirmed");
    // A goal the round has now: the page takes it (#149).
    const settled = await settleOnRead(
      db,
      () => deps.maintenance.on(),
      ballot.manifest,
      initiative,
      ballot.goalRequest,
    );
    initiative = settled.row;
    // The real vote, once closed: what it gave this initiative (the board's voteAward).
    const { voteClosed, voteAward } = await voteOutcomeFor(
      db.kv,
      ballot.manifest,
      initiative.slug,
      deps.now(),
    );
    // While the Safe API is rate limiting us, the ledger is not due (ledgerStatus).
    if (ledger && pausedUntil > deps.now()) ledger.refreshDue = false;
    const [read, awards] = await Promise.all([
      deps.funding.summaryFrom(initiative, pledges, donations, refresh),
      voteAward ? awardContext(deps, ballot.manifest) : null,
    ]);
    // What TheDAO pays to reach the goal; its own payments are not donations.
    const funded = applyAward(awards, initiative, read);
    const summary = funded?.summary ?? servedSummary(read);
    if (paused) summary.refreshDue = false;
    const privateFields = canReadPrivateFields(initiative, user, deps.now());
    const raise = raiseJson(initiative, summary.total, deps.now());
    // Only approved pages are for search engines: pending and archived ones are not (#87).
    if (initiative.status !== "approved") c.header("X-Robots-Tag", "noindex");
    return c.json({
      refreshDue: !paused && !chainStateFresh(chainState, deps.now()),
      initiative: user?.isAdmin || privateFields
        ? adminInitiative(initiative, privateFields)
        : publicInitiative(initiative),
      raise,
      revisions: revisions.map(revisionMeta),
      summary,
      onBallot: ballot.slot >= 0,
      ...(voteClosed ? { voteClosed: true } : {}),
      ...(funded ? { voteAward: funded.voteAward } : {}),
      // Who asked is an admin's wallet: for the team and the proposer only.
      goalRequest: goalRequestJson(
        settled.request,
        Boolean(user?.isAdmin) || isProposer(initiative, user ?? null),
      ),
      pct: pctOf(summary.total, initiative.goalUsd),
      pledges: pledges.map((p) => pledgeJson(config, p)),
      donations: donations.filter((d) => !funded || !isDaoPayment(d))
        .map((d) => donationJson(d, decimalsOf)),
      swaps: swapsJson(rows.filter((d) => d.status === "swap"), decimalsOf),
      // A raise has marks and a state, and is never "funded".
      funded: !raise && Boolean(initiative.goalUsd && summary.total >= initiative.goalUsd),
      donationsEnabled: Boolean(
        tokensUsable(chainState) && initiative.safeAddress && initiative.status === "approved" &&
          !initiative.withdrawalsOpen && (!raise || takesMoney(raise.state)),
      ),
      returning: Boolean(initiative.withdrawalsOpen),
      ledger: paused && ledger ? { ...ledger, refreshDue: false } : ledger,
    });
  });

  /** The password of a private raise: its cookie, or 401. Not for anything else. A browser
   * that already has the cookie is in: nothing is counted or hashed. */
  r.post("/:slug/unlock", async (c) => {
    const { password } = await jsonBody(c, ["password"]);
    if (typeof password !== "string") throw new HttpError(400, "Enter the password.");
    const initiative = await db.initiatives.bySlug(c.req.param("slug"));
    if (!initiative || !isPrivate(initiative)) throw new HttpError(404, "not found");
    if (await lock.canRead(c.req.raw, initiative, null)) return c.body(null, 204);
    const giveBack = await countTry(requireClientIp(c), initiative.id);
    const cookie = await lock.unlock(c.req.raw, initiative.id, password);
    if (!cookie) throw new HttpError(401, "That password isn't right.");
    await giveBack();
    c.header("Set-Cookie", cookie, { append: true });
    return c.body(null, 204);
  });

  /** One version of the text as it was published; archived ones are for
   * admins only, as are a raise's drafts from before its approval, and an edit
   * that is held or was never published (rejected, superseded) is for its
   * proposer and the admins. */
  r.get("/:slug/revisions/:n", async (c) => {
    const user = c.var.user;
    const initiative = await visibleOr404(c);
    const n = Number(c.req.param("n"));
    const rev = Number.isInteger(n) && n > 0 ? await db.revisions.get(initiative.id, n) : null;
    const admin = Boolean(user?.isAdmin);
    const mine = admin || isProposer(initiative, user);
    if (
      !rev || (!admin && (rev.archived || n < publicFrom(initiative))) || (!isLive(rev) && !mine)
    ) {
      throw new HttpError(404, "not found");
    }
    return c.json({ revision: revisionJson(rev) });
  });

  /**
   * The proposer (or an admin) replaces the text, the categories or both: the
   * only way either changes. Goes live at once, with the previous version
   * kept in the history, except a proposer's edit to an approved initiative:
   * approval is a review of the text, so that edit is held (`pending: true`)
   * and the approved version stays live until an admin accepts it. An admin
   * who proposed the initiative is held the same way, except that their
   * category-only edit is direct unless an edit is already waiting. Text edits
   * use structured sections, milestones and links, migrating legacy rows when
   * necessary; a body with only `categories` keeps the text as it is. A text
   * edit may carry `goal`: the milestones are checked against it and the goal
   * changes with the revision, when it goes live (#71). `revision` is the one
   * the editor started from: a text saved since refuses the edit.
   *
   * A raise has a text of its own (`body`), its notes, goals and closing time
   * (services/raise-edit.ts), and only an admin who signed in lately edits it.
   */
  r.post("/:slug/revisions", requireAuth, async (c) => {
    const user = c.var.user!;
    const common = ["initiativeId", "revision", "title", "summary", "categories"];
    const body = await jsonBody(c, [...common, ...TEXT_FIELDS, "goal", ...RAISE_FIELDS]);
    const { initiative, proposer } = await editableBy(c, body);
    const raise = initiative.type === "raise";
    assertFields(body, [...common, ...(raise ? RAISE_FIELDS : [...TEXT_FIELDS, "goal"])]);
    const tagsOnly = body.categories !== undefined &&
      [...TEXT_FIELDS, "goal", ...RAISE_FIELDS].every((k) => body[k] === undefined);
    // The team may still retag a closed row: unarchiving needs a category.
    const assertOpen = (row: Initiative) => {
      const open = row.status === "pending" || row.status === "approved" ||
        (tagsOnly && user.isAdmin);
      if (!open) throw new HttpError(403, "This initiative is no longer open for edits.");
    };
    assertOpen(initiative);
    if (raise && !tagsOnly) {
      auditAs(c, "raise.edit", initiative.id);
      if (!user.isAdmin) throw new HttpError(403, "Only the team can edit a raise.");
      assertRecentAuth(c, deps.now);
      const saved = await reviseRaise(db, initiative, body, user.address);
      return c.json({
        initiative: publicInitiative(saved.initiative),
        ...(saved.revision ? { revision: revisionMeta(saved.revision) } : {}),
        warnings: [],
      }, saved.revision ? 201 : 200);
    }
    // The hourly cap is for proposers; the team edits without one.
    if (
      !user.isAdmin &&
      !(await db.rateLimit(
        "revise:" + user.address.toLowerCase(),
        REVISIONS_PER_HOUR_PER_ADDRESS,
        3600,
      ))
    ) {
      throw new HttpError(429, "Too many edits; try again in an hour.");
    }
    const origin = { author: user.address, source: proposer ? "proposer" : "admin" } as const;
    // Asked again inside the write, on the row it commits against: a change
    // racing this request can neither publish an unreviewed edit to an
    // approved initiative, nor reopen a closed one, nor let a wallet that is
    // no longer the proposer write.
    const holdWhen = (row: Initiative) => {
      assertEditor(row, user);
      assertOpen(row);
      if (body.revision !== undefined) assertSameRevision(row, body.revision);
      // An admin's own initiative is reviewed like anyone's: their text waits;
      // a retag is direct unless it would be lost under an edit already waiting.
      return row.status === "approved" &&
        (!user.isAdmin ||
          (isProposer(row, user) && (!tagsOnly || Boolean(row.pendingRevision))));
    };
    const saved = (next: Initiative, revision: Revision, warnings: Finding[]) => {
      const held = !isLive(revision);
      // An admin's edit that went live on an approved initiative is reviewed text: the
      // model writes its vote card's bullets again (#96). A held edit waits for its
      // acceptance.
      if (!held && revision.source === "admin" && next.status === "approved") {
        rewriteBriefSoon(deps, next);
      }
      return c.json({
        initiative: held
          ? adminInitiative(next, canReadPrivateFields(next, user, deps.now()))
          : publicInitiative(next),
        revision: revisionMeta(revision),
        warnings,
        ...(held ? { pending: true } : {}),
      }, 201);
    };
    const [categories, categoryErr] = body.categories === undefined
      ? [undefined, null]
      : readCategories(body.categories);
    const tags = {
      errors: categoryErr
        ? [{ field: "categories", msg: categoryErr, kind: "content" } satisfies Finding]
        : [],
      warnings: [],
    };
    if (tagsOnly) {
      assertNoErrors(tags);
      const { initiative: next, revision } = await db.initiatives.retag(
        initiative.id,
        categories!,
        origin,
        holdWhen,
      );
      if (!revision) throw new HttpError(400, "Nothing changed.");
      return saved(next, revision, []);
    }
    const { type } = initiative;
    if (type === "raise") throw new Error("unreachable: a raise is saved above");
    const cur = pickText(initiative);
    const structuredBody = ["sections", "milestones", "links"].some((k) => body[k] !== undefined);
    if (!structuredBody) {
      throw new HttpError(
        400,
        "Send sections, milestones and links to edit initiative text.",
      );
    }
    // The text rules (length floors and caps included) come back as
    // findings painted on the fields, the same as on submit.
    const base = {
      title: cleanText(body.title, "title"),
      summary: cleanText(body.summary, "summary"),
      details: "",
    };
    const { structured, findings: caps } = readStructured({
      sections: body.sections ?? cur.sections,
      milestones: body.milestones ?? cur.milestones,
      links: body.links ?? cur.links,
    }, type);
    let goalUsd = initiative.goalUsd;
    if (body.goal !== undefined) {
      const [goal, err] = parseGoal(body.goal);
      if (err) throw new HttpError(400, err);
      goalUsd = goal!;
    }
    // On the ballot a new goal waits for a round admin (#149): a held edit carries it to
    // its review; an edit that goes live now leaves the goal as it is and asks for it.
    const round = await ballotFor(db, initiative);
    const newGoal = body.goal !== undefined && goalUsd !== initiative.goalUsd && round.slot >= 0;
    if (newGoal) {
      assertGoalOpen(round.manifest, deps.now());
      await assertGoalChangeable(round.slot);
    }
    const askGoal = newGoal && !holdWhen(initiative);
    const backers = pledgeBackers(await db.pledges.list(initiative.id));
    const findings = mergeFindings(
      caps,
      editChecks({ ...initiative, type, goalUsd }, { ...base, ...structured }, backers),
      tags,
    );
    assertNoErrors(findings);
    const { warnings } = findings;
    const { initiative: next, revision } = await db.initiatives.revise(
      initiative.id,
      {
        ...base,
        ...structured,
        categories: categories ?? undefined,
        goalUsd: body.goal === undefined || askGoal ? undefined : goalUsd,
      },
      origin,
      holdWhen,
    );
    const goalRequest = askGoal
      ? await requestGoal(db, round.manifest!, next, goalUsd, user.address)
      : null;
    // Only the goal was new: no text revision, the request is the change.
    if (!revision && goalRequest) {
      return c.json({ goalRequest: goalRequestJson(goalRequest) }, 202);
    }
    if (!revision) throw new HttpError(400, "Nothing changed.");
    return saved(next, revision, warnings);
  });

  /**
   * The page facts (type, top-up, goal, duration, recipient, reviewer, forum
   * link, funders, contact): the proposer may change them while the row is
   * pending; after approval they belong to the team. Admins always may.
   * `revision` as in an edit of the text, for a save that changes both.
   */
  r.patch("/:slug", requireAuth, async (c) => {
    const user = c.var.user!;
    const body = await jsonBody(c, ["initiativeId", "revision", ...PAGE_FACT_FIELDS]);
    const { initiative } = await editableBy(c, body);
    // Checked here for the answer, and again inside the write on the row it
    // commits against: an approval or a new proposer landing mid-request locks it.
    const assertUnlocked = (row: Initiative) => {
      assertEditor(row, user);
      if (body.revision !== undefined) assertSameRevision(row, body.revision);
      if (
        user.isAdmin && !isProposer(row, user) &&
        (body.contact !== undefined || body.funders !== undefined)
      ) assertRecentAuth(c, deps.now);
      if (!user.isAdmin && row.status !== "pending") {
        throw new HttpError(403, "Locked after approval; email the team.");
      }
    };
    assertUnlocked(initiative);
    const { goalUsd, ...facts } = await readPageFacts(body, initiative, deps);
    const patch: Partial<Initiative> = facts;
    // On the ballot (#149) the type changes only with the round, and a new goal waits for a
    // round admin to sign it (asking for the current one drops a waiting request).
    const round = await ballotFor(db, initiative);
    const onBallot = round.slot >= 0;
    assertOffBallot(onBallot, patch.type !== undefined && patch.type !== initiative.type);
    if (goalUsd !== undefined && !onBallot) patch.goalUsd = goalUsd;
    if (goalUsd !== undefined && onBallot && goalUsd !== initiative.goalUsd) {
      assertGoalOpen(round.manifest, deps.now());
      await assertGoalChangeable(round.slot);
    }
    const next = Object.keys(patch).length
      ? await db.initiatives.update(initiative.id, patch, assertUnlocked)
      : initiative;
    const goalRequest = goalUsd !== undefined && onBallot
      ? await requestGoal(db, round.manifest!, next, goalUsd, user.address)
      : null;
    return c.json({
      initiative: adminInitiative(next, canReadPrivateFields(next, user, deps.now())),
      goalRequest: goalRequestJson(goalRequest),
    }, goalRequest ? 202 : 200);
  });

  /**
   * Submission from a signed-in wallet that has a display name (ENS primary
   * name or site nickname); always lands as pending for admin review. The
   * body is the form: page fields, one answer per section, milestone rows,
   * links, backers. Every rule the form runs is run again here and the
   * failures come back as `findings` painted on the fields.
   * A raise (`type: "raise"`) is added by an admin, as the text of its content
   * file: read by the rules of an upload, and private until it is approved.
   */
  r.post("/", requireAuth, async (c) => {
    const proposer = c.var.user!.address;
    const body = await jsonBody(c, [
      ...TEXT_FIELDS,
      ...PAGE_FACT_FIELDS,
      "categories",
      "backers",
      "website",
      "text",
    ]);
    if (s(body.website)) throw new HttpError(400, "bad request"); // honeypot
    if (body.type === "raise") {
      assertFields(body, ["type", "text"]);
      auditAs(c, "raise.add");
      if (!c.var.user!.isAdmin) throw new HttpError(403, "Only the team can add a raise.");
      assertRecentAuth(c, deps.now);
      const { id, slug, status } = await addRaise(db, body.text, proposer);
      auditAs(c, "raise.add", id);
      return c.json({ slug, status, warnings: [] }, 201);
    }
    assertFields(body, [...TEXT_FIELDS, ...PAGE_FACT_FIELDS, "categories", "backers", "website"]);
    if (!(await hasDisplayName(proposer))) {
      throw new HttpError(403, "Set a display name (or an ENS primary name) before submitting.");
    }
    if (!(await db.rateLimit("submit:" + requireClientIp(c), SUBMISSIONS_PER_HOUR_PER_IP, 3600))) {
      throw new HttpError(
        429,
        "Too many submissions from your address; try again in an hour.",
      );
    }
    let discourseUrl = "";
    if (s(body.discourseUrl)) {
      const [clean, err] = await validateForumUrl(body.discourseUrl, deps.resolve);
      if (err) throw new HttpError(400, err);
      discourseUrl = clean!;
    }
    // Discussion links are stored as links, never fetched by the server.
    // Requiring an explicit title also removes the DNS-rebinding window
    // that a separate hostname check followed by fetch would leave open.
    const title = cleanText(body.title, "title");
    if (title.length < 8) {
      throw new HttpError(400, "Please give the initiative a title (at least 8 characters).");
    }
    const summary = cleanText(body.summary, "summary");
    const type = body.type === "grant" ? "grant" : "rfp";
    const topup = type === "grant" && Boolean(body.topup);
    const { structured, findings: caps } = readStructured(body, type);
    const { backers, findings: backerCaps } = readBackers(body);
    // Page facts. Amounts are read the forgiving way ("150,000", "150.000");
    // a leading minus survives so the range rule can refuse it.
    const rawGoal = String(body.goal ?? "");
    const goal = Math.round((/^\s*-/.test(rawGoal) ? -1 : 1) * parseAmount(rawGoal) * 100) / 100;
    const duration = s(body.durationMonths, 10);
    // One character past each cap survives so checkSubmission reports "too long".
    const recipientTeam = type === "grant" ? s(body.recipientTeam, LIMITS.RECIPIENT_CHARS + 1) : "";
    const recipientUrl = type === "grant" ? s(body.recipientUrl, LIMITS.LINK_CHARS + 1) : "";
    const milestoneReviewer = topup ? s(body.milestoneReviewer, LIMITS.REVIEWER_CHARS + 1) : "";
    // NEVER rendered publicly: private fundraising leads, admin-only like contact.
    const funders = s(body.funders, MAX_FUNDERS + 1);
    const contact = s(body.contact, LIMITS.CONTACT_CHARS + 1);
    const checks = checkSubmission({
      type,
      topup,
      page: {
        title,
        summary,
        goal,
        duration,
        recipient: recipientTeam,
        recipientUrl,
        funders,
        contact,
        reviewer: milestoneReviewer,
      },
      ...structured,
      backers,
    }, "submit");
    const extra: Finding[] = [];
    const [categories, categoryErr] = readCategories(body.categories ?? []);
    if (categoryErr) extra.push({ field: "categories", msg: categoryErr, kind: "content" });
    // Logo receipts: a CID rides the form only if this wallet pinned it.
    for (const [i, b] of backers.entries()) {
      if (b.logoCid && !(await ownsUpload(db, b.logoCid, proposer))) {
        extra.push({ field: `bk_logo_${i}`, msg: "Upload the logo again.", kind: "content" });
      }
    }
    // Archived proposals may be resubmitted; other statuses still block copies.
    if (isStructured(structured)) {
      const key = bodyKey(structured.sections, structured.milestones);
      const all = await db.initiatives.list(["pending", "approved", "rejected"]);
      const dup = all.find((x) => {
        // A raise has none of these (a nameless milestone would match it), and is named here.
        if (x.type === "raise") return false;
        const t = pickText(x);
        return isStructured(t) && bodyKey(t.sections, t.milestones) === key;
      });
      if (dup) {
        extra.push({
          field: "",
          msg:
            `The section text and milestone names and criteria match an existing submission ("${dup.title}"). Revise that content before submitting again; changing only the title does not make it a new submission.`,
          kind: "content",
        });
      }
    }
    // readBackers drops a link it refused, so the "add a link" rule would name that row again.
    const badLinks = new Set(backerCaps.errors.map((e) => e.field));
    checks.errors = checks.errors.filter((e) =>
      !(e.field.startsWith("bk_url_") && badLinks.has(e.field))
    );
    const findings = mergeFindings(caps, backerCaps, checks, { errors: extra, warnings: [] });
    assertNoErrors(findings);
    const initiative = await db.initiatives.insert(
      {
        title,
        summary,
        details: "",
        ...structured,
        discourseUrl,
        goalUsd: goal,
        contact,
        type,
        funders,
        proposer,
        status: "pending",
        durationMonths: /^\d+$/.test(duration) ? Number(duration) : null,
        recipientTeam,
        recipientUrl,
        topup,
        milestoneReviewer,
        categories: categories!,
      },
      undefined,
      undefined,
      { reclaimArchivedSlug: true },
    );
    for (const b of backers) {
      if (!b.org) continue;
      await db.pledges.add(initiative.id, {
        company: b.org,
        amountUsd: b.amountUsd,
        status: "pledged",
        note: "",
        url: b.url,
        logoCid: b.logoCid,
      });
    }
    return c.json(
      { slug: initiative.slug, status: initiative.status, warnings: findings.warnings },
      201,
    );
  });

  return r;
}
