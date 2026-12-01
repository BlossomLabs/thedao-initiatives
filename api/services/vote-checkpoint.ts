/** The replay's checkpoint (shared/vote/checkpoint.ts) kept in KV, one per round. A KV
 * value is at most 64 KiB, so the text goes in byte chunks under a fresh generation; a
 * pointer says which generation is current. A save writes the chunks, then the pointer,
 * then removes every other generation, so a save cut short anywhere leaves the previous
 * checkpoint whole. Not a dataset key (api/db/dataset.ts): it is rebuilt from the chain. */
import {
  type Checkpoint,
  checkpointKey,
  decodeCheckpoint,
  encodeCheckpoint,
} from "../../shared/vote/checkpoint.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { voteEnvironment } from "../../shared/vote/environment.ts";

const CHUNK_BYTES = 60_000;
const GROUP = 10; // getMany takes at most 10 keys

type Pointer = { key: string; generation: string; chunks: number };

const prefixOf = (m: VoteManifest): Deno.KvKey => [
  "vote_log",
  voteEnvironment(m),
  m.chainId,
  m.contract.toLowerCase(),
  "checkpoint",
];

const isPointer = (v: unknown): v is Pointer => {
  const p = v as Pointer | null;
  return !!p && typeof p === "object" && typeof p.key === "string" &&
    typeof p.generation === "string" && Number.isSafeInteger(p.chunks) && p.chunks > 0;
};

async function readOnce(kv: Deno.Kv, prefix: Deno.KvKey, key: string) {
  const { value } = await kv.get(prefix);
  if (!isPointer(value)) return { done: true, value: null } as const;
  if (value.key !== key) return { done: true, value: null } as const;
  const keys = Array.from({ length: value.chunks }, (_, i) => [...prefix, value.generation, i]);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < keys.length; i += GROUP) {
    for (const e of await kv.getMany<Uint8Array[]>(keys.slice(i, i + GROUP))) {
      if (!(e.value instanceof Uint8Array)) return { done: false } as const; // lost to a newer save
      parts.push(e.value);
    }
  }
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  try {
    return {
      done: true,
      value: decodeCheckpoint(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    } as const;
  } catch {
    return { done: true, value: null } as const;
  }
}

/** The stored checkpoint, or null: none, another key, a missing chunk or an unreadable
 * text. A failing KV read rejects. */
export async function loadCheckpoint(kv: Deno.Kv, m: VoteManifest): Promise<Checkpoint | null> {
  const prefix = prefixOf(m);
  const key = checkpointKey(m);
  // A save may replace the generation between the pointer and its chunks: read again once.
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await readOnce(kv, prefix, key);
    if (r.done) return r.value;
  }
  return null;
}

/** Deletes every chunk under the prefix except those of `keep`. */
async function sweep(kv: Deno.Kv, prefix: Deno.KvKey, keep?: string) {
  for await (const e of kv.list({ prefix })) {
    if (e.key[prefix.length] !== keep) await kv.delete(e.key);
  }
}

/** Chunks, then the pointer, then the other generations' chunks (also what an earlier
 * failed save left behind). The last pointer written wins and its chunks exist. */
export async function saveCheckpoint(kv: Deno.Kv, m: VoteManifest, c: Checkpoint) {
  const prefix = prefixOf(m);
  const key = checkpointKey(m);
  const bytes = new TextEncoder().encode(encodeCheckpoint(c));
  const generation = crypto.randomUUID();
  const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
  for (let i = 0; i < chunks; i++) {
    await kv.set([...prefix, generation, i], bytes.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES));
  }
  const pointer: Pointer = { key, generation, chunks };
  await kv.set(prefix, pointer);
  await sweep(kv, prefix, generation);
}

/** The pointer first, so a reader never finds one without its chunks. */
export async function dropCheckpoint(kv: Deno.Kv, m: VoteManifest) {
  const prefix = prefixOf(m);
  await kv.delete(prefix);
  await sweep(kv, prefix);
}
