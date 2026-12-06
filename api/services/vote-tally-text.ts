/** How the tally works, for /vote/llms.txt and the support bot: the steps of
 * shared/vote/stage.ts and chain.ts in words, a worked example (tested against
 * `chainTally`, api/tests/vote-tally-text.test.ts), the sources, where each open
 * initiative stands against its ask now, and the code itself (/vote/tally.txt). */
import { type Tier, tierName, TIERS } from "../../shared/vote/ballot.ts";
import type { ChainInputs } from "../../shared/vote/chain.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";

/** Dollars from micro-USD, to the nearest cent, cents only when there are any. */
export function dollars(micro: bigint): string {
  const cents = (micro + 5_000n) / 10_000n;
  const rest = cents % 100n;
  return `$${(cents / 100n).toLocaleString("en-US")}${
    rest ? `.${rest.toString().padStart(2, "0")}` : ""
  }`;
}

const REPO = "https://github.com/BlossomLabs/thedao-initiatives/blob/main";

/** "## How the tally works": the algorithm, what follows from it, a worked example and
 * where to check it. */
export function tallySection(origin: string): string[] {
  const [s, a, b] = TIERS.map(tierName);
  return [
    "## How the tally works",
    "",
    "The tally is PB-EAR, expanding approvals with equal budgets (Aziz and Lee). It runs once " +
    `for each tier, in order: ${s}, then ${a}, then ${b}. [Its code](${origin}/vote/tally.txt) ` +
    "is what the vote results use.",
    "",
    `1. Budgets. The pool is split equally among every badge that voted before ${s} settled: ` +
    "that is each badge's budget for the whole round.",
    `2. Approvals. A badge approves the initiatives it placed. ${s}'s tally counts only ${s} ` +
    `picks; ${a}'s tally adds ${a} picks; ${b}'s adds ${b} picks. Inside one tally, ranks ` +
    "open one at a time from 1, and a badge's next tier opens at rank 1 + the number of its " +
    `picks in earlier tiers: a badge with a short ${s} has its ${a} picks counted before a ` +
    "badge with a long one.",
    "3. Support. An initiative's support is the sum of what its approving badges have left " +
    "of their budgets.",
    "4. Pick. Among the initiatives not yet funded whose ask fits in what is left of the " +
    "pool, take the one with the most support, if its support is at least its ask; on equal " +
    "support the smaller ask goes first. If none qualifies, the next rank opens. When the " +
    "tier's last rank is open and none qualifies, that tier's tally ends.",
    "5. Pay. The winner is funded at its full ask, never part of it. Its approving badges pay " +
    "the ask between them in proportion to what each has left, so everything else they " +
    "approve loses support. Then back to step 4.",
    "6. Settle. When a tier settles, what it funded and what each badge paid are final; the " +
    "next tier's tally starts from the budgets left. An initiative an earlier tier did not " +
    "fund stays a candidate in the later ones, still with its earlier-tier backers' support.",
    "7. Budget no tally spends returns to TheDAO. An initiative asking $0 (covered by " +
    "donations and pledges) or withdrawn is not a candidate.",
    "",
    "What follows from it:",
    "",
    "- The order is set by support: how many badges back an initiative and how much they " +
    "have left. Not by a single ranking, and not by where one ballot puts it.",
    "- Placing several initiatives in one tier does not split your budget evenly between " +
    "them. You pay only toward the ones funded, in the order the tally funds them.",
    "- An initiative whose backers can't cover its whole ask gets nothing, however many " +
    "ballots rank it. A donation or pledge lowers its ask, so less support is enough.",
    `- Put what TheDAO must fund in ${s}, then ${a} (should fund), then ${b} (nice to have). ` +
    "Anything you leave unranked gets nothing from you. Put every initiative you'd be glad to " +
    `see funded in ${b}: it only takes money once ${s} and ${a} are done. ${b} may fund ` +
    "nothing if the pool runs out.",
    "",
    "### Worked example",
    "",
    "Ballot rules aside: a $300 pool and three badges, so each has $100. Four initiatives " +
    "ask Alpha $150, Beta $120, Gamma $40 and Delta $90.",
    "",
    `- Ana: ${s} Alpha and Beta; ${a} Gamma.`,
    `- Ben: ${s} Alpha; ${a} Gamma.`,
    `- Cy: ${s} Beta; ${a} Delta.`,
    "",
    `${s}'s tally: Alpha and Beta both have $200 of support (two badges with $100 each). ` +
    "Equal support, so Beta, the smaller ask, goes first: Ana and Cy pay $60 each and have " +
    "$40 left. Alpha's support drops to $140 (Ana's $40 and Ben's $100), short of its $150 " +
    `ask, so ${s} funds Beta only.`,
    "",
    `${a}'s tally: Alpha is still a candidate, still short. Rank 2 opens Ben's and Cy's ` +
    `${a} picks (one ${s} pick each); Ana's opens at rank 3 (two ${s} picks). Gamma has ` +
    "Ben's $100, so it is funded and Ben pays the whole $40. Delta has only Cy's $40 against " +
    `$90: not funded. Ana's Gamma opens next, but Gamma is already funded. ${a} funds Gamma.`,
    "",
    `${b}'s tally: there are no ${b} picks and nothing else qualifies. Ana's $40, Ben's $60 ` +
    "and Cy's $40 return to TheDAO. Alpha, which two badges put first, gets nothing: after " +
    "Beta its backers couldn't cover its whole ask.",
    "",
    "### Sources",
    "",
    `- [The tally's code](${origin}/vote/tally.txt), as this site runs it: shared/vote/stage.ts ` +
    "and shared/vote/chain.ts.",
    `- [Voting rules](${REPO}/vote/docs/quiet-ending-rules.md) and ` +
    `[mechanism overview](${REPO}/vote/docs/quiet-ending.md): ballots, burns, windows, ` +
    "tally events and asks.",
    `- [Python reference](${REPO}/vote/reference/quiet_ending.py) the code is checked against, ` +
    `and the [PB-EAR papers](${REPO}/vote/docs/papers).`,
    "- Anyone can replay the round from the chain: `deno task vote:replay --rpc <archive RPC " +
    "URL> --environment production` in the repository.",
    "",
  ];
}

