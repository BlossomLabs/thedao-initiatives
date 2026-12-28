import { voteBase, voteEnvironment } from "../../shared/vote/environment.ts";
/** /vote/llms.txt: what an LLM needs to draft a ballot for the deployed round, in the
 * same words as the ballot page (docs/superpowers/specs/2026-11-11-ballot-rules-design.md):
 * who can vote and revise, how tiers settle, how the tally works, the ballot
 * rules, the ballot format, every project with its affiliations, and what to do. And for
 * a donor: where each initiative stands now and what a donation or pledge would move,
 * from the what-ifs /api/vote/round serves (nothing is searched for here). */
import { type Tier, tierName, TIERS } from "../../shared/vote/ballot.ts";
import { formatBallotText } from "../../shared/vote/ballot-text.ts";
import { formatMicroUsd as dollars } from "../../shared/vote/format.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { windowEnds } from "../../shared/vote/quiet-ending.ts";
import { minimumAsk } from "../../shared/vote/rules.ts";
import type { Round } from "../../shared/vote/replay-round.ts";
import type { VoteAhead } from "../routes/vote.ts";
import type { FeedInitiative } from "./feed.ts";
import { dollars as cents, supportNow, tallySection } from "./vote-tally-text.ts";
import { addingOpen, nextAddingOpen } from "../../shared/vote/add-plan.ts";
import type { VoteSettings } from "../../shared/vote.ts";

