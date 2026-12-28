import { K } from "./keys.ts";
import type { RateLimitMode } from "../config.ts";
import { sha256Hex } from "../lib/ids.ts";

/** Optimistic increment of a KV counter that expires on its own.
 * Returns the new count. */
export async function bumpCounter(
  kv: Deno.Kv,
  key: Deno.KvKey,
  expireInMs: number,
  maxAttempts = 8,
): Promise<number> {
  for (let i = 0; i < maxAttempts; i++) {
    const cur = await kv.get<number>(key);
    const next = (cur.value ?? 0) + 1;
    const res = await kv.atomic().check(cur).set(key, next, { expireIn: expireInMs })
      .commit();
    if (res.ok) return next;
  }
  // Heavily contended bucket: treat as over the limit rather than fail open.
  return Number.MAX_SAFE_INTEGER;
}

/** Take one back from a counter; one that is gone (its window ended) stays gone. */
export async function dropCounter(
  kv: Deno.Kv,
  key: Deno.KvKey,
  expireInMs: number,
  maxAttempts = 8,
): Promise<void> {
  for (let i = 0; i < maxAttempts; i++) {
    const cur = await kv.get<number>(key);
    if (!cur.value) return;
    const res = await kv.atomic().check(cur).set(key, cur.value - 1, { expireIn: expireInMs })
      .commit();
    if (res.ok) return;
  }
}

/**
 * `bumpCounter` for many callers at once: bumps of a key that arrive while one is in flight
 * wait and go together as the next, one read and one write for all of them. A page that
 * asks for a dozen names at once sent a dozen bumps of one bucket, which conflicted and
 * re-read up to eight times each (and past that read as over the limit). Each caller still
 * gets its own count, so a cap holds exactly as before.
 */
export function batchedCounter(kv: Deno.Kv, maxAttempts = 8) {
  type Batch = { waiting: ((count: number) => void)[]; expireInMs: number };
  /** Per key: the batch whose bump is in flight finishes before the next one starts. */
  const queued = new Map<string, { next: Batch | null }>();
  const run = async (id: string, key: Deno.KvKey) => {
    const q = queued.get(id)!;
    while (q.next) {
      const batch = q.next;
      q.next = null;
      const n = batch.waiting.length;
      let base = Number.MAX_SAFE_INTEGER - n;
      for (let i = 0; i < maxAttempts; i++) {
        const cur = await kv.get<number>(key).catch(() => null);
        if (!cur) break;
        const was = cur.value ?? 0;
        const ok = await kv.atomic().check(cur)
          .set(key, was + n, { expireIn: batch.expireInMs }).commit()
          .then((r) => r.ok, () => false);
        if (ok) {
          base = was;
          break;
        }
      }
      // Contended past the attempts (or KV failed): over the limit rather than fail open.
      batch.waiting.forEach((done, i) => done(base + i + 1));
    }
    queued.delete(id);
  };
  return (key: Deno.KvKey, expireInMs: number): Promise<number> => {
    const id = JSON.stringify(key);
    let q = queued.get(id);
    const fresh = !q;
    if (!q) queued.set(id, q = { next: null });
    q.next ??= { waiting: [], expireInMs };
    const batch = q.next;
    const count = new Promise<number>((done) => batch.waiting.push(done));
    if (fresh) void run(id, key);
    return count;
  };
}

export interface RateLimiterOptions {
  /** `enforce` (default) refuses over the cap; `observe` allows but reports; `off` skips counting. */
  mode?: RateLimitMode;
  /** Receives one JSON line per reported breach (see `breachLine`). */
  log?: (line: string) => void;
  /** Bucket prefixes (`"submit:"`) that refuse even in observe mode. */
  alwaysEnforce?: readonly string[];
}

/** A breach is reported when the count first passes the cap and again at every
 * 10x multiple, so a flood stays visible without one line per request. */
function reportable(count: number, max: number): boolean {
  if (count === Number.MAX_SAFE_INTEGER) return true; // contended bucket, failed closed
  if (count === max + 1) return true;
  const step = Math.max(1, max) * 10;
  return count > max && count % step === 0;
}

/** `bucket` is `<name>` or `<name>:<client key>`; the client key (an IP or a
 * wallet) is hashed so logs never carry the raw identity. */
function breachLine(
  bucket: string,
  max: number,
  windowSecs: number,
  count: number,
  mode: RateLimitMode,
  enforced: boolean,
  atSecs: number,
): string {
  const colon = bucket.indexOf(":");
  const name = colon === -1 ? bucket : bucket.slice(0, colon);
  const key = colon === -1 ? undefined : sha256Hex(bucket.slice(colon + 1));
  return JSON.stringify({
    rateLimit: true,
    schema: 1,
    event: "ratelimit.breach",
    at: new Date(atSecs * 1000).toISOString(),
    bucket: name,
    ...(key ? { key } : {}),
    cap: max,
    window: windowSecs,
    count,
    mode,
    enforced,
  });
}

/**
 * Fixed-window counter in KV so limits hold across isolates. The key
 * expires with its window. Returns true when the call is allowed.
 */
export function rateLimiter(kv: Deno.Kv, now: () => number, opts: RateLimiterOptions = {}) {
  const mode = opts.mode ?? "enforce";
  const log = opts.log ?? (() => {});
  const alwaysEnforce = opts.alwaysEnforce ?? [];
  const bump = batchedCounter(kv);
  return async (bucket: string, max: number, windowSecs: number): Promise<boolean> => {
    if (mode === "off") return true;
    const start = Math.floor(now() / windowSecs) * windowSecs;
    const count = await bump(K.rl(bucket, start), (windowSecs + 5) * 1000);
    if (count <= max) return true;
    const enforced = mode === "enforce" || alwaysEnforce.some((p) => bucket.startsWith(p));
    if (reportable(count, max)) {
      try {
        log(breachLine(bucket, max, windowSecs, count, mode, enforced, now()));
      } catch { /* Log delivery must not change the request's outcome. */ }
    }
    return !enforced;
  };
}
