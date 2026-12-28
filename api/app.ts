import { draftRoutes } from "./routes/draft.ts";
import { currentVote } from "./services/vote-active.ts";
import { roundStanding } from "./services/round-standing.ts";
import { withDataset } from "./db/dataset.ts";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import type { Deps, Vars } from "./middleware/context.ts";
import { HttpError } from "./lib/errors.ts";
import { clientIp } from "./middleware/ip.ts";
import { sessionLoader } from "./middleware/auth.ts";
import { MARKDOWN_PATHS, markdownRoutes } from "./routes/markdown.ts";
import { apiHeaders, originGuard, securityHeaders, siteLock } from "./middleware/headers.ts";
import { authRoutes } from "./routes/auth.ts";
import { boardRoutes, createBoardCache } from "./routes/board.ts";
import { initiativeRoutes } from "./routes/initiatives.ts";
import { donateRoutes } from "./routes/donate.ts";
import { profileRoutes } from "./routes/profile.ts";
import { commentRoutes } from "./routes/comments.ts";
import { aiRoutes } from "./routes/ai.ts";
import { supportRoutes } from "./routes/support.ts";
import { adminRoutes } from "./routes/admin.ts";
import { raiseAdminRoutes } from "./routes/raise-admin.ts";
import { cspRoutes } from "./routes/csp.ts";
import { reviewRoutes } from "./routes/reviews.ts";
import { withdrawalAdminRoutes, withdrawalRoutes } from "./routes/withdrawals.ts";
import { watchlistRoutes } from "./routes/watchlist.ts";
import { healthRoutes } from "./routes/health.ts";
import { uploadRoutes } from "./routes/uploads.ts";
import { createFeedCache, FEED_PATHS, feedRoutes } from "./routes/feeds.ts";
import { createSiteLock, type SiteLock } from "./lib/sitelock.ts";
import { auditIntent, securityAudit } from "./services/audit.ts";
import { maintenanceGate } from "./services/maintenance.ts";
import { auditRoutes } from "./routes/audit.ts";
import { voteRoutes } from "./routes/vote.ts";
import { initiativePath, RESERVED_SLUGS } from "../shared/initiative-path.ts";
import { MAX_SLUG_CHARS } from "./db/initiatives.ts";
import { dropBoardData } from "./services/board-snapshot.ts";
import type { StaticSite } from "./site.ts";

/** The public initiative Markdown file (not the admin -PRIVATE one): open CORS like the feeds. */
const PUBLIC_MD = /^\/initiative\/[a-z0-9-]+\.md$/;

/** One preview gate covers pages, assets and API routes. */
export function siteLockFor(deps: Deps): SiteLock {
  return createSiteLock(
    deps.config,
    async (t) => Boolean(await deps.db.sessions.get(t, false)),
    deps.now,
  );
}

/** Writes that change nothing a board card or a feed shows: they keep the shared copies. */
const NO_CARD_WRITES = [
  "/api/auth/",
  "/api/csp-report",
  "/api/ai-search",
  "/api/ai-categories",
  "/api/support",
  "/api/watchlist",
  "/api/withdrawals/",
  "/api/vote/ballot",
  "/api/vote/gas",
  "/api/vote-test/",
];

/** Comments show on neither the board nor the feeds, and a private raise's password changes
 * nothing: neither drops a copy. */
const COMMENT_WRITES = /^\/api\/(?:initiatives\/[^/]+\/(?:comments|unlock)$|comments\/)/;

/** What the server says about an initiative's page before any script runs. */
interface PageRobots {
  /** For search engines. */
  approved: boolean;
  /** Its address at the root of the site; null when it has none, or doesn't exist. */
  rootPath: string | null;
  /** False for one the API hides from the public too: its answer must not tell it exists. */
  exists: boolean;
}

/** How many slugs an isolate remembers; past it, it starts over. */
const ROBOTS_MAX = 2000;

/** The same per slug (an old one too), kept a minute per isolate: the page shell's only use
 * of KV, unknown slugs included (at most ROBOTS_MAX). A write clears it, like the board's copy. */
function robotsCache(deps: Deps, ttlMs = 60_000) {
  const known = new Map<string, PageRobots & { until: number }>();
  return {
    async of(slug: string): Promise<PageRobots> {
      if (slug.length > MAX_SLUG_CHARS) return { approved: false, rootPath: null, exists: false };
      const hit = known.get(slug);
      if (hit && hit.until > Date.now()) return hit;
      const found = await deps.db.initiatives.bySlug(slug);
      // As the initiative's API route: a rejected one is for its proposer and admins.
      const row = found?.status === "rejected" ? null : found;
      const page = {
        approved: row?.status === "approved",
        rootPath: row?.rootPath ? initiativePath(row) : null,
        exists: row !== null,
        until: Date.now() + ttlMs,
      };
      if (known.size >= ROBOTS_MAX) known.clear();
      known.set(slug, page);
      return page;
    },
    clear: () => known.clear(),
  };
}

