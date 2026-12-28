/** Initiative comments, with historical question/suggestion threads kept readable. */
import { type Context, Hono } from "hono";
import type { Deps, Vars } from "../middleware/context.ts";
import { HttpError } from "../lib/errors.ts";
import { requireClientIp } from "../middleware/ip.ts";
import { assertInitiativeIdentity } from "../lib/initiative-identity.ts";
import { jsonBody, s } from "../lib/body.ts";
import { type CommentJson, commentJson } from "../lib/json.ts";
import { capped } from "../lib/validate.ts";
import { assertEthNameOwned } from "../services/names.ts";
import {
  badgeHolders,
  commentRoles,
  liveRoles,
  ROLE_FAST_LANE,
  storedRoles,
  voteEligible,
} from "../services/roles.ts";
import type { Comment, Initiative } from "../db/types.ts";
import { isPrivate, previewLock } from "../lib/preview-lock.ts";
import { COMMENT_BODY_MAX } from "../config.ts";
import { screenFields } from "../services/ai.ts";
import { COMMENT_NAME_MAX } from "../../shared/comments.ts";

/** Two tiers exactly: featured first (newest featured first), then votes desc, newest breaking ties. */
export function sortEntries<
  T extends Pick<Comment, "featured" | "featuredAt" | "votes" | "createdAt">,
>(entries: T[]): T[] {
  return [...entries].sort((a, b) =>
    (a.featured ? 0 : 1) - (b.featured ? 0 : 1) ||
    (a.featured && b.featured ? b.featuredAt - a.featuredAt : 0) ||
    b.votes - a.votes || b.createdAt - a.createdAt
  );
}

