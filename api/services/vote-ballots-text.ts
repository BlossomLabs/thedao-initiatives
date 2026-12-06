/** /vote/ballots.txt: every accepted ballot by badge, and how many put each initiative in
 * each tier, for an LLM answering questions about how people voted. */
import { decodeBallot, type Tier, tierName, TIERS } from "../../shared/vote/ballot.ts";
import type { Round } from "../../shared/vote/replay-round.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import type { FeedInitiative } from "./feed.ts";
import { utc } from "./vote-llms.ts";
import { voteBase, voteEnvironment } from "../../shared/vote/environment.ts";

export function voteBallotsText(
  m: VoteManifest,
  entries: FeedInitiative[],
  st: Pick<Round, "head" | "accepted" | "acceptedLengths" | "closed">,
  /** Slugs an admin withdrew from the vote (at the replay's head). */
  withdrawn: ReadonlySet<string>,
  origin: string,
): string {
  const [s, a, b] = TIERS.map(tierName);
  const titles = new Map(entries.map((e) => [e.slug, e.title]));
  const ballots = [...st.accepted]
    .map(([id, bytes]) => ({
      id,
      tiers: decodeBallot(bytes, m.slugs),
      length: st.acceptedLengths.get(id) ?? m.slugs.length,
    }))
    .sort((x, y) => Number(x.id) - Number(y.id) || x.id.localeCompare(y.id));

  const out = [
    "# Ballots in TheDAO's vote",
    "",
    `As judged at block ${st.head.block} (${
      utc(st.head.timestamp)
    }). ${ballots.length} ballots counted${st.closed ? "; the vote is closed" : ""}.`,
    "",
    `Each ballot comes from one voting badge (#number) and puts initiatives in ${s}, ${a} and ${b}; ` +
    "the ones it leaves out are not ranked. A ballot sent before an initiative joined the round " +
    'could not rank it: those are counted as "joined after", not as not ranked. A withdrawn ' +
    "initiative may stay in a ballot as a placeholder and gets nothing from it. A burned badge " +
    "drops out with its ballot, even one burned after a tier settled: its ballot still counted " +
    `when that tier settled, but it is no longer in these counts (once ${b} has settled, ` +
    "nothing drops out). These are the ballots as they stand; " +
    `what the tally funds from them is in ${origin}${
      voteBase(voteEnvironment(m))
    }/llms.txt ("The tiers now", ` +
    '"Support now").',
    "",
    "## Per initiative",
    "",
  ];
  m.slugs.forEach((slug, i) => {
    const count: Record<Tier, number> = { S: 0, A: 0, B: 0 };
    let unranked = 0;
    let after = 0;
    for (const x of ballots) {
      const t = x.tiers[slug];
      if (t) count[t]++;
      else if (x.length <= i) after++;
      else unranked++;
    }
    out.push(
      `- ${slug} — ${titles.get(slug) ?? slug} · ${
        TIERS.map((t) => `${tierName(t)} ${count[t]}`).join(" · ")
      } · not ranked ${unranked}${
        after ? ` · joined after ${after} ${after === 1 ? "ballot" : "ballots"}` : ""
      }${withdrawn.has(slug) ? " · withdrawn" : ""}`,
    );
  });
  out.push("", "## Ballots", "");
  if (!ballots.length) out.push("No ballots yet.");
  for (const x of ballots) {
    const groups = TIERS.flatMap((t) => {
      const picked = m.slugs.filter((slug) => x.tiers[slug] === t);
      return picked.length ? [`${t}: ${picked.join(", ")}`] : [];
    });
    out.push(`#${x.id} ${groups.length ? groups.join(" | ") : "(nothing ranked)"}`);
  }
  return out.join("\n") + "\n";
}
