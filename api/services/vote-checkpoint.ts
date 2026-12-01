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
const MAX_CHUNKS = 1000; // 60 MB: far above any checkpoint, so a corrupt pointer reads as none

type Pointer = { key: string; generation: string; chunks: number };

/** Where a round keeps what is rebuilt from the chain: this and its change log. */
export const roundPrefix = (m: VoteManifest): Deno.KvKey => [
  "vote_log",
  voteEnvironment(m),
  m.chainId,
  m.contract.toLowerCase(),
];
const prefixOf = (m: VoteManifest): Deno.KvKey => [...roundPrefix(m), "checkpoint"];

/** The key that says there is a checkpoint: without it, none is read. */
export const checkpointPointer = prefixOf;

const isPointer = (v: unknown): v is Pointer => {
  const p = v as Pointer | null;
  return !!p && typeof p === "object" && typeof p.key === "string" &&
    typeof p.generation === "string" && Number.isSafeInteger(p.chunks) && p.chunks > 0 &&
    p.chunks <= MAX_CHUNKS;
};

/** This isolate's last checkpoint text, by its save's generation (a new one per save): the
 * job runs every minute and the checkpoint changes far less often. Decoded anew each time,
 * so no caller shares an object. */
const lastRead = new WeakMap<Deno.Kv, { generation: string; text: string }>();

const decoded = (text: string) => {
  try {
    return { done: true, value: decodeCheckpoint(text) } as const;
  } catch {
    return { done: true, value: null } as const;
  }
};

async function readOnce(kv: Deno.Kv, prefix: Deno.KvKey, key: string) {
  const { value } = await kv.get(prefix);
  if (!isPointer(value)) return { done: true, value: null } as const;
  if (value.key !== key) return { done: true, value: null } as const;
  const known = lastRead.get(kv);
  if (known?.generation === value.generation) return decoded(known.text);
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
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { done: true, value: null } as const;
  }
  const out = decoded(text);
  if (out.value) lastRead.set(kv, { generation: value.generation, text });
  return out;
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

/** The generations stored under the prefix right now. */
async function generations(kv: Deno.Kv, prefix: Deno.KvKey): Promise<Set<Deno.KvKeyPart>> {
  const out = new Set<Deno.KvKeyPart>();
  for await (const e of kv.list({ prefix })) out.add(e.key[prefix.length]);
  return out;
}

async function deleteGenerations(kv: Deno.Kv, prefix: Deno.KvKey, gone: Set<Deno.KvKeyPart>) {
  if (gone.size === 0) return;
  for await (const e of kv.list({ prefix })) {
    if (gone.has(e.key[prefix.length])) await kv.delete(e.key);
  }
}

/** Chunks, then the pointer, then the generations that were there when the save began (also
 * what an earlier failed save left behind). The pointer is written only if nobody wrote or
 * dropped it since the save began: otherwise this save removes its own chunks and throws,
 * and the other stands. A save never touches a generation that appeared after it began,
 * so overlapping saves (a job whose lock expired) cannot delete each other's chunks.
 * With `also`, the pointer is written only while that entry stands too. */
export async function saveCheckpoint(
  kv: Deno.Kv,
  m: VoteManifest,
  c: Checkpoint,
  also?: Deno.AtomicCheck,
) {
  const prefix = prefixOf(m);
  const key = checkpointKey(m);
  const bytes = new TextEncoder().encode(encodeCheckpoint(c));
  const generation = crypto.randomUUID();
  const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
  if (chunks > MAX_CHUNKS) throw new Error("checkpoint: too large to store");
  const before = await kv.get(prefix);
  const stale = await generations(kv, prefix);
  for (let i = 0; i < chunks; i++) {
    await kv.set([...prefix, generation, i], bytes.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES));
  }
  const pointer: Pointer = { key, generation, chunks };
  const checks = also ? [before, also] : [before];
  const done = await kv.atomic().check(...checks).set(prefix, pointer).commit();
  if (!done.ok) {
    await deleteGenerations(kv, prefix, new Set([generation]));
    throw new Error("checkpoint: another save or drop came first; this save was discarded");
  }
  await deleteGenerations(kv, prefix, stale);
}

/** Deletes the pointer only if it is still the entry read, and then only the chunks of the
 * generation it named: any other generation may belong to a save in flight (which fails
 * its own pointer check and cleans up). Leftovers of failed saves wait for the next
 * successful save's sweep. */
export async function dropCheckpoint(kv: Deno.Kv, m: VoteManifest) {
  const prefix = prefixOf(m);
  const entry = await kv.get<Pointer>(prefix);
  if (entry.versionstamp === null) return;
  const done = await kv.atomic().check(entry).delete(prefix).commit();
  if (!done.ok) return;
  const named = (entry.value as Pointer | null)?.generation;
  if (typeof named === "string") await deleteGenerations(kv, prefix, new Set([named]));
}