export function createApp(
  deps: Deps,
  lock: SiteLock = siteLockFor(deps),
  site?: StaticSite,
) {
  const sourceDeps = deps;
  deps = Object.assign(Object.create(sourceDeps), { voteEnvironment: "production" });
  const testDeps: Deps = Object.create(sourceDeps);
  Object.defineProperties(testDeps, {
    voteEnvironment: { value: "test" },
    voteRound: { get: () => sourceDeps.testVoteRound },
  });
  const app = new Hono<Vars>();
  // These namespaces must never fall through to the SPA, even for unknown API routes.
  // /api/* also matches /api itself in Hono.
  const apiPaths = site
    ? [
      "/api/*",
      "/healthz",
      ...Object.values(MARKDOWN_PATHS).map((p) => `/initiative${p}`),
      ...FEED_PATHS.filter((p) => !p.startsWith("/api/")),
    ]
    : ["*"];
  const feedPaths = new Set<string>(FEED_PATHS);
  const useApi = (...handlers: MiddlewareHandler<Vars>[]) => {
    for (const path of apiPaths) app.use(path, ...handlers);
  };

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json({ error: err.message, ...err.extra }, err.status as 400);
    }
    // The answer says nothing, so the logs (Honeycomb) keep where it failed: the error's
    // type and stack frames, never its message (it may carry secrets or request data).
    try {
      const frames = (err instanceof Error ? err.stack ?? "" : "").split("\n")
        .filter((l) => /^\s+at /.test(l)).slice(0, 12).map((l) => l.trim());
      deps.log(JSON.stringify({
        unhandled: true,
        method: c.req.method,
        path: c.req.path,
        type: err instanceof Error ? err.name : typeof err,
        frames,
      }));
    } catch { /* a failing logger never changes the answer */ }
    return c.json({ error: "internal error" }, 500);
  });
  app.notFound((c) => c.json({ error: "not found" }, 404));

  app.use("*", securityHeaders(site?.policy));
  // JSON bodies gzip to about a fifth (the board is the one that matters) and
  // the built site's scripts and styles to a third; serveDir sends them raw.
  // Hono skips HEAD, 206, bodiless answers (304), already encoded and
  // non-compressible types, and file bodies under 1 KB (a c.json() body has
  // no Content-Length, so small JSON is compressed as it always was).
  app.use("*", compress());
  useApi(
    apiHeaders,
    securityAudit(deps),
  );
  // A tab left open keeps running the build it loaded; every API answer names
  // the build now being served so the app can reload itself (app/lib/app-upgrade.ts).
  const version = site?.version ?? null;
  if (version) {
    useApi(async (c, next) => {
      await next();
      c.header("X-App-Version", version);
    });
  }
  // The feeds are open to any origin without credentials; everything else is not.
  const apiCors = cors({
    origin: deps.config.webOrigins,
    allowHeaders: ["Authorization", "Content-Type", "X-Session-Activity", "X-Session-Ignore"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
    maxAge: 600,
  });
  const feedCors = cors({ origin: "*", allowMethods: ["GET", "HEAD", "OPTIONS"], maxAge: 600 });
  const isFeed = (path: string) => feedPaths.has(path) || PUBLIC_MD.test(path);
  useApi((c, next) => (isFeed(c.req.path) ? feedCors : apiCors)(c, next));
  app.use("*", siteLock(lock));
  const datasetKv = deps.db.kv;
  app.use("*", (_c, next) => withDataset(datasetKv, next));
  // A backup restore carries the whole database; it sets its own, larger cap.
  const limit = bodyLimit({
    maxSize: 2 * 1024 * 1024,
    onError: (c) => c.json({ error: "Request body too large (2 MB max)." }, 413),
  });
  useApi(
    clientIp(),
    originGuard(deps.config),
    (c, next) => c.req.path === "/api/admin/restore" ? next() : limit(c, next),
  );
  // Reports never load or refresh an authenticated session.
  app.route("/api/csp-report", cspRoutes(deps));
  // The app's version check: before the session loader, so it never reads or extends a session.
  app.get("/api/version", (c) => c.json({ version }));
  useApi(
    sessionLoader(deps.db, deps.admins),
    auditIntent(deps),
    maintenanceGate(deps),
  );

  // Any write may change a card (pledge, donation, approval, pin), so the next
  // board read in this isolate is rebuilt; other isolates wait out their window.
  // The feed's shared KV copy goes too, so every isolate rebuilds it once.
  const boardCache = createBoardCache(deps);
  const feedCache = createFeedCache(deps, boardCache);
  const robots = robotsCache(deps);
  useApi(async (c, next) => {
    let failed = false;
    try {
      await next();
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      // A refused request (4xx) wrote nothing, and these write nothing a card or feed shows.
      const refused = !failed && c.res.status >= 400 && c.res.status < 500;
      if (
        !["GET", "HEAD", "OPTIONS"].includes(c.req.method) && !refused &&
        !NO_CARD_WRITES.some((p) => c.req.path.startsWith(p)) &&
        !COMMENT_WRITES.test(c.req.path)
      ) {
        boardCache.clear();
        robots.clear();
        await dropBoardData(deps);
        await feedCache.clear();
      }
    }
  });

  app.route("/healthz", healthRoutes(deps));
  const votes = voteRoutes(deps);
  // The production round's standing per slot, for goal requests (#149).
  sourceDeps.ballotStanding ??= async () => {
    const d = await currentVote(deps).catch(() => undefined);
    if (!d || d.manifest.kind !== "real") return null;
    return (await roundStanding(d, votes.replay).catch(() => null))?.initiatives ?? null;
  };
  const testVotes = voteRoutes(testDeps);
  // Before /api/initiatives, so /api/initiatives.json is never read as a slug.
  app.route("/", feedRoutes(feedCache, deps, votes.replay, votes.ahead));
  app.route("/api/auth", authRoutes(deps));
  app.route("/api/draft", draftRoutes(deps));
  app.route("/api/board", boardRoutes(deps, boardCache));
  app.route("/api/initiatives", initiativeRoutes(deps));
  app.route("/api/donate", donateRoutes(deps));
  app.route("/api/uploads", uploadRoutes(deps));
  app.route("/api/watchlist", watchlistRoutes(deps));
  app.route("/api/withdrawals", withdrawalRoutes(deps));
  app.route("/api/vote", votes);
  app.route("/api/vote-test", testVotes);
  app.route("/api", profileRoutes(deps));
  app.route("/api", commentRoutes(deps));
  app.route("/api", aiRoutes(deps));
  app.route("/api", supportRoutes(deps));
  app.route("/api/admin/audit", auditRoutes(deps));
  app.route("/api/admin/withdrawals", withdrawalAdminRoutes(deps));
  app.route("/api/reviews", reviewRoutes(deps));
  app.route("/api/admin", adminRoutes(deps, votes.replay));
  app.route("/api/admin", raiseAdminRoutes(deps));
  // Reuse only vote administration and its auth middleware, never unrelated admin actions.
  const testAdmin = adminRoutes(testDeps, testVotes.replay);
  for (const route of testAdmin.routes) {
    if (route.path === "/*" || route.path === "*" || route.path.startsWith("/vote-round")) {
      app.on(
        route.method,
        "/api/admin" + route.path.replace("/vote-round", "/vote-test-round"),
        route.handler,
      );
    }
  }
  const testFeeds = feedRoutes(feedCache, testDeps, testVotes.replay, testVotes.ahead);
  for (const route of testFeeds.routes) {
    if (route.path === "/vote/llms.txt") app.on(route.method, "/vote-test/llms.txt", route.handler);
    if (route.path === "/vote/ballots.txt") {
      app.on(route.method, "/vote-test/ballots.txt", route.handler);
    }
  }
  app.route("/initiative", markdownRoutes(deps, feedCache));

  if (site) {
    for (const path of apiPaths) app.all(path, (c) => c.notFound());
    // Only an approved initiative's page is for search engines. A pending one
    // opens for anyone with the link (#73) and an archived one stays as a
    // record (#87), both noindex: the shell is the same file for every slug,
    // so the header is the only place to say it before any script runs.
    // An initiative with an address of its own answers there, and redirects to it from
    // /initiative/<slug>, an old slug or other capitals.
    const page = async (c: Context<Vars>, slug: string, atRoot: boolean) => {
      const [res, { approved, rootPath, exists }] = await Promise.all([
        site.serve(c.req.raw),
        robots.of(slug.toLowerCase()),
      ]);
      const { pathname, search } = new URL(c.req.url);
      if (rootPath && pathname !== rootPath) {
        await res.body?.cancel();
        // Checked each time: a browser that kept the redirect would loop once the address moves back.
        c.header("Cache-Control", "no-cache");
        return c.redirect(rootPath + search, 301);
      }
      if (approved || (atRoot && !exists)) return res;
      const headers = new Headers(res.headers);
      headers.set("X-Robots-Tag", "noindex");
      return new Response(res.body, { status: res.status, headers });
    };
    for (const end of ["", "/"]) {
      app.get(
        `/initiative/:slug{[A-Za-z0-9-]+}${end}`,
        (c) => page(c, c.req.param("slug")!, false),
      );
      app.get(`/:slug{[A-Za-z0-9-]+}${end}`, (c, next) => {
        const slug = c.req.param("slug")!;
        return RESERVED_SLUGS.has(slug.toLowerCase()) ? next() : page(c, slug, true);
      });
    }
    app.all("*", (c) => site.serve(c.req.raw));
  }

  return app;
}
