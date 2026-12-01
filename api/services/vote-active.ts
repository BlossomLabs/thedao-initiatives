import { transientVoteKey } from "../db/dataset.ts";
import { HttpError } from "../lib/errors.ts";
import { type VoteEnvironment, voteEnvironment } from "../../shared/vote/environment.ts";
import { roundKey } from "../../shared/vote/keys.ts";
import type { Db } from "../db/mod.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import type { Deps } from "../middleware/context.ts";
import type { VoteRound } from "./vote-chain.ts";

/** db.meta key of the admins' round setting. */
export const VOTE_ROUND_KEY = "vote_round";
export const voteSettingKey = (env: VoteEnvironment) => `vote_round_${env}`;

/** Copy legacy state once per environment. The original remains available for rollback. */
export async function migrateVoteSettings(db: Db) {
  const legacy = await db.meta.get<VoteRoundSetting>(VOTE_ROUND_KEY);
  const set = roundOf(legacy);
  if (!set) return;
  const env = voteEnvironment(set.manifest);
  const key = voteSettingKey(env);
  // Each isolate boots through here: write only when the new key is missing.
  if (!await db.meta.get(key)) {
    await db.meta.update<VoteRoundSetting>(key, (cur) => cur ?? { ...legacy, round: set });
  }
  const marker = `${key}_records_migrated`;
  if (await db.meta.get(marker)) return;
  const old = ["vote", set.manifest.chainId, set.manifest.contract.toLowerCase()];
  for await (const entry of db.kv.list({ prefix: old })) {
    if (transientVoteKey(entry.key)) continue;
    const target = [...roundKey(set.manifest), ...entry.key.slice(old.length)];
    const current = await db.kv.get(target);
    if (current.versionstamp === null) {
      await db.kv.atomic().check(current).set(target, entry.value).commit();
    }
  }
  await db.meta.set(marker, true);
}

type SetRound = { manifest: VoteManifest; at: number; by: string };

/** What admins set on the Vote page: the round the site runs, read from its contract (a
 * test round on Sepolia, the real vote on Ethereum), and the pool's ETH while it waits to
 * be sold. No round set: no vote. */
export type VoteRoundSetting = {
  /** Read from the chain when set (or read again). */
  round?: SetRound;
  /** The same, as it was stored before real rounds were set this way too (test only). */
  test?: SetRound;
  /** The pool is this much ETH; the on-chain poolUsd is an estimate until `sold`. */
  pool?: { eth: number; sold: boolean };
};

/** The round a setting names: `round`, or one stored under its earlier name. */
export const roundOf = (s: VoteRoundSetting | null | undefined): SetRound | undefined =>
  s?.round ?? s?.test;

/** How long an isolate trusts its copy of the setting (admins on another isolate). */
const FRESH_MS = 5_000;
/** How long a request waits for the chain's copy of the manifest: past it, the request
 * fails at once (an RPC that hangs mustn't hang every vote request). */
export const REFRESH_WAIT_MS = 2_000;

/** What a request asks of the round it reads. */
export type ActiveVoteOptions = {
  /** Never wait for the chain: the last manifest read from it, else the stored one. Only
   * for reads a stale manifest can't mislead (the change log: its key and slugs). */
  stale?: boolean;
};

/** The round's manifest can't be read from the chain now: failed, or slower than the wait. */
const unavailable = () =>
  new HttpError(503, "The vote can't be read from the chain right now; try again in a moment.", {
    code: "chain_unavailable",
  });

/** A refresh that failed (not the read of the stored setting). */
class RefreshFailed extends Error {}

/** Same round at the same config revision: the last manifest read from the chain stands for it. */
const sameRound = (a: VoteManifest, b: VoteManifest) =>
  a.chainId === b.chainId && a.contract.toLowerCase() === b.contract.toLowerCase() &&
  a.configRevision === b.configRevision && a.configAnchor?.hash === b.configAnchor?.hash;

/**
 * The round the site runs now, as admins set it (none: no vote), with their pool note.
 * One VoteRound is built per manifest and kept, so its caches outlive requests; the
 * setting is re-read at most every few seconds, and its manifest refreshed from the
 * chain. It fails closed: a refresh that fails or outlasts the wait is a 503 (the
 * requests on the same refresh after it don't wait again). `stale` reads don't wait;
 * `strict` (the change log's job) waits as long as the refresh takes.
 */
