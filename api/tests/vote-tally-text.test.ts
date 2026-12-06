/** How the tally works: the worked example is what `chainTally` does, the live
 * support lines, and the code feed. */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { encodeBallot, type Tier } from "../../shared/vote/ballot.ts";
import { type ChainInputs, chainTally } from "../../shared/vote/chain.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { effectiveRanks } from "../../vote/shared/ranks.ts";
import { dollars, supportNow, tallyCode, tallySection } from "../services/vote-tally-text.ts";
import { harness } from "./app-helpers.ts";

const usd = (n: number) => BigInt(n) * 1_000_000n;
const SLUGS = ["alpha", "beta", "gamma", "delta"];

/** The worked example's round: a $300 pool, three badges, four asks. */
function example(): ChainInputs {
  const ballots: Record<string, Partial<Record<string, Tier>>> = {
    ana: { alpha: "S", beta: "S", gamma: "A" },
    ben: { alpha: "S", gamma: "A" },
    cy: { beta: "S", delta: "A" },
  };
  const voters = Object.keys(ballots);
  const bytes = voters.map((v) => [...encodeBallot(SLUGS, ballots[v])]);
  return {
    m: 4,
    costs: [usd(150), usd(120), usd(40), usd(90)],
    voters,
    weights: voters.map(() => usd(100)),
    ranks: bytes.map((b) => effectiveRanks(b, 4)),
    ballots: bytes,
    poolUsd: usd(300),
    spent: 0n,
    done: new Set(),
    withdrawn: new Set(),
  };
}

const paid = (stage: { shares: Map<number, Map<string, bigint>> }, c: number) =>
  Object.fromEntries([...stage.shares.get(c)!].map(([t, d]) => [t, Number(d / 1_000_000n)]));

Deno.test("tally text: the worked example is what the tally does", () => {
  const [s, a, b] = chainTally(example(), 0);
  assertEquals(s.order, [1]); // S-Tier funds Beta only
  assertEquals(paid(s, 1), { ana: 60, cy: 60 });
  assertEquals(a.order, [2]); // A-Tier funds Gamma, Ben alone pays
  assertEquals(paid(a, 2), { ben: 40 });
  assertEquals(b.order, []); // Alpha and Delta never: $140 returns
  const text = tallySection("https://x.test").join("\n");
  assertStringIncludes(text, "Ana and Cy pay $60 each");
  assertStringIncludes(text, "A-Tier funds Gamma.");
  assertStringIncludes(text, "Ben pays the whole $40");
  assertStringIncludes(text, "Ana's $40, Ben's $60 and Cy's $40 return to TheDAO");
});

Deno.test("tally text: names the tiers in full and links the code and sources", () => {
  const text = tallySection("https://x.test").join("\n");
  assertStringIncludes(text, "[Its code](https://x.test/vote/tally.txt)");
  assertStringIncludes(text, "vote/docs/quiet-ending-rules.md");
  assertStringIncludes(text, "funded at its full ask, never part of it");
  assert(!/\b[SAB][- ]tier\b|\bS\/A\/B\b/.test(text), "tier names are written in full");
});

const m = { slugs: SLUGS } as VoteManifest;

Deno.test("tally text: support now explains who is funded and who falls short", () => {
  const inp = example();
  const [s, a] = chainTally(inp, 0);
  const shares = new Map([...s.shares, ...a.shares]);
  const awards = new Map(
    [...shares].map(([c, p]) => [c, [...p.values()].reduce((x, y) => x + y, 0n)]),
  );
  const text = supportNow(m, {
    share: usd(100),
    firstOpen: 0,
    liveInputs: inp,
    live: {
      order: [1, 2],
      awards,
      tiers: new Map<number, Tier>([[1, "S"], [2, "A"]]),
      shares: shares as never,
    },
  }, "2026-12-06 10:00 UTC").join("\n");
  assertStringIncludes(text, "Each badge's budget: $100.");
  assertStringIncludes(text, "1. beta: funded in S-Tier, $120 from 2 badges.");
  assertStringIncludes(text, "2. gamma: funded in A-Tier, $40 from 1 badge.");
  assertStringIncludes(text, "Left in the pool after that: $140.");
  assertStringIncludes(
    text,
    "- alpha: asks $150; 2 badges rank it with $100 left: short by $50.",
  );
  assertStringIncludes(text, "- delta: asks $90; 1 badge ranks it with $40 left: short by $50.");
});

Deno.test("tally text: no live inputs (closed), no support lines", () => {
  assertEquals(
    supportNow(m, {
      share: 0n,
      firstOpen: 3,
      liveInputs: null,
      live: { order: [], awards: new Map(), tiers: new Map(), shares: new Map() },
    }, "x"),
    [],
  );
});

Deno.test("tally text: /vote/tally.txt serves the deployed tally's code", async () => {
  const body = await tallyCode("https://x.test");
  assertStringIncludes(body, "## shared/vote/stage.ts");
  assertStringIncludes(body, "export function stageTally(");
  assertStringIncludes(body, "export function chainTally(");
  const h = await harness();
  const res = await h.req("/vote/tally.txt");
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Content-Type"), "text/plain; charset=utf-8");
  assertStringIncludes(await res.text(), "export function stageTally(");
  h.close();
});

Deno.test("tally text: amounts round to the cent", () => {
  assertEquals(dollars(4_638_888_888n), "$4,638.89");
  assertEquals(dollars(19_506_257_157n), "$19,506.26");
  assertEquals(dollars(120_000_000n), "$120");
  assertEquals(dollars(1_004_999n), "$1");
  assertEquals(dollars(1_005_000n), "$1.01");
});
