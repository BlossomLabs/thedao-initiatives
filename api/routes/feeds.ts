import { datasetGeneration } from "../db/dataset.ts";
/**
 * Agent-readable feeds, no JavaScript, wallet or login needed: /llms.txt,
 * /llms-full.txt, /api/initiatives.json and its schema. Open to
 * any origin (no credentials), cached FEED_TTL_SECS, with an ETag.
 */
import { type Context, Hono } from "hono";
import { encodeHex } from "@std/encoding/hex";
import type { Deps, Vars } from "../middleware/context.ts";
import { type BoardCache, readBoard } from "./board.ts";
import {
  buildFeed,
  type Feed,
  filterFeed,
  liveFeed,
  llmsFull,
  llmsIndex,
} from "../services/feed.ts";
import { FEED_JSON_SCHEMA } from "../services/feed-schema.ts";
import { voteLlms } from "../services/vote-llms.ts";
import { tallyCode } from "../services/vote-tally-text.ts";
import { voteBallotsText } from "../services/vote-ballots-text.ts";
import { voteSettings } from "./board.ts";
import { currentVote } from "../services/vote-active.ts";
import type { VoteAheadRead, VoteReplay } from "./vote.ts";
import type { Round } from "../../shared/vote/replay-round.ts";
import type { VoteRound } from "../services/vote-chain.ts";
import { gunzip, gzip } from "../lib/gzip.ts";

export const FEED_PATHS = [
  "/llms.txt",
  "/vote/llms.txt",
  "/vote-test/llms.txt",
  "/vote/tally.txt",
  "/vote/ballots.txt",
  "/vote-test/ballots.txt",
  "/llms-full.txt",
  "/api/initiatives.json",
  "/api/initiatives.schema.json",
] as const;

/** The HTTP max-age: agents need no finer freshness. */
export const FEED_TTL_SECS = 300;
/** How long a built feed's text serves, as the KV copy every isolate shares (each read
 * checks its head): every write through the API drops it, and its numbers come from the
 * board at each read (liveFeed). Building it reads every approved row (~240 units). */
export const FEED_BASE_SECS = 3600;

/**
 * One feed per origin (prod and preview hosts write their own URLs). A read is
 * served from this isolate's memory inside the window, else from the gzipped
 * copy in KV that another isolate stored (db/snapshots.ts), and only then
 * built from the board, which costs a KV read wave per card (#46, #47). Every
 * write request drops the memory here and the KV copy for everyone; another
 * isolate's memory can be up to FEED_TTL_SECS behind.
 */