/** An ISO-style UTC time, as the agent feeds give it: "2026-12-06 16:00 UTC". */
export const utc = (secs: number) =>
  `${new Date(secs * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** The round as it stands (the replay) and the open tier's what-ifs, when known. */
export type VoteLive = {
  state: Pick<
    Round,
    "closed" | "tiers" | "live" | "firstOpen" | "head" | "share" | "liveInputs"
  >;
  ahead?: VoteAhead;
};

/** "## Donations and pledges": what a donation does in the vote, the tiers now, and per
 * initiative what a donation would move. `live` null: the replay couldn't be read. */
export function donationsSection(
  m: VoteManifest,
  entries: FeedInitiative[],
  origin: string,
  live: VoteLive | null,
  withdrawn: ReadonlySet<string> | null,
): string[] {
  const roundUrl = `${origin}/api${voteBase(voteEnvironment(m))}/round`;
  const bTier = tierName("B");
  const out = [
    "## Donations and pledges",
    "",
    "- An initiative's ask is its goal less its donations and open pledges. The tally funds " +
    "each initiative only up to its ask, so a donation means it needs less of the voters' " +
    "pool: it can move up a tier, and it leaves more of the pool for the others. One whose " +
    "ask reaches $0 is covered: fully funded by its backers, in no tier, and its voters' " +
    "share goes to the rest.",
    "- A donation counts in the vote from the block that pays it into the initiative's Safe. " +
    "Only that Safe on the round's chain and the tokens listed for it count, each valued in " +
    "USD at that block (so a token's price moves its value). The Safe's whole balance counts: " +
    "when the team spends from it, the ask rises again.",
    "- A pledge lowers the ask the same way, but only once a round admin records it on-chain. " +
    "Pledge through the form on the initiative's page; until it is recorded it does not count. " +
    "Round admins record pledges by hand: usually in about 24 hours, and in about 1 to 6 " +
    "hours when a tier's settlement is near. A tier settles only on what is on-chain before " +
    "its cutoff, so a pledge sent close to it may miss that tier: pledge early. " +
    "When the pledged money arrives as a donation, the pledge is reduced so it counts once.",
    "- Who a settled tier chose is final. TheDAO pays each what donations and pledges leave " +
    "missing to its goal, so a later donation lowers what TheDAO pays and moves nothing in a " +
    "settled tier. Settlements use only blocks strictly before their cutoff: " +
    "do not wait for the last moment.",
    "- A donation that changes what the settling tier funds starts another, shorter window " +
    "when the current one ends (unless it is the final one), so the tier settles later. A " +
    "donation that changes nothing in it does not.",
    "",
  ];
  if (!live) {
    out.push(
      `Where each initiative stands now couldn't be read: re-read this feed in a minute, or ` +
        `read [the current round state](${roundUrl}).`,
      "",
    );
    return out;
  }
  const { state: st, ahead } = live;
  const slugs = m.slugs;
  const pays = new Map(entries.flatMap((x) => x.fromVote ? [[x.slug, x.fromVote.usd]] : []));
  out.push(`### The tiers now (${utc(st.head.timestamp)})`, "");
  out.push(
    `Every ballot, and how many put each initiative in ${tierName("S")}, ${tierName("A")} and ${
      tierName("B")
    }: ${origin}${voteBase(voteEnvironment(m))}/ballots.txt`,
    "",
  );
  for (const t of st.tiers) {
    const name = tierName(t.tier);
    const list = (cs: number[]) => cs.map((c) => slugs[c]).join(", ") || "nothing";
    if (t.status === "settled") {
      // Once the round has closed, what TheDAO pays each to reach its goal, as the site has
      // it; until then, the award its settlement gave.
      const paysOf = (c: number) => {
        const now = st.closed ? pays.get(slugs[c]) : undefined;
        return now === undefined ? t.awards.get(c) ?? 0n : BigInt(Math.round(now * 100)) * 10_000n;
      };
      const awarded = t.funded.map((c) => `${slugs[c]} ${cents(paysOf(c))}`);
      const total = t.funded.reduce((sum, c) => sum + paysOf(c), 0n);
      out.push(
        `- ${name} settled ${utc(t.at)}${t.forced ? " (its final window)" : ""}: it funded ${
          awarded.join(", ") || "nothing"
        }${awarded.length ? `; ${cents(total)} from TheDAO's pool in all` : ""}${
          t.covered.length ? `; covered: ${list(t.covered)}` : ""
        }. Who it chose is final${
          st.closed ? "; TheDAO pays what donations and pledges leave missing to each goal" : ""
        }.`,
      );
    } else if (t.status === "settling") {
      const last = t.window >= m.schedule.maxWindows;
      out.push(
        `- ${name} is settling: window ${t.window} of ${m.schedule.maxWindows} ends ${
          utc(t.windowEndsAt)
        }. ${
          last
            ? "It is the final window: the tier settles at its end whatever happens."
            : t.quiet
            ? "If what it funds stays the same until then, it settles then; if it changes, " +
              "a shorter window follows."
            : "What it funds already changed in this window, so a shorter window follows."
        } Latest possible settlement ${utc(t.latestEndAt)}. If it settled now it would fund ${
          list(t.funded)
        }.`,
      );
    } else {
      out.push(`- ${name} starts settling ${utc(t.startsAt)}.`);
    }
  }
  out.push("");
  if (!st.closed) out.push(...supportNow(m, st, utc(st.head.timestamp)));
  if (st.closed) {
    out.push(
      "The round has closed: every tier is settled. A donation still goes to the initiative, " +
        "but no longer changes the vote.",
      "",
    );
    return out;
  }
  const settling = TIERS[st.firstOpen];
  out.push(
    "### What a donation would move",
    "",
    `Each figure is "if the open tiers settled now", for that one donation on its own, from the ` +
      "same search as the vote results page. Ballots, other donations, pledges and prices can " +
      "change any of it before a tier settles. Amounts are rounded up to $10.",
    "",
    `- "gets it into": the least donation that funds it one tier higher (${bTier} when it is ` +
      "not funded now), and who comes in, drops out or moves because of it.",
    `- For one in ${tierName(settling)} (settling now): "locks it in" is a donation after ` +
      "which no single donation to another initiative pushes it out (or one that covers its " +
      `whole ask); "pushed out by" is the smallest donation, in $10 steps, to another ` +
      "initiative that would push it out. No lock-in figure means none could be proved, not " +
      "that it is safe; no push-out figure means no $10-step donation elsewhere does it.",
    "",
  );
  if (!ahead) {
    out.push(
      "The donation figures aren't worked out yet for the tally as it stands: re-read this " +
        `feed in a minute (they are \`live.give\`, \`live.lock\` and \`live.threat\` in ` +
        `[the current round state](${roundUrl})).`,
      "",
    );
  } else if (ahead.stale) {
    out.push(
      "These figures were worked out before the latest ballot, donation, pledge or price " +
        "change and are being updated: re-read this feed in a minute.",
      "",
    );
  }
  const bySlug = new Map(entries.map((e) => [e.slug, e]));
  const money = (v: string) => dollars(BigInt(v));
  const named = (xs: { slug: string; tier?: Tier; from?: Tier; to?: Tier }[], word: string) =>
    xs.length
      ? [
        `${word} ${
          xs.map((x) =>
            x.from
              ? `${x.slug} (${tierName(x.from)} → ${tierName(x.to!)})`
              : `${x.slug} (${tierName(x.tier!)})`
          ).join(", ")
        }`,
      ]
      : [];
  const covered = new Set(st.live.covered);
  const settled = new Map(
    st.tiers.flatMap((t) =>
      t.status === "settled"
        ? [
          ...t.funded.map((c) => [c, `funded in ${tierName(t.tier)}, settled`] as const),
          ...t.covered.map((c) => [c, "covered, settled"] as const),
        ]
        : []
    ),
  );
  slugs.forEach((slug, c) => {
    if (withdrawn?.has(slug) && !settled.has(c)) return;
    const parts: string[] = [];
    const now = st.live.tiers.get(c);
    if (settled.has(c)) parts.push(settled.get(c)!);
    else if (covered.has(c)) parts.push("covered: asks $0, in no tier");
    else {
      parts.push(now ? `in ${tierName(now)} now` : "not funded now");
      const g = ahead?.give?.[slug];
      if (g) {
        parts.push(
          g.gap === null ? "no donation alone gets it higher" : [
            `${money(g.gap)} gets it into ${tierName(g.tier)}`,
            ...named(g.comesIn, "brings in"),
            ...named(g.dropsOut, "drops"),
            ...named(g.moves, "moves"),
          ].join("; "),
        );
      }
      if (now === settling && ahead) {
        const l = ahead.lock?.[slug];
        if (l) {
          const usd = dollars(BigInt(l.usd) * 1_000_000n);
          parts.push(l.kind === "covered" ? `${usd} covers it in full` : `${usd} locks it in`);
        } else if (ahead.lock) parts.push("no lock-in proved");
        const th = ahead.threat?.[slug];
        if (th) parts.push(`pushed out by ${money(th)} to another initiative`);
        else if (ahead.threat && th === null) {
          parts.push("no $10-step donation elsewhere pushes it out");
        }
      }
    }
    const d = bySlug.get(slug)?.donate;
    if (d?.enabled) {
      parts.push(
        `donate: Safe ${d.safeAddress} on ${d.chain}, ${d.tokens.map((t) => t.symbol).join(", ")}`,
      );
    }
    out.push(`- ${slug}: ${parts.join(" · ")}`);
  });
  out.push("");
  return out;
}

