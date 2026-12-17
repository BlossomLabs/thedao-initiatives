/** What a closed round gave each initiative, kept once the round has closed so the
 * front page can show it without replaying the round: the vote route writes it the first
 * time it serves the closed round, the board reads it. A closed round never changes. */
import type { Tier } from "../../shared/vote/ballot.ts";
import { roundKey } from "../../shared/vote/keys.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";

/** Slug → the tier that funded it and what that tier gave it, micro-USD. */
export type FinalAwards = Record<string, { tier: Tier; micro: string }>;

type RoundIdentity = Pick<VoteManifest, "chainId" | "contract" | "kind">;

export const finalAwardsKey = (m: RoundIdentity): Deno.KvKey => [...roundKey(m), "final_awards"];

/** A round body's tiers as `roundJson` gives them. */
type TierJson = {
  tier: Tier;
  status: string;
  confirmed?: boolean;
  awards?: Record<string, string>;
};

/** The awards of a closed round whose every settlement a full replay confirmed; null
 * otherwise (still open, or a settlement only a checkpoint has seen). */
export function finalAwards(
  body: { closed: boolean; tiers: readonly TierJson[] },
): FinalAwards | null {
  if (!body.closed) return null;
  const out: FinalAwards = {};
  for (const t of body.tiers) {
    if (t.status !== "settled" || !t.confirmed) return null;
    for (const [slug, micro] of Object.entries(t.awards ?? {})) {
      if (BigInt(micro) > 0n) out[slug] = { tier: t.tier, micro };
    }
  }
  return out;
}

/** This isolate's copy, by database and round: found once, it never changes. */
const memo = new WeakMap<Deno.Kv, Map<string, FinalAwards>>();
const knownIn = (kv: Deno.Kv) => {
  let m = memo.get(kv);
  if (!m) memo.set(kv, m = new Map());
  return m;
};

export async function readFinalAwards(
  kv: Deno.Kv,
  m: RoundIdentity,
): Promise<FinalAwards | null> {
  const id = finalAwardsKey(m).join("/");
  const known = knownIn(kv);
  const hit = known.get(id);
  if (hit) return hit;
  const v = (await kv.get<FinalAwards>(finalAwardsKey(m))).value;
  if (v) known.set(id, v);
  return v;
}

/** Stores them once; later calls in this isolate skip the write. */
export async function storeFinalAwards(
  kv: Deno.Kv,
  m: RoundIdentity,
  awards: FinalAwards,
): Promise<void> {
  const id = finalAwardsKey(m).join("/");
  const known = knownIn(kv);
  if (known.has(id)) return;
  await kv.set(finalAwardsKey(m), awards);
  known.set(id, awards);
}

/** The real vote's outcome for one initiative's page: over (its final result is kept, or
 * the latest it could end has passed), and what it gave this initiative, if anything. */
export async function voteOutcomeFor(
  kv: Deno.Kv,
  m: VoteManifest | null | undefined,
  slug: string,
  now: number,
): Promise<{ voteClosed: boolean; voteAward?: FinalAwards[string] }> {
  if (m?.kind !== "real") return { voteClosed: false };
  const final = await readFinalAwards(kv, m).catch(() => null);
  const voteClosed = Boolean(final) || (m.closesAt > 0 && now >= m.closesAt);
  const voteAward = final?.[slug];
  return voteAward ? { voteClosed, voteAward } : { voteClosed };
}