export function createFeedCache(deps: Deps, board: BoardCache) {
  const { db, now, log } = deps;
  /** The text this isolate last parsed, by the stored bytes it came from (the snapshot
   * store hands back the same bytes while the copy's generation holds). Every read checks
   * the stored copy's head, so a write's drop reaches every isolate at once. `until`: a
   * build that could not be stored serves here alone, for FEED_TTL_SECS. */
  const saved = new Map<string, { feed: Feed; bytes?: Uint8Array; until: number }>();
  const inflight = new Map<string, Promise<Feed>>();
  const load = async (origin: string, key: string, build = false): Promise<Feed> => {
    const stored = build ? null : await db.snapshots.get("feed", origin).catch((e) => {
      log(`feed snapshot read failed: ${String(e)}`);
      return null;
    });
    const mine = saved.get(key);
    if (stored) {
      if (mine?.bytes === stored.bytes) return mine.feed;
      const feed = JSON.parse(new TextDecoder().decode(await gunzip(stored.bytes))) as Feed;
      saved.set(key, { feed, bytes: stored.bytes, until: 0 });
      return feed;
    }
    if (!build && mine && !mine.bytes && now() < mine.until) return mine.feed;
    // Read before building: a write's drop since then refuses this copy, which may hold
    // the text from before that write.
    const epoch = await db.snapshots.epoch("feed");
    const feed = await buildFeed(deps, origin, (await readBoard(deps, board)).cards);
    let kept = false;
    try {
      const bytes = await gzip(new TextEncoder().encode(JSON.stringify(feed)));
      kept = await db.snapshots.set("feed", origin, bytes, FEED_BASE_SECS, epoch);
      if (!kept) {
        log(`feed snapshot not stored: dropped since, or ${bytes.length} bytes over the cap`);
      }
    } catch (e) {
      log(`feed snapshot write failed: ${String(e)}`);
    }
    saved.set(key, { feed, until: kept ? 0 : now() + FEED_TTL_SECS });
    return feed;
  };
  const base = (origin: string, key: string, build = false): Promise<Feed> => {
    const id = build ? `${key}:build` : key;
    let p = inflight.get(id);
    if (!p) {
      p = load(origin, key, build).finally(() => {
        if (inflight.get(id) === p) inflight.delete(id);
      });
      inflight.set(id, p);
    }
    return p;
  };
  return {
    /** The feed's text as built, with the board's numbers of now. */
    async get(origin: string): Promise<Feed> {
      const key = `${await datasetGeneration(db.kv)}:${origin}`;
      const [feed, { cards }] = await Promise.all([base(origin, key), readBoard(deps, board)]);
      return liveFeed(feed, cards, now()) ??
        // A card the stored text lacks: it was built before that initiative was approved.
        liveFeed(await base(origin, key, true), cards, now()) ??
        await buildFeed(deps, origin, cards);
    },
    /** After a write: this isolate's copies and the shared KV copy. */
    async clear(): Promise<void> {
      saved.clear();
      inflight.clear();
      // Each origin's head only: listing every chunk to delete it read them all.
      await Promise.all(deps.config.webOrigins.map((o) => db.snapshots.drop("feed", o))).catch(
        (e) => log(`feed snapshot clear failed: ${String(e)}`),
      );
    },
    /** The origin to write into URLs: the request's own when it is a configured web
     * origin, the primary one otherwise (a spoofed Host never reaches a cached body). */
    origin(c: Context): string {
      const o = new URL(c.req.url).origin;
      return deps.config.webOrigins.includes(o) ? o : deps.config.webOrigins[0];
    },
  };
}
export type FeedCache = ReturnType<typeof createFeedCache>;

/** Weak: the same tag covers the gzip and identity encodings of the body. */
export async function etagOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return `W/"${encodeHex(new Uint8Array(digest)).slice(0, 32)}"`;
}