/** "## How initiatives get on the ballot": approval, qualifying (the live settings), a
 * round admin adding it, and when the contract takes new ones (add-plan.ts). `settings`
 * null: unread, the numbers are left out; `now`: when adding is open, if known. */
export function ballotEntrySection(
  m: VoteManifest,
  origin: string,
  settings: VoteSettings | null,
  now: number | null,
  /** Whether the site lists a raise. */
  raises = false,
): string[] {
  const [sTier, , bTier] = TIERS.map(tierName);
  const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
  const qualify = settings
    ? `- Qualified for the vote: once its raised total (donations plus pledges) reaches the ` +
      `larger of ${settings.floorPct}% of its goal and its goal less ${usd(settings.capUsd)} ` +
      `(the most TheDAO tops up). A ${usd(100_000)} goal qualifies at ${
        usd(Math.max(100_000 * settings.floorPct / 100, 100_000 - settings.capUsd))
      } raised; a ${usd(400_000)} goal at ${
        usd(Math.max(400_000 * settings.floorPct / 100, 400_000 - settings.capUsd))
      }.`
    : "- Qualified for the vote: once its raised total (donations plus pledges) reaches a " +
      "share of its goal set by the admins (the current figures couldn't be read).";
  const deadline = settings?.qualifyBy
    ? ` No initiative joins from ${utc(settings.qualifyBy)} on, the deadline to qualify.`
    : settings
    ? " No deadline to qualify is set."
    : "";
  let when = "";
  if (now !== null) {
    if (settings?.qualifyBy && now >= settings.qualifyBy) {
      when = " The deadline has passed: no more initiatives can join.";
    } else if (addingOpen(m.schedule, now)) {
      const closes = m.schedule.firstTallyAt.find((t) => t > now);
      when = ` Right now the contract would take one${
        closes ? ` until ${utc(closes)}` : ""
      }, if a round admin adds it.`;
    } else {
      const again = nextAddingOpen(m.schedule, now);
      when = again === null
        ? " The contract takes no more initiatives in this round."
        : ` Right now the contract takes none; it would again from ${utc(again)}.`;
    }
  }
  return [
    "## How initiatives get on the ballot",
    "",
    `- Approved: anyone can propose an initiative at ${origin}/submit (the drafting guide is ` +
    `${origin}/submit.md). Giveth runs the board, and its admin approves or rejects each ` +
    "submission. An approved initiative is listed on the board and open for donations and " +
    "pledges.",
    qualify,
    "- On the ballot: a round admin adds a qualified initiative to the vote contract, with its " +
    "pledges; qualifying does not add it by itself. It needs its own Safe on Ethereum mainnet, " +
    "and an RFP can't have affiliations. Only initiatives on the ballot are in the list below.",
    ...(raises ? ["- A raise is never in the vote, whatever it has raised."] : []),
    "- When: the contract takes new initiatives before voting opens and between the tiers' " +
    "settling spans, never during one (from a tier's first tally to its latest possible " +
    `settlement) or after ${bTier}'s.${deadline}${when}`,
    "- A ballot sent before an initiative joined leaves it unranked. Voters who already have a " +
    `ballot can revise their open tiers to rank it; once ${sTier} has settled, only in a tier ` +
    "still open, and no new badge can join.",
    "",
  ];
}

