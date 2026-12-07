/** GET /api/vote/changes with `all` and `slug`: the quiet money entries and one initiative's
 * history. */
import { assertEquals } from "@std/assert";
import type { Hex } from "viem";
import type { Tier } from "../../shared/vote/ballot.ts";
import type { Picture } from "../../shared/vote/checkpoint.ts";
import { NO_ROUND, type VoteManifest } from "../../shared/vote/manifest.ts";
import { changeLog, type Entry } from "../services/vote-change-log.ts";
import type { LoggedCause } from "../services/vote-changes.ts";
import type { VoteRound } from "../services/vote-chain.ts";
import { harness, j } from "./app-helpers.ts";
import { voteRequestPath } from "./vote-path.ts";

const m: VoteManifest = {
  ...NO_ROUND,
  contract: "0xAbCdEf0000000000000000000000000000000001",
  slugs: ["foo", "bar", "baz", "qux"],
};
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const pic = (...of: [number, Tier, bigint][]): Picture =>
  new Map(of.map(([p, tier, award]) => [p, { tier, award }]));
const ballot: LoggedCause = { kind: "ballot", tokenId: "7", first: true };
const pledge: LoggedCause = {
  kind: "pledge",
  project: 1,
  usd: 25_000_000_000n,
  from: 10_000_000_000n,
  name: "Ethereum Foundation",
};
const price: LoggedCause = {
  kind: "price",
  prices: [{ currency: 0, symbol: "ETH", from: 3_000_000_000n, to: 2_900_000_000n }],
  asks: [{ project: 3, from: 1n, to: 2n }],
  settling: false,
};
const entry = (moment: number, causes: LoggedCause[], e: Partial<Entry> = {}): Entry => ({
  moment,
  at: moment - 1,
  block: { block: moment * 10, hash: hash(moment) },
  causes,
  moved: [],
  amounts: [],
  final: true,
  ...e,
});
const one = pic([0, "S", 5n]);
const two = pic([0, "S", 5n], [2, "A", 7n]);
const steps: [Entry, Picture][] = [
  [entry(1, [ballot], { moved: [{ project: 0, from: null, to: "S" }] }), one],
  [entry(2, [pledge]), one],
  [entry(3, [price]), one],
  [entry(4, [ballot], { moved: [{ project: 2, from: null, to: "A" }] }), two],
];

type Body = {
  changes: { moment: number; causes: { kind: string }[] }[];
  next: number | null;
};
const setup = async () => {
  const h = await harness();
  h.deps.vote = { manifest: m } as VoteRound;
  const log = changeLog(h.kv, m);
  for (const [e, p] of steps) await log.append(e, p, (await log.head()).token);
  const get = async (query: string) => {
    const res = await h.req(voteRequestPath(h.deps, "/api/vote/changes") + query);
    return { status: res.status, body: await j(res) as Body };
  };
  const moments = async (query: string) => {
    const { body } = await get(query);
    return [body.changes.map((c) => c.moment), body.next];
  };
  return { h, get, moments };
};

Deno.test("GET changes: quiet money entries only with all=true; a quiet price never", async () => {
  const { h, get, moments } = await setup();
  try {
    assertEquals(await moments(""), [[1, 4], null]);
    assertEquals(await moments("?all=false"), [[1, 4], null]);
    assertEquals(await moments("?all=true"), [[1, 2, 4], null]);
    const { body } = await get("?all=true");
    assertEquals(
      body.changes[1],
      {
        moment: 2,
        at: 1,
        block: { number: 20, hash: hash(2) },
        causes: [{
          kind: "pledge",
          slug: "bar",
          usd: "25000000000",
          from: "10000000000",
          name: "Ethereum Foundation",
        }],
        moved: [],
        amounts: [],
        final: true,
      } as unknown as Body["changes"][number],
    );
    // A page that a filter thins out still says where the next one starts.
    assertEquals(await moments("?limit=1"), [[1], 1]);
    assertEquals(await moments("?limit=1&after=1"), [[4], null]);
  } finally {
    h.close();
  }
});

Deno.test("GET changes: slug gives one initiative's entries; an unknown slug or bad all is refused", async () => {
  const { h, get, moments } = await setup();
  try {
    assertEquals(await moments("?slug=bar"), [[], null]);
    assertEquals(await moments("?slug=bar&all=true"), [[2], null]);
    assertEquals(await moments("?slug=baz"), [[4], null]);
    assertEquals(await moments("?slug=foo&all=true"), [[1], null]);
    assertEquals((await get("?slug=nope")).status, 404);
    assertEquals((await get("?all=yes")).status, 400);
  } finally {
    h.close();
  }
});