export function createActiveVote(o: {
  environment?: VoteEnvironment;
  read: () => Promise<VoteRoundSetting | null>;
  build: (m: VoteManifest) => VoteRound;
  refresh?: (m: VoteManifest) => Promise<VoteManifest>;
  clock?: () => number;
  strict?: boolean;
  waitMs?: number;
  log?: (msg: string) => void;
}) {
  const clock = o.clock ?? Date.now;
  const waitMs = o.waitMs ?? REFRESH_WAIT_MS;
  type Setting = {
    at: number;
    /** The admins' setting as stored. */
    stored: Promise<VoteRoundSetting | null>;
    /** The same, its manifest read from the chain. */
    value: Promise<VoteRoundSetting | null>;
    /** `value` settled. */
    done: boolean;
    /** A request gave up waiting for `value`: the next ones don't wait for it again. */
    late: boolean;
  };
  let setting: Setting | null = null;
  /** The last manifest read from the chain. */
  let good: VoteManifest | undefined;
  const built = new Map<string, VoteRound>();
  const roundFor = (m: VoteManifest) => {
    const key = JSON.stringify(m);
    let r = built.get(key);
    if (!r) {
      r = o.build(m);
      if (built.size >= 4) built.delete(built.keys().next().value!);
      built.set(key, r);
    }
    return r;
  };
  const start = (): Setting => {
    const stored = o.read();
    const value = stored.then(async (s) => {
      const set = roundOf(s);
      if (!s || !set || !o.refresh) return s;
      const manifest = await o.refresh(set.manifest).catch((e) => {
        throw new RefreshFailed("vote manifest refresh failed", { cause: e });
      });
      good = manifest;
      return { ...s, round: { ...set, manifest } };
    });
    const next: Setting = { at: clock(), stored, value, done: false, late: false };
    value.then(
      () => (next.done = true),
      (e) => {
        next.done = true;
        if (!(e instanceof RefreshFailed)) return;
        const c = e.cause;
        // One line, no URL (an RPC's carries its key).
        const why = (c instanceof Error ? c.message.split("\n")[0] : String(c))
          .replace(/\bhttps?:\/\/\S+/g, "<url>");
        o.log?.(`vote round: the chain's manifest can't be read (${why})`);
      },
    );
    return next;
  };
  /** The stored setting with the last manifest read from the chain for its round. */
  const fallback = async (s: Setting) => {
    const stored = await s.stored;
    const set = roundOf(stored);
    if (!stored || !set || !good || !sameRound(good, set.manifest)) return stored;
    return { ...stored, round: { ...set, manifest: good } };
  };
  const closed = (e: unknown): never => {
    throw e instanceof RefreshFailed ? unavailable() : e;
  };
  const settingNow = async (s: Setting, opts: ActiveVoteOptions) => {
    if (o.strict || !o.refresh) return s.value;
    if (opts.stale) return s.done ? s.value.catch(() => fallback(s)) : fallback(s);
    if (s.done) return s.value.catch(closed);
    if (s.late) throw unavailable();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = Symbol();
    const first = await Promise.race([
      s.value.catch(closed),
      new Promise<typeof late>((ok) => (timer = setTimeout(() => ok(late), waitMs))),
    ]).finally(() => clearTimeout(timer));
    if (first !== late) return first as VoteRoundSetting | null;
    s.late = true;
    throw unavailable();
  };
  const active = async (opts: ActiveVoteOptions = {}): Promise<VoteRound | undefined> => {
    if (!setting || clock() - setting.at >= FRESH_MS) setting = start();
    const s = await settingNow(setting, opts);
    const m = roundOf(s)?.manifest;
    if (!m) return undefined;
    if (o.environment && voteEnvironment(m) !== o.environment) {
      throw new Error("Vote environment mismatch");
    }
    const r = roundFor(m);
    return s?.pool ? { ...r, manifest: { ...r.manifest, pool: s.pool } } : r;
  };
  /** After an admin's change: this isolate reads it at once. */
  active.forget = () => {
    setting = null;
  };
  return active;
}

/** The vote round now, or undefined when none is deployed. */
export const currentVote = async (
  deps: Pick<Deps, "vote" | "voteRound" | "voteEnvironment">,
  opts?: ActiveVoteOptions,
) => {
  const round = deps.voteRound ? await deps.voteRound(opts) : deps.vote;
  if (round && deps.voteEnvironment && voteEnvironment(round.manifest) !== deps.voteEnvironment) {
    return undefined;
  }
  return round;
};
