/**
 * A built value shared by every isolate through KV, so a public read that is
 * expensive to build (the agent feeds) is built once per window for the whole
 * deployment instead of once per isolate. Bytes are split into chunks under
 * the 64 KiB value cap and written in one atomic operation with a TTL; a read
 * checks every chunk carries the head's generation. Not part of backups.
 */
import { K, type ReadOptions } from "./keys.ts";

/** Under Deno KV's 64 KiB value cap, with room for the envelope. */
const CHUNK_BYTES = 60_000;
/** Deno KV's atomic operation cap is 800 KiB in total; leave room for the keys. */
const MAX_BYTES = 760_000;

interface Head {
  generation: string;
  parts: number;
  /** Unix seconds; readers treat the copy as stale after this. */
  until: number;
  /** Unix seconds: when KV drops the head and chunks. `extend` moves `until` up to it. */
  keepUntil?: number;
}
interface Chunk {
  generation: string;
  bytes: Uint8Array;
}

export interface Snapshot {
  bytes: Uint8Array;
  until: number;
}

export function snapshotsRepo(kv: Deno.Kv, now: () => number, read: ReadOptions = undefined) {
  /** The bytes this isolate last read per copy, by generation: while the head names the
   * same one (an `extend` keeps it, every `set` makes a new one), a read is the head
   * alone, not its chunks (the board is about 15 units of them). */
  const kept = new Map<string, { generation: string; bytes: Uint8Array }>();
  return {
    /** The stored copy inside its window, else null (missing, expired or torn). */
    async get(name: string, origin: string): Promise<Snapshot | null> {
      const head = (await kv.get<Head>(K.snapshotHead(name, origin), read)).value;
      if (!head || head.until <= now()) return null;
      const id = JSON.stringify([name, origin]);
      const mine = kept.get(id);
      if (mine?.generation === head.generation) return { bytes: mine.bytes, until: head.until };
      const chunks: Chunk[] = [];
      for (let i = 0; i < head.parts; i += 10) {
        const keys = Array.from(
          { length: Math.min(10, head.parts - i) },
          (_, j) => K.snapshotChunk(name, origin, i + j),
        );
        for (const e of await kv.getMany<Chunk[]>(keys, read)) {
          if (!e.value || e.value.generation !== head.generation) return null;
          chunks.push(e.value);
        }
      }
      const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.bytes.length, 0));
      let at = 0;
      for (const c of chunks) {
        bytes.set(c.bytes, at);
        at += c.bytes.length;
      }
      kept.set(id, { generation: head.generation, bytes });
      return { bytes, until: head.until };
    },
    /** Read before building a value: `set` with it refuses the value if `drop` ran since. */
    epoch: (name: string): Promise<Deno.AtomicCheck> => kv.get(K.snapshotEpoch(name)),
    /** Store a copy for ttlSecs; false when it is too large for one atomic write, or
     * dropped since `epoch`. */
    async set(
      name: string,
      origin: string,
      bytes: Uint8Array,
      ttlSecs: number,
      epoch?: Deno.AtomicCheck,
      /** Kept this long, past `ttlSecs`, so `extend` can make it fresh again. */
      keepSecs = ttlSecs,
    ): Promise<boolean> {
      if (bytes.length > MAX_BYTES) return false;
      const generation = crypto.randomUUID();
      const expireIn = Math.max(ttlSecs, keepSecs) * 1000;
      const parts = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
      const op = kv.atomic();
      if (epoch) op.check(epoch);
      for (let i = 0; i < parts; i++) {
        const chunk: Chunk = {
          generation,
          // A copy: KV stores a view with its whole buffer, over the cap past one chunk.
          bytes: bytes.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES),
        };
        op.set(K.snapshotChunk(name, origin, i), chunk, { expireIn });
      }
      const head: Head = {
        generation,
        parts,
        until: now() + ttlSecs,
        keepUntil: now() + expireIn / 1000,
      };
      op.set(K.snapshotHead(name, origin), head, { expireIn });
      return (await op.commit()).ok;
    },
    /** The same copy fresh for ttlSecs more, its chunks untouched: false when there is
     * none, it is kept for less than that, or it was dropped since `epoch`. */
    async extend(
      name: string,
      origin: string,
      ttlSecs: number,
      epoch: Deno.AtomicCheck,
    ): Promise<boolean> {
      const key = K.snapshotHead(name, origin);
      const entry = await kv.get<Head>(key);
      const head = entry.value;
      const until = now() + ttlSecs;
      if (!head?.keepUntil || head.keepUntil < until) return false;
      // Whole milliseconds: the clock has fractions, and Deno Deploy's KV refuses them.
      const expireIn = Math.ceil((head.keepUntil - now()) * 1000);
      return (await kv.atomic().check(entry, epoch)
        .set(key, { ...head, until }, { expireIn })
        .commit()).ok;
    },
    /** Drop one copy and refuse those being built (`epoch`). The chunks are left to expire:
     * nothing is read without its head. A durable write only when there is a copy, so a
     * request that changes nothing can't fail a staged dataset change. */
    async drop(name: string, origin: string): Promise<void> {
      const head = K.snapshotHead(name, origin);
      const op = kv.atomic().set(K.snapshotEpoch(name), crypto.randomUUID());
      if ((await kv.get(head)).value) op.delete(head);
      await op.commit();
    },
    /** Drop every origin's copy of `name`. */
    async clear(name: string): Promise<void> {
      const op = kv.atomic();
      let n = 0;
      for await (const e of kv.list({ prefix: K.snapshots(name) })) {
        op.delete(e.key);
        n++;
      }
      if (n) await op.commit();
    },
  };
}
