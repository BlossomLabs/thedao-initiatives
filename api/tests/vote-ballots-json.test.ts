/** /api/vote/ballots?view=slugs: /vote/ballots.txt's counts and ballots as JSON. */
import { assertEquals } from "@std/assert";
import { voteBallotsJson } from "../services/vote-ballots-text.ts";
import { encodeBallot, type Tier, WITHHELD } from "../../shared/vote/ballot.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";

const slugs = ["seal-audits", "seal-tooling", "fuzzing", "wallets"];
const m = { slugs } as VoteManifest;

type Sent = { tiers: Partial<Record<string, Tier>>; length?: number };
const round = (ballots: Record<string, Sent>) => {
  const accepted = new Map<string, Uint8Array>();
  const acceptedLengths = new Map<string, number>();
  for (const [id, { tiers, length = slugs.length }] of Object.entries(ballots)) {
    const sent = encodeBallot(slugs.slice(0, length), tiers);
    accepted.set(id, Uint8Array.from(slugs, (_, i) => i < length ? sent[i] : WITHHELD));
    acceptedLengths.set(id, length);
  }
  return {
    head: { block: 123, timestamp: 1_800_000_000 },
    accepted,
    acceptedLengths,
    closed: true,
  };
};

Deno.test("vote ballots JSON: each badge's tiers by slug, in badge order, and each initiative's counts", () => {
  const json = voteBallotsJson(
    m,
    round({
      "12": { tiers: { "seal-audits": "S", wallets: "S", "seal-tooling": "A", fuzzing: "B" } },
      "7": { tiers: { "seal-audits": "S", fuzzing: "A" }, length: 3 },
    }),
    new Set(["seal-tooling"]),
  );
  assertEquals(json.head, { block: 123, timestamp: 1_800_000_000 });
  assertEquals(json.closed, true);
  assertEquals(json.ballots, [
    { badge: "7", S: ["seal-audits"], A: ["fuzzing"], B: [] },
    { badge: "12", S: ["seal-audits", "wallets"], A: ["seal-tooling"], B: ["fuzzing"] },
  ]);
  assertEquals(json.initiatives, [
    { slug: "seal-audits", S: 2, A: 0, B: 0, unranked: 0, joinedAfter: 0 },
    { slug: "seal-tooling", S: 0, A: 1, B: 0, unranked: 1, joinedAfter: 0, withdrawn: true },
    { slug: "fuzzing", S: 0, A: 1, B: 1, unranked: 0, joinedAfter: 0 },
    // Badge #7 was sent before it joined: it couldn't rank it.
    { slug: "wallets", S: 1, A: 0, B: 0, unranked: 0, joinedAfter: 1 },
  ]);
});