export function voteLlms(
  m: VoteManifest,
  entries: FeedInitiative[],
  origin: string,
  asks?: bigint[],
  /** Slugs an admin withdrew from the vote (at the replay's head). Null: it couldn't be
   * read, and the feed says so (none marked is then "unknown", not "none"). */
  withdrawn: ReadonlySet<string> | null = new Set(),
  /** The tiers now and their what-ifs; null: unread (the section says so); absent: no
   * donations section (a caller with no replay). */
  live?: VoteLive | null,
  /** The vote-eligibility settings (null: unread; absent: no ballot-entry section). */
  settings?: VoteSettings | null,
  /** The server's clock (unix seconds), so a passed deadline shows without the replay. */
  now?: number,
): string {
  const [sTier, aTier, bTier] = TIERS.map(tierName);
  const pool = BigInt(m.poolUsd);
  const needed = asks?.length === m.slugs.length &&
      m.slugs.every((_, i) => typeof asks[i] === "bigint") && withdrawn !== null
    ? minimumAsk({
      poolUsd: pool,
      asks,
      withdrawn: m.slugs.map((slug) => withdrawn.has(slug)),
    })
    : undefined;
  const tierA = (m.independentTiers & 2) !== 0;
  const enforced = tierA ? `${sTier} and ${aTier}` : sTier;
  const rules = () => [
    needed === undefined
      ? "- The current total-ask minimum is unknown because the current asks or withdrawal " +
        "status could not be read. Re-read this feed before checking the ballot's size."
      : `- The initiatives you rank must ask for at least ${dollars(needed)} in total (${
        2n * needed >= 3n * pool
          ? `1.5× the ${dollars(pool)} configured pool`
          : `every non-withdrawn initiative's current ask, which is less than 1.5× the ${
            dollars(pool)
          } configured pool`
      }).`,
    "- The minimum is the smaller of 1.5× the pool (rounded up to one micro-USD) and the " +
    "combined current asks of all non-withdrawn initiatives. When those asks total less than " +
    "1.5× the pool, rank every non-withdrawn initiative with a positive ask to meet the size rule. " +
    "The independence and affiliation rules still apply.",
    "- An initiative's ask is its goal less its donations and open pledges, " +
    "on-chain at the block that records your ballot, so it can change before then. If the " +
    "live pool or asks differ, recompute this capped minimum from poolUsd, asks and the " +
    "withdrawn initiatives in the current round state.",
    ...(m.pool && !m.pool.sold
      ? [
        `- The pool is ${m.pool.eth} ETH, sold for USD before ${sTier}'s first tally ` +
        `(${utc(m.schedule.firstTallyAt[0])}). Until then poolUsd is an estimate an admin ` +
        "sets, so the minimum above can move either way when it is sold: leave room.",
      ]
      : []),
    "- Where an initiative's ask is unknown, the ballot's size can't be checked here: say so to the " +
    "voter rather than estimating it.",
    "- The asks listed below are the chain's current ones: use them for the ballot-size " +
    "minimum, and leave room for them to shrink. An initiative already fully funded asks $0: " +
    "it still counts toward S-Tier independence and its full registered goal still counts " +
    "toward affiliation limits, but it adds nothing to the requested total.",
    `- ${sTier} needs at least 3 independent initiatives: choose three such that no pair shares ` +
    "any listed affiliation. RFPs have no affiliations, so each RFP counts as independent. " +
    "Additional related initiatives may be included if the affiliation limit below is kept.",
    `- In ${sTier}, the initiatives of one affiliation can hold at most half of the tier's ` +
    "total registered goals. Check each affiliation separately; an initiative with several affiliations " +
    "counts its full registered goal toward each. Exactly half is allowed. Donations and " +
    "pledges do not change this share. Every grant has at least one affiliation (one of its " +
    "own when it has no other), so a single grant can't hold more than half either; an RFP " +
    "has none.",
    ...(tierA
      ? [`- ${aTier} follows the same two independence and affiliation rules.`]
      : [`- ${aTier} has no independence minimum or affiliation limit in this round.`]),
    `- ${enforced} must not be empty. ${bTier} has no independence minimum or affiliation ` +
    "limit; the whole ballot must still meet the total-ask minimum.",
    "- A ballot that breaks a rule is invalid: it can't be sent. Adding initiatives or increasing " +
    "the pool later does not invalidate an earlier accepted ballot; a new revision must meet " +
    "the rules in force when it is recorded.",
    "",
  ];
  const bySlug = new Map(entries.map((e) => [e.slug, e]));
  const example = formatBallotText(
    Object.fromEntries(m.slugs.slice(0, 4).map((s, i) => [s, TIERS[Math.max(0, i - 1)]])),
    m.slugs,
  );
  const projects = m.slugs.map((slug, i) => {
    const p = m.projects[i];
    const e = bySlug.get(slug);
    const affiliations = p.groups.map((g) => m.groups[g]).join(", ") || "none";
    return `- ${slug} — ${e?.title ?? slug} · ${p.rfp ? "RFP" : "Grant"} · goal ${
      dollars(BigInt(p.goalUsd))
    } · asks ${
      asks?.[i] === undefined ? "unknown" : dollars(asks[i])
    } · affiliations: ${affiliations}${
      withdrawn?.has(slug) ? " · withdrawn: true" : ""
    } · [details](${e?.markdownUrl ?? `${origin}/initiative/${slug}.md`})`;
  });
  return [
    `# TheDAO vote: build your ballot, or donate to move it`,
    "",
    `> ${
      m.kind === "real" ? "TheDAO's vote" : "A test vote"
    } of the private voting badge holders on which initiatives TheDAO funds from a ${
      dollars(pool)
    } pool. Voting opens ${utc(m.opensAt)}; ${sTier} starts settling ${
      utc(m.schedule.firstTallyAt[0])
    }.`,
    "",
    "## Voting and revisions",
    "",
    "- Each voting badge is one equal voting unit. Only its current owner can authorize its " +
    "ballot; an owner with several badges can send a separate ballot for each.",
    `- Send a first valid ballot before ${sTier} actually settles. A badge that has not voted ` +
    "by then cannot join later, even if the later tiers are still open.",
    "- The latest accepted ballot for a badge replaces its earlier one. You can revise open " +
    "tiers, but cannot add, remove or move initiatives in a settled tier. A refused revision " +
    "leaves the previous accepted ballot counting.",
    "- Pasting a draft or signing it is not a counted vote: it must be recorded on-chain and " +
    "accepted. A settlement uses only blocks strictly before its cutoff; do not wait for the " +
    "last moment to send.",
    `- Before drafting, read [the current round state](${origin}/api${
      voteBase(voteEnvironment(m))
    }/round) for poolUsd, ` +
    "poolInitialized, registrationClosesAt, closed, and each tier's status. While poolInitialized is false, " +
    "registrationClosesAt is null and no tier settles; voting still waits for opensAt. API dollar amounts are decimal " +
    "strings in micro-USD (1,000,000 = $1). For a revision, ask the voter for the ballot that " +
    "currently counts and preserve its settled tiers. Re-read this feed if initiatives were added.",
    "",
    "## Schedule and quiet ending",
    "",
    ...TIERS.map((tier, i) =>
      `- ${tierName(tier)} starts settling ${utc(m.schedule.firstTallyAt[i])}; ` +
      `latest possible settlement ${utc(windowEnds(m.schedule, i).at(-1)!)}.`
    ),
    `- Each tier has at most ${m.schedule.maxWindows} settling windows. The first lasts ` +
    `${m.schedule.initialWindow} seconds; window k lasts floor(initialWindow / 2^(k - 1)) ` +
    "seconds, counting k from 1.",
    "- A tier settles at the end of a window if its funded set stayed unchanged throughout " +
    "that window. If it changes, even if the change later reverses, another shorter window " +
    "follows when this one ends, unless this was the final window. " +
    "Only the current tier's funded set matters, not changes to lower tiers or who pays. " +
    "The final window settles the tier whatever happens.",
    "- Who a settled tier chose and its badge charges stay fixed. TheDAO pays each what " +
    "donations and pledges leave missing to its goal. Live results for open tiers are " +
    `provisional; the round closes when ${bTier} settles, which can be earlier than its ` +
    "latest possible settlement above.",
    "",
    ...(settings === undefined ? [] : ballotEntrySection(
      m,
      origin,
      settings,
      now ?? live?.state.head.timestamp ?? null,
      entries.some((x) => x.type === "raise"),
    )),
    ...tallySection(origin),
    "## Ballot rules",
    "",
    ...(m.ballotRules ? rules() : ["This round has no ballot rules.", ""]),
    "## Ballot format",
    "",
    `YAML with one key per tier, \`${sTier}\`, \`${aTier}\` and \`${bTier}\`, each a list of ` +
    "initiative slugs from the list below; an empty tier is `[]`. No voter id, no names, no " +
    "costs. Use only the exact initiative slugs below and list each initiative at most once. " +
    "A tier must contain a pick before any later tier can be used: B-Tier requires both S-Tier and A-Tier. " +
    "If an earlier tier settled empty on this ballot, later tiers cannot be added in this round. " +
    "Anything not listed is unranked. The voter pastes it into the ballot page. Syntax " +
    "example only; it may not meet the ballot rules or reflect the voter's priorities:",
    "",
    "```yaml",
    example,
    "```",
    "",
    "## Initiatives",
    "",
    ...(withdrawn === null
      ? [
        "Which initiatives an admin withdrew from the vote couldn't be read right now: none is " +
        "marked below, but some may be. Re-read this feed in a minute.",
        "",
      ]
      : withdrawn.size
      ? [
        "An initiative marked withdrawn: true was withdrawn by an admin: it is not a candidate and " +
        "asks $0 toward the total. Leave it unranked; if the ballot that counts has it in a " +
        "settled tier, keep it there as it is.",
        "",
      ]
      : []),
    ...projects,
    "",
    ...(live === undefined ? [] : donationsSection(m, entries, origin, live, withdrawn)),
    "## What to do",
    "",
    ...(live === undefined ? [] : [
      "For a question about donating or pledging, answer from the donations section above " +
      "with its figures and their caveats; never promise a tier. Otherwise, to draft a ballot:",
      "",
    ]),
    "Ask the voter for their star ratings or their priorities: you can't see them. Then " +
    "write the vote in the YAML format above, all three tiers, in a ```yaml code block.",
    ...(m.ballotRules
      ? [
        "Before returning it, check the total asks against the smaller of 1.5× the live pool " +
        "(rounded up to one micro-USD) and all non-withdrawn initiatives' current asks, " +
        `name three pairwise-independent initiatives in each of ${enforced}, and check every ` +
        "affiliation's share of each enforced tier's registered goals is at most 50%. If the voter's " +
        "choices cannot satisfy the rules, explain what is missing and ask which initiatives " +
        "they want to add; do not invent preferences or return an invalid ballot.",
      ]
      : []),
    "",
  ].join("\n");
}
