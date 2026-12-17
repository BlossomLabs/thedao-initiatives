/** A finished round's results as /api/vote/round serves them, kept once nothing in them can
 * change: every tier settled in finalized blocks and confirmed by a replay from the
 * beginning, with the final what-ifs found. A closed round's tally never changes, so it is
 * replayed for each reader no more. It only ever holds what a full replay gave, and any
 * change to the round's configuration, its slugs or the code that judges it (`finalRoundKey`)
 * leaves it unread, to be replayed and kept again. Anyone can still check it against the
 * chain with `deno task vote:replay`. Under the change log's prefix and, like it, not a
 * dataset key (api/db/dataset.ts): it is rebuilt from the chain. */
import { checkpointKey } from "../../shared/vote/checkpoint.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { gunzip, gzip } from "../lib/gzip.ts";
import { roundPrefix } from "./vote-checkpoint.ts";

/** The shape of /round's JSON: bump it when the route serves a closed round differently. */
const BODY_VERSION = 1;
/** A KV value is at most 64 KiB. */
const VALUE_BYTES = 60_000;

type Kept = { key: string; gz: Uint8Array };

const keyOf = (m: VoteManifest): Deno.KvKey => [...roundPrefix(m), "final_round"];

/** What the kept results were judged by (the engine's version is in `checkpointKey`). */
export const finalRoundKey = (m: VoteManifest, whatIfsVersion: number): string =>
  JSON.stringify([BODY_VERSION, whatIfsVersion, checkpointKey(m), m.slugs]);

/** The kept JSON, or null: none, or judged by something else. */
export async function readFinalRound(
  kv: Deno.Kv,
  m: VoteManifest,
  key: string,
): Promise<string | null> {
  const { value } = await kv.get<Kept>(keyOf(m));
  if (value?.key !== key || !(value.gz instanceof Uint8Array)) return null;
  return new TextDecoder().decode(await gunzip(value.gz));
}

/** Keeps the JSON. Throws when it can't (too large for one value, a failed write). */
export async function keepFinalRound(
  kv: Deno.Kv,
  m: VoteManifest,
  key: string,
  text: string,
): Promise<void> {
  const gz = await gzip(new TextEncoder().encode(text));
  const size = gz.length + new TextEncoder().encode(key).length;
  if (size > VALUE_BYTES) throw new Error(`${size} bytes, over ${VALUE_BYTES}`);
  // A copy of its own: KV stores the whole buffer behind a view.
  await kv.set(keyOf(m), { key, gz: gz.slice() } satisfies Kept);
}
