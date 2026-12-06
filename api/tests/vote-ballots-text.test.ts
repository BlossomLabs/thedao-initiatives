/** /vote/ballots.txt: each initiative's tier counts and every accepted ballot by badge. */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { voteBallotsText } from "../services/vote-ballots-text.ts";
import { encodeBallot, sendableTiers, type Tier, WITHHELD } from "../../shared/vote/ballot.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import type { FeedInitiative } from "../services/feed.ts";

const slugs = ["seal-audits", "seal-tooling", "fuzzing", "wallets"];
const m = { slugs } as VoteManifest;
const entries = [
  ["seal-audits", "Seal audits"],
  ["seal-tooling", "Seal tooling"],
  ["fuzzing", "Community fuzzing"],
  ["wallets", "Wallet security"],
].map(([slug, title]) => ({ slug, title }) as FeedInitiative);

type Sent = { tiers: Partial<Record<string, Tier>>; length?: number };
/** A replay holding these ballots, keyed by badge; `length`: projects on the round when
 * sent (the later ones padded as withheld, as the replay does). */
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
    closed: false,
  };
};
const text = (ballots: Record<string, Sent>, withdrawn = new Set<string>()) =>
  voteBallotsText(m, entries, round(ballots), withdrawn, "https://x.test");
const lineOf = (t: string, slug: string) => t.split("\n").find((l) => l.startsWith(`- ${slug} `))!;
const ballotLines = (t: string) => t.split("## Ballots")[1].trim().split("\n");

Deno.test("vote ballots: counts each initiative's tiers and lists every ballot by badge", () => {
  const t = text({
    "12": { tiers: { "seal-audits": "S", wallets: "S", "seal-tooling": "A", fuzzing: "B" } },
    "7": { tiers: { "seal-audits": "S", fuzzing: "A" } },
  });
  assertStringIncludes(t, "2 ballots counted");
  assertStringIncludes(t, "block 123");
  assertStringIncludes(lineOf(t, "seal-audits"), "Seal audits");
  assertStringIncludes(
    lineOf(t, "seal-audits"),
    "S-Tier 2 · A-Tier 0 · B-Tier 0 · not ranked 0",
  );
  assertStringIncludes(lineOf(t, "fuzzing"), "A-Tier 1 · B-Tier 1");
  assertStringIncludes(lineOf(t, "seal-tooling"), "A-Tier 1 · B-Tier 0 · not ranked 1");
  assertEquals(ballotLines(t), [
    "#7 S: seal-audits | A: fuzzing",
    "#12 S: seal-audits, wallets | A: seal-tooling | B: fuzzing",
  ]);
});

Deno.test("vote ballots: an initiative that joined after a ballot is not counted as unranked there", () => {
  const t = text({
    "3": { tiers: { "seal-audits": "S" }, length: 3 },
    "4": { tiers: { "seal-audits": "S" } },
  });
  assertStringIncludes(lineOf(t, "wallets"), "not ranked 1 · joined after 1 ballot");
  assert(!lineOf(t, "wallets").includes("1 ballots"));
  assert(!lineOf(t, "seal-audits").includes("joined after"));
});

Deno.test("vote ballots: a withdrawn initiative is marked and still counted where it sits", () => {
  // Sent as sendableTiers keeps it: fuzzing alone in S-Tier stays as a placeholder, since
  // dropping it would empty S-Tier while A-Tier has picks.
  const tiers = sendableTiers(
    { fuzzing: "S", "seal-audits": "A" },
    new Set(["fuzzing"]),
    new Set(),
  );
  assertEquals(tiers.fuzzing, "S");
  const t = text({ "5": { tiers } }, new Set(["fuzzing"]));
  assertStringIncludes(lineOf(t, "fuzzing"), "S-Tier 1");
  assertStringIncludes(lineOf(t, "fuzzing"), "withdrawn");
  assertStringIncludes(lineOf(t, "seal-audits"), "A-Tier 1");
  assert(!lineOf(t, "seal-audits").includes("withdrawn"));
});

Deno.test("vote ballots: says a badge burned after a tier settled is gone from these counts", () => {
  assertStringIncludes(text({}), "burned after a tier settled");
});

Deno.test("vote ballots: no ballots yet", () => {
  const t = text({});
  assertStringIncludes(t, "0 ballots counted");
  assertStringIncludes(t, "No ballots yet.");
  for (const s of slugs) assertStringIncludes(lineOf(t, s), "S-Tier 0");
});

Deno.test("vote ballots: tiers written in full in prose", () => {
  const t = text({ "1": { tiers: { "seal-audits": "S" } } });
  assert(!/\b[SAB]-tier\b|\b[SAB] tier\b/.test(t));
  assertStringIncludes(t, "S-Tier, A-Tier and B-Tier");
});