/** If-None-Match as a list of tags, weak or strong; `*` matches anything. */
export const matchesEtag = (header: string | undefined, etag: string): boolean =>
  (header ?? "").split(",").map((t) => t.trim().replace(/^W\//, "")).some((t) =>
    t === "*" || t === etag.replace(/^W\//, "")
  );

/** A public, cacheable body with an ETag; 304 when it matches. CORS comes from app.ts. */
export async function feedResponse(c: Context, body: string, type: string): Promise<Response> {
  const etag = await etagOf(body);
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Cache-Control": `public, max-age=${FEED_TTL_SECS}`,
    ETag: etag,
  };
  if (matchesEtag(c.req.header("If-None-Match"), etag)) return c.body(null, 304, headers);
  return c.body(body, 200, headers);
}

/** How long /vote/llms.txt waits for the replay, and then for the stored what-ifs. */
export const WITHDRAWN_WAIT_MS = 2_000;

/** `p`, or null when it fails or takes longer than `waitMs`. */
async function within<T>(p: Promise<T>, waitMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  try {
    return await Promise.race([p, late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    p.catch(() => {});
  }
}

/** The slugs withdrawn in a replay (B-Tier's settlement once closed). */
export function withdrawnIn(round: VoteRound, st: Round): ReadonlySet<string> {
  // Once B-Tier settled no tier is live: its settlement's are the last word.
  const last = st.tiers[2];
  const ids = last.status === "settled" ? last.withdrawn : st.live.withdrawn;
  return new Set(ids.map((i) => round.manifest.slugs[i]));
}

/** The slugs withdrawn now, from the vote's replay (B-Tier's settlement once closed); null
 * when it can't be read within WITHDRAWN_WAIT_MS. */
export async function withdrawnNow(
  round: VoteRound,
  replay: VoteReplay | undefined,
  waitMs = WITHDRAWN_WAIT_MS,
): Promise<ReadonlySet<string> | null> {
  if (!replay) return null;
  const st = await within(replay(round), waitMs);
  return st && withdrawnIn(round, st);
}

export function feedRoutes(
  feeds: FeedCache,
  deps?:
    & Pick<Deps, "vote" | "voteRound" | "voteEnvironment">
    & Partial<Pick<Deps, "db" | "now">>,
  /** The vote's replay (its few-second cache): which projects are withdrawn now, and the
   * tiers as they stand. */
  replay?: VoteReplay,
  /** The what-ifs /api/vote/round serves (stored; never searched for here). */
  ahead?: VoteAheadRead,
) {
  const r = new Hono<Vars>();
  // For an LLM drafting a voter's ballot or planning a donation: the deployed round, its
  // rules, projects, tiers now and the donations that move them.
  r.get("/vote/llms.txt", async (c) => {
    const round = deps && await currentVote(deps);
    if (!round) return c.text("No vote is deployed right now.", 404);
    const o = feeds.origin(c);
    // One multicall beside the feed read; only the HTTP response is cached. Asks that
    // can't be read are said to be unknown rather than guessed.
    // Withdrawn ones from the replay (a settled one's flag is ignored there, its award
    // stands), waited for WITHDRAWN_WAIT_MS at most: unread, the feed says so (null).
    const [asks, feed, st, settings] = await Promise.all([
      (async () => {
        const a = await round.chain.asks();
        return a.length === round.manifest.slugs.length ? a : undefined;
      })().catch(() => undefined),
      feeds.get(o),
      replay ? within(replay(round), WITHDRAWN_WAIT_MS) : Promise.resolve(null),
      deps?.db ? voteSettings({ db: deps.db }).catch(() => null) : Promise.resolve(null),
    ]);
    const known = st && ahead && !st.closed
      ? await within(ahead(round, st), WITHDRAWN_WAIT_MS)
      : null;
    const body = voteLlms(
      round.manifest,
      feed.initiatives,
      o,
      asks,
      st && withdrawnIn(round, st),
      st ? { state: st, ahead: known ?? undefined } : null,
      settings,
      deps?.now ? Math.floor(deps.now()) : undefined,
    );
    return feedResponse(c, body, "text/plain; charset=utf-8");
  });
  // Every accepted ballot by badge and each initiative's tier counts, from the same replay
  // as /vote/llms.txt, for an LLM answering how people voted. Never an empty list for a
  // replay it couldn't read: that would read as "no ballots".
  r.get("/vote/ballots.txt", async (c) => {
    const round = deps && await currentVote(deps);
    if (!round) return c.text("No vote is deployed right now.", 404);
    const o = feeds.origin(c);
    const [feed, st] = await Promise.all([
      feeds.get(o),
      replay ? within(replay(round), WITHDRAWN_WAIT_MS) : Promise.resolve(null),
    ]);
    if (!st) return c.text("The ballots can't be read right now; try again in a minute.", 503);
    const body = voteBallotsText(round.manifest, feed.initiatives, st, withdrawnIn(round, st), o);
    return feedResponse(c, body, "text/plain; charset=utf-8");
  });
  // The tally's code as deployed, for an LLM explaining how the vote decides.
  r.get(
    "/vote/tally.txt",
    async (c) => feedResponse(c, await tallyCode(feeds.origin(c)), "text/plain; charset=utf-8"),
  );
  r.get("/llms.txt", async (c) => {
    const o = feeds.origin(c);
    return feedResponse(c, llmsIndex(await feeds.get(o), o), "text/plain; charset=utf-8");
  });
  r.get("/llms-full.txt", async (c) => {
    const o = feeds.origin(c);
    return feedResponse(c, llmsFull(await feeds.get(o), o), "text/plain; charset=utf-8");
  });
  r.get("/api/initiatives.json", async (c) => {
    const feed = filterFeed(await feeds.get(feeds.origin(c)), {
      type: c.req.query("type"),
      cat: c.req.query("cat"),
      status: c.req.query("status"),
    });
    return feedResponse(c, JSON.stringify(feed), "application/json; charset=utf-8");
  });
  r.get(
    "/api/initiatives.schema.json",
    (c) => feedResponse(c, JSON.stringify(FEED_JSON_SCHEMA, null, 2), "application/schema+json"),
  );
  return r;
}
