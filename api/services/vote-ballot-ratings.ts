/** Star ratings from a closed round's ballots: each badge's final ballot rates what it
 * placed, by tier (`BALLOT_STARS` turns a tier into stars when ratings are read); what it
 * left out or skipped stays as its reviews have it. Kept once, when the round has closed, under each initiative; the
 * reviews repo counts a badge's ballot rating unless that badge reviewed it later. */
import { decodeBallot, type Tier } from "../../shared/vote/ballot.ts";
import { roundKey } from "../../shared/vote/keys.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import type { Round } from "../../shared/vote/replay-round.ts";
import { K } from "../db/keys.ts";

type RoundIdentity = Pick<VoteManifest, "chainId" | "contract" | "kind">;

/** One initiative's ballot ratings: tokenId → the tier it was placed in, all from ballots
 * of the round that closed at `at` (ms). */
export interface BallotRatings {
  round: string;
  at: number;
  tiers: Record<string, Tier>;
}

/** Slug → tokenId → tier, from each accepted ballot. Withdrawn initiatives get
 * none, as the tally counts none of their places. */
export function ballotTiers(
  slugs: readonly string[],
  accepted: Round["accepted"],
  withdrawn: ReadonlySet<string>,
): Map<string, Record<string, Tier>> {
  const out = new Map<string, Record<string, Tier>>();
  for (const [tokenId, bytes] of accepted) {
    const tiers = decodeBallot(bytes, [...slugs]);
    for (const [slug, tier] of Object.entries(tiers)) {
      if (!tier || withdrawn.has(slug)) continue;
      let row = out.get(slug);
      if (!row) out.set(slug, row = {});
      row[tokenId] = tier;
    }
  }
  return out;
}

/** When the round closed (ms): its last tier's settling. */
export const closedAt = (tiers: readonly { status: string; at?: number }[]): number | null => {
  const ats = tiers.map((t) => t.status === "settled" ? t.at : undefined);
  return ats.every((x) => x !== undefined) ? Math.max(...ats) * 1000 : null;
};

const doneKey = (m: RoundIdentity): Deno.KvKey => [...roundKey(m), "ballot_ratings"];
/** Rounds this isolate has already stored, by database. */
const done = new WeakMap<Deno.Kv, Set<string>>();

/** Stores the closed round's ballot ratings once: a mark under the round says it's done,
 * so later isolates read one key and stop. Only the real round's badges are review badges. */
export async function storeBallotRatings(
  kv: Deno.Kv,
  m: RoundIdentity & Pick<VoteManifest, "slugs">,
  input: {
    accepted: Round["accepted"];
    withdrawn: ReadonlySet<string>;
    at: number;
    idBySlug: (slug: string) => Promise<string | null>;
  },
): Promise<void> {
  if (m.kind !== "real") return;
  const id = doneKey(m).join("/");
  let mine = done.get(kv);
  if (!mine) done.set(kv, mine = new Set());
  if (mine.has(id)) return;
  if ((await kv.get(doneKey(m))).value) {
    mine.add(id);
    return;
  }
  const round = doneKey(m).slice(0, -1).join(":");
  for (const [slug, tiers] of ballotTiers(m.slugs, input.accepted, input.withdrawn)) {
    const initiativeId = await input.idBySlug(slug);
    if (!initiativeId) continue;
    const value: BallotRatings = { round, at: input.at, tiers };
    await kv.set(K.ballotRatings(initiativeId), value);
  }
  await kv.set(doneKey(m), { at: input.at });
  mine.add(id);
}