export function commentRoutes(deps: Deps) {
  const r = new Hono<Vars>();
  const { db } = deps;
  const lock = previewLock(deps);
  const rolesFor = (address: string, rfpId: string, isAdmin: boolean, withBadge = true) =>
    commentRoles(deps, address, rfpId, withBadge).then((roles) =>
      isAdmin && !roles.includes("ADMIN") ? ["ADMIN", ...roles] : roles
    );
  /** The AI screen, with a log line when it gave no answer. */
  const screen = async (ctype: Comment["type"], topic: string, text: string, name: string) => {
    const out = await deps.ai.screenComment(ctype, topic, text, name, () => db.meta.aiBudgetOk());
    if (out.error) deps.log(`AI screen failed, comment held: ${out.error}`);
    return out;
  };
  /** One whose comments show: public, or a private raise for whoever may read it. */
  const listed = async (c: Context<Vars>) => {
    const initiative = await db.initiatives.bySlug(c.req.param("slug")!);
    if (!initiative) throw new HttpError(404, "not found");
    await lock.assertCanRead(c.req.raw, initiative, c.var.user);
    if (!isPrivate(initiative) && !["approved", "archived"].includes(initiative.status)) {
      throw new HttpError(404, "not found");
    }
    return initiative;
  };
  /** Feedback given while the raise was private: once it isn't, for admins only. */
  const hidden = (c: Context<Vars>, initiative: Initiative, row: Comment) =>
    Boolean(row.feedback) && !isPrivate(initiative) && !c.var.user?.isAdmin;
  const shownComments = async (c: Context<Vars>, initiative: Initiative) =>
    (await db.comments.forInitiative(initiative.id)).filter((row) => !hidden(c, initiative, row));
  /** A published comment the viewer may read, and its initiative; else 401 or 404. */
  const readable = async (c: Context<Vars>) => {
    const row = await db.comments.get(c.req.param("id")!);
    if (!row || row.status !== "published") throw new HttpError(404, "not found");
    const initiative = await db.initiatives.get(row.rfpId);
    if (!initiative) throw new HttpError(404, "not found");
    await lock.assertCanRead(c.req.raw, initiative, c.var.user);
    if (hidden(c, initiative, row)) throw new HttpError(404, "not found");
    return { row, initiative };
  };

  r.get("/initiatives/:slug/comments", async (c) => {
    if (!(await db.rateLimit("cml:" + requireClientIp(c), 60, 60))) {
      throw new HttpError(429, "slow down");
    }
    const initiative = await listed(c);
    const rows = await shownComments(c, initiative);
    const user = c.var.user;
    // No chain here: what the badge adds comes from /comments/experts.
    let myVotes: Record<string, number> = {};
    let eligible = false;
    let viewerRoles: string[] = [];
    if (user) {
      myVotes = await db.comments.votesByAddress(initiative.id, user.address);
      eligible = user.isAdmin || await voteEligible(deps, user.address, initiative.id, false);
      viewerRoles = await rolesFor(user.address, initiative.id, user.isAdmin, false);
    }
    const admins = await deps.admins.set();
    const live = (row: Comment) => liveRoles(admins, row.address, initiative, false);
    const replies = new Map<string, CommentJson[]>();
    const entries: Comment[] = [];
    for (const row of rows) {
      if (row.parentId) {
        const list = replies.get(row.parentId) ?? [];
        list.push(commentJson(row, live(row)));
        replies.set(row.parentId, list);
      } else entries.push(row);
    }
    return c.json({
      entries: sortEntries(entries).map((e) =>
        commentJson(e, live(e), myVotes, replies.get(e.id) ?? [])
      ),
      viewerCanVote: eligible,
      viewerRoles,
    });
  });

  /** What the ETHSecurity badge adds to a page of comments: the holders among
   * its commenters (lowercase) and whether the viewer may vote. The only
   * comment read that asks the chain, so the list never waits on an RPC. */
  r.get("/initiatives/:slug/comments/experts", async (c) => {
    if (!(await db.rateLimit("cex:" + requireClientIp(c), 60, 60))) {
      throw new HttpError(429, "slow down");
    }
    const initiative = await listed(c);
    const rows = await shownComments(c, initiative);
    const user = c.var.user;
    const [experts, viewerCanVote] = await Promise.all([
      badgeHolders(deps.chain, rows.map((row) => row.address)),
      user ? user.isAdmin || voteEligible(deps, user.address, initiative.id) : false,
    ]);
    return c.json({ experts: [...experts], viewerCanVote });
  });

  r.post("/initiatives/:slug/comments", async (c) => {
    const initiative = await db.initiatives.bySlug(c.req.param("slug"));
    const body = await jsonBody(c, [
      "initiativeId",
      "body",
      "name",
      "website",
      "type",
      "topic",
      "email",
    ]);
    if (!initiative) throw new HttpError(404, "not found");
    await lock.assertCanRead(c.req.raw, initiative, c.var.user);
    await assertInitiativeIdentity(db, c.req.param("slug"), initiative, body.initiativeId);
    const feedback = isPrivate(initiative) && initiative.status === "pending";
    if (initiative.status !== "approved" && !feedback) throw new HttpError(404, "not found");
    // honeypot: accept and discard silently
    if (s(body.website)) return c.json({ status: "published", id: "", claimToken: "" });
    // Older browser bundles send these fixed defaults. They cannot create
    // categorized comments or collect contact information.
    if (
      (body.type !== undefined && body.type !== "other") ||
      (body.topic !== undefined && body.topic !== "") ||
      (body.email !== undefined && body.email !== "")
    ) throw new HttpError(400, "Comments do not accept categories, topics or email addresses.");
    const text = s(body.body, COMMENT_BODY_MAX + 1);
    const name = capped(body.name, COMMENT_NAME_MAX, "The name");
    if (!text || text.length > COMMENT_BODY_MAX) {
      throw new HttpError(400, `the text must be 1 to ${COMMENT_BODY_MAX} characters`);
    }
    const user = c.var.user;
    const address = user?.address ?? "";
    if (!address && !name) {
      throw new HttpError(400, "a name is required without a wallet");
    }
    await assertEthNameOwned(deps.ens, name, address);
    const who = user ? "addr:" + user.address.toLowerCase() : "ip:" + requireClientIp(c);
    if (!(await db.rateLimit("cpost:" + who, 5, 3600))) {
      throw new HttpError(429, "too many posts from your address, try again in an hour");
    }
    if (!user && !(await db.rateLimit("cpostanon:" + requireClientIp(c), 3, 3600))) {
      throw new HttpError(429, "too many posts from your address, try again in an hour");
    }
    const roles = await rolesFor(address, initiative.id, Boolean(user?.isAdmin));
    const fastLane = roles.some((x) => ROLE_FAST_LANE.has(x));
    // Feedback on a private raise stays here: the AI screen is another company's.
    const screened = fastLane || feedback ? null : await screen("other", "", text, name);
    const status = screened?.status ?? "published";
    if (screened && status === "discarded") {
      deps.log(
        `comment discarded by AI screen (initiative ${initiative.id}): ${screened.summary}`,
      );
      // The author sees the same "waiting" note as held; a spammer learns nothing.
      return c.json({ status: "held", id: "", claimToken: "" });
    }
    const startVote = Boolean(user?.isAdmin) || await voteEligible(deps, address, initiative.id);
    const cm = await db.comments.create({
      rfpId: initiative.id,
      parentId: null,
      type: "other",
      topic: "",
      body: text,
      displayName: name,
      email: "",
      address,
      roles: storedRoles(roles),
      status,
      ...(screened ? screenFields(screened, deps.now()) : {
        aiSummary: feedback ? "private feedback" : "role fast-lane",
      }),
      ...(feedback ? { feedback } : {}),
    }, startVote);
    return c.json({
      status,
      id: cm.id,
      claimToken: status === "held" ? cm.claimToken : "",
      entry: status === "published"
        ? commentJson(
          cm,
          liveRoles(await deps.admins.set(), address, initiative, roles.includes("EXPERT")),
          startVote ? { [cm.id]: 1 } : {},
          [],
        )
        : null,
    });
  });

  r.post("/comments/mine", async (c) => {
    if (!(await db.rateLimit("cmine:" + requireClientIp(c), 30, 60))) {
      throw new HttpError(429, "slow down");
    }
    const { tokens } = await jsonBody(c, ["tokens"]);
    if (
      !Array.isArray(tokens) || tokens.length > 20 ||
      tokens.some((t) => typeof t !== "string" || !/^[0-9a-f]{32}$/.test(t))
    ) {
      throw new HttpError(400, "Expected at most 20 valid comment claims.");
    }
    const rows = await db.comments.byClaimTokens(tokens);
    return c.json({
      held: rows.map((x) => ({
        id: x.id,
        initiativeId: x.rfpId,
        parentId: x.parentId,
        type: x.type,
        body: x.body,
        createdAt: x.createdAt,
      })),
    });
  });

  r.post("/comments/claims/rotate", async (c) => {
    if (!(await db.rateLimit("crotate:" + requireClientIp(c), 10, 60))) {
      throw new HttpError(429, "slow down");
    }
    const { token } = await jsonBody(c, ["token"]);
    if (typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token)) {
      throw new HttpError(400, "Invalid comment claim.");
    }
    const row = await db.comments.rotateClaimToken(token);
    if (!row) throw new HttpError(404, "Comment claim unavailable.");
    return c.json({ claimToken: row.claimToken, expiresAt: row.claimExpiresAt });
  });

  r.post("/comments/:id/vote", async (c) => {
    // Before the sign-in: a private raise's comment answers as its page does.
    const { row } = await readable(c);
    const user = c.var.user;
    if (!user) throw new HttpError(401, "sign in with your wallet first");
    if (!(await db.rateLimit("cvote:" + user.address.toLowerCase(), 30, 3600))) {
      throw new HttpError(429, "too many votes, slow down");
    }
    if (row.parentId) throw new HttpError(404, "not found");
    const body = await jsonBody(c, ["dir"]);
    const dir = s(body.dir, 10) || "up";
    if (dir !== "up" && dir !== "down") throw new HttpError(400, "bad vote direction");
    if (!user.isAdmin && !(await voteEligible(deps, user.address, row.rfpId))) {
      throw new HttpError(
        403,
        "Voting is for donors of $20+ to this initiative, ETHSecurity badge holders, curators, and admins.",
      );
    }
    const res = await db.comments.setVote(row.id, user.address, dir === "up" ? 1 : -1);
    return c.json({ myvote: res!.myvote, votes: res!.score });
  });

  r.post("/comments/:id/report", async (c) => {
    await jsonBody(c, []);
    if (!(await db.rateLimit("crep:" + requireClientIp(c), 10, 86400))) {
      throw new HttpError(429, "too many reports today");
    }
    const { row } = await readable(c);
    await db.comments.addReport(row.id);
    return c.json({ ok: true });
  });

  /** Anyone can reply. Team, proposer, curator and badge-holder replies are
   * published at once and answer a question; other replies (signed in or
   * with just a name) go through the same screening as top-level posts and
   * may be held, with a private claim token so the author can see them. */
  r.post("/comments/:id/reply", async (c) => {
    const user = c.var.user;
    const { row: parent, initiative } = await readable(c);
    if (parent.parentId) throw new HttpError(404, "not found");
    // A reply to feedback is feedback too, whoever writes it and whenever.
    const feedback = parent.feedback || isPrivate(initiative);
    const body = await jsonBody(c, ["body", "name"]);
    const text = s(body.body, COMMENT_BODY_MAX + 1);
    if (!text || text.length > COMMENT_BODY_MAX) {
      throw new HttpError(400, `the text must be 1 to ${COMMENT_BODY_MAX} characters`);
    }
    const name = capped(body.name, COMMENT_NAME_MAX, "The name");
    const address = user?.address ?? "";
    if (!address && !name) {
      throw new HttpError(400, "a name is required without a wallet");
    }
    await assertEthNameOwned(deps.ens, name, address);
    const who = user ? "addr:" + user.address.toLowerCase() : "ip:" + requireClientIp(c);
    if (!(await db.rateLimit("creply:" + who, 20, 3600))) {
      throw new HttpError(429, "too many replies, slow down");
    }
    if (!user && !(await db.rateLimit("creplyanon:" + requireClientIp(c), 3, 3600))) {
      throw new HttpError(429, "too many replies from your address, try again in an hour");
    }
    const roles = user ? await rolesFor(user.address, parent.rfpId, user.isAdmin) : [];
    const fastLane = roles.some((x) => ROLE_FAST_LANE.has(x));
    const screened = fastLane || feedback
      ? null
      : await screen(parent.type, parent.topic, text, name);
    const status = screened?.status ?? "published";
    if (screened && status === "discarded") {
      deps.log(`reply discarded by AI screen (comment ${parent.id}): ${screened.summary}`);
      // Same answer as held: a spammer learns nothing.
      return c.json({
        ok: true,
        status: "held",
        reply: null,
        claimToken: "",
        answered: parent.answered,
      });
    }
    const reply = await db.comments.create({
      rfpId: parent.rfpId,
      parentId: parent.id,
      type: parent.type,
      topic: "",
      body: text,
      displayName: name,
      email: "",
      address,
      roles: storedRoles(roles),
      status,
      ...(screened ? screenFields(screened, deps.now()) : {
        aiSummary: feedback ? "private feedback" : "role fast-lane",
      }),
      ...(feedback ? { feedback: true as const } : {}),
    });
    let answered = parent.answered;
    if (fastLane && parent.type === "question" && !parent.answered) {
      await db.comments.set(parent.id, { answered: true });
      answered = true;
    }
    return c.json({
      ok: true,
      status,
      reply: status === "published"
        ? commentJson(
          reply,
          liveRoles(
            await deps.admins.set(),
            address,
            initiative,
            roles.includes("EXPERT"),
          ),
        )
        : null,
      claimToken: status === "held" ? reply.claimToken : "",
      answered,
    });
  });

  return r;
}