/** "### Support now": the open tiers' tally if they settled now, in the order it funds,
 * and each open candidate it doesn't fund against its ask. */
export function supportNow(
  m: VoteManifest,
  st: {
    share: bigint;
    firstOpen: number;
    liveInputs: ChainInputs | null;
    live: {
      order: number[];
      awards: Map<number, bigint>;
      tiers: Map<number, Tier>;
      shares: Map<number, Map<string, bigint>>;
    };
  },
  stamp: string,
): string[] {
  const inp = st.liveInputs;
  if (!inp) return [];
  const { live } = st;
  const out = [
    `### Support now (${stamp})`,
    "",
    `Each badge's budget: ${dollars(st.share)}. "If the open tiers settled now", from ` +
    `${tierName(TIERS[st.firstOpen])} on, in the order the tally funds them. Ballots, ` +
    "donations, pledges and prices can change any of it before a tier settles.",
    "",
  ];
  const funded = new Set(live.order);
  const left = inp.voters.map((_, i) => inp.weights[i]);
  const paidBy = new Map<number, number>();
  const index = new Map(inp.voters.map((t, i) => [t, i]));
  for (const c of live.order) {
    const paid = live.shares.get(c);
    paidBy.set(c, paid ? [...paid.values()].filter((d) => d > 0n).length : 0);
    for (const [t, d] of paid ?? []) {
      const i = index.get(t);
      if (i !== undefined) left[i] -= d;
    }
  }
  let room = inp.poolUsd - inp.spent;
  live.order.forEach((c, k) => {
    room -= live.awards.get(c) ?? 0n;
    out.push(
      `${k + 1}. ${m.slugs[c]}: funded in ${tierName(live.tiers.get(c)!)}, ${
        dollars(live.awards.get(c) ?? 0n)
      } from ${paidBy.get(c)} badge${paidBy.get(c) === 1 ? "" : "s"}.`,
    );
  });
  if (!live.order.length) out.push("Nothing would be funded.");
  out.push("", `Left in the pool after that: ${dollars(room > 0n ? room : 0n)}.`, "");
  const open = [...Array(inp.m).keys()].filter((c) =>
    !funded.has(c) && !inp.done.has(c) && !inp.withdrawn.has(c) && inp.costs[c] > 0n
  );
  if (open.length) {
    out.push(
      "Not funded, with the badges that rank it and what they have left after paying for " +
        "the above:",
      "",
    );
    for (const c of open) {
      const backers = inp.voters.map((_, i) => i).filter((i) => inp.ranks[i][c] <= inp.m);
      const support = backers.reduce((sum, i) => sum + left[i], 0n);
      const ask = inp.costs[c];
      const why = backers.length === 0
        ? "no badge ranks it"
        : support < ask
        ? `short by ${ask - support < 5_000n ? "less than $0.01" : dollars(ask - support)}`
        : `its ask is more than the ${dollars(room > 0n ? room : 0n)} left in the pool`;
      out.push(
        `- ${m.slugs[c]}: asks ${dollars(ask)}; ${backers.length} badge${
          backers.length === 1 ? " ranks" : "s rank"
        } it with ${dollars(support)} left: ${why}.`,
      );
    }
    out.push("");
  }
  return out;
}

const TALLY_FILES = ["stage.ts", "chain.ts"];
let code: Promise<string> | undefined;

/** /vote/tally.txt: the tally's source as deployed, read once. */
export function tallyCode(origin: string): Promise<string> {
  code ??= Promise.all(
    TALLY_FILES.map(async (f) =>
      `## shared/vote/${f}\n\n\`\`\`ts\n${await Deno.readTextFile(
        new URL(`../../shared/vote/${f}`, import.meta.url),
      )}\`\`\``
    ),
  ).then((parts) => parts.join("\n\n")).catch((error) => {
    code = undefined;
    throw error;
  });
  return code.then((body) =>
    [
      "# TheDAO vote: the tally's code",
      "",
      "> The tally the vote results run, as deployed: one PB-EAR stage per tier " +
      "(`stageTally`), chained so each tier pays from what the ones before left " +
      `(\`chainTally\`). Amounts are micro-USD (1,000,000 = $1). How it works in words, the ` +
      `rules and the live result: ${origin}/vote/llms.txt`,
      "",
      "Read it to explain how the tally decides. Don't run it in your head on real numbers: " +
      `take amounts and results from ${origin}/vote/llms.txt.`,
      "",
      body,
      "",
    ].join("\n")
  );
}
