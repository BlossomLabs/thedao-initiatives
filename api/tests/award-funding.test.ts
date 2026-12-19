/** TheDAO funds what its closed vote chose up to the goal (services/award-funding.ts). */
import { assertEquals, assertRejects } from "@std/assert";
import { type Harness, harness, j } from "./app-helpers.ts";
import { approved, OTHER_SAFE, production, putRound } from "./ballot-helpers.ts";
import { DAO_PAYER, MIN_CONFIRMATIONS, TOKENS } from "../config.ts";
import { addressTopic } from "../chain/address.ts";
import { SAFE_RECEIVED_TOPIC, TRANSFER_TOPIC } from "../chain/verify.ts";
import { syncBackers } from "../services/content.ts";
import { stageDataset } from "../db/dataset.ts";
import type { FundingSummary } from "../services/funding.ts";
import { mergeBalances } from "../services/funding.ts";
import {
  AWARD_STATE_KEY,
  type AwardState,
  fundToGoal,
  recordGap,
  recordPledgeChange,
  type ToGoalInput,
  trackDaoPayments,
} from "../services/award-funding.ts";
import { storeFinalAwards } from "../services/vote-final-awards.ts";
import type { VoteRound } from "../services/vote-chain.ts";

const base: ToGoalInput = {
  goal: 60_000,
  pledged: 25_000,
  donated: 0,
  live: true,
  ledger: 0,
  payments: [],
};
const of = (over: Partial<ToGoalInput>) => {
  const { amount, missing, raised, paid, extra } = fundToGoal({ ...base, ...over });
  return { amount, missing, raised, paid, extra };
};

Deno.test("to goal: ETH sold lower, later donations and later pledges move TheDAO's amount", () => {
  assertEquals(of({}), { amount: 35_000, missing: 0, raised: 25_000, paid: false, extra: 0 });
  // $1,000 at settlement, sold for $900.
  assertEquals(of({ donated: 900, ledger: 1_000 }).amount, 34_100);
  assertEquals(of({ donated: 5_000, ledger: 5_000 }).amount, 30_000);
  assertEquals(of({ pledged: 30_000 }).amount, 30_000);
});

Deno.test("to goal: a cancelled pledge leaves a gap, which new money fills first", () => {
  const gap = { usd: 20_000, money: 5_000 };
  assertEquals(of({ pledged: 5_000, gap }), {
    amount: 35_000,
    missing: 20_000,
    raised: 5_000,
    paid: false,
    extra: 0,
  });
  const some = of({ pledged: 5_000, donated: 15_000, ledger: 15_000, gap });
  assertEquals([some.amount, some.missing], [35_000, 5_000]);
  const more = of({ pledged: 5_000, donated: 22_000, ledger: 22_000, gap });
  assertEquals([more.amount, more.missing], [33_000, 0]);
});

Deno.test("to goal: donations above the goal are TheDAO's, and nothing shows above it", () => {
  assertEquals(of({ donated: 40_000, ledger: 40_000 }), {
    amount: 0,
    missing: 0,
    raised: 60_000,
    paid: false,
    extra: 5_000,
  });
});

Deno.test("to goal: a test transfer isn't the payment, the whole of it is", () => {
  const test = fundToGoal({
    ...base,
    donated: 1,
    ledger: 1,
    payments: [{ usd: 1, at: 5, held: true }],
  });
  assertEquals([test.amount, test.paid, test.settles], [35_000, false, false]);
  // In ETH, worth 0.5% less than the amount when it arrived.
  const payments = [{ usd: 34_825, at: 5, held: true }];
  const x = fundToGoal({ ...base, donated: 34_825, ledger: 34_825, payments });
  assertEquals([x.amount, x.settles, x.extra], [35_000, true, 0]);
  // Paid: the ETH then falls, and neither number moves.
  const paid = { donated: 0, ledger: 0, at: 6 };
  assertEquals(of({ donated: 20_000, ledger: 34_825, payments, paid }), {
    amount: 35_000,
    missing: 0,
    raised: 25_000,
    paid: true,
    extra: 0,
  });
});

Deno.test("to goal: a balance read before the payment never settles it", () => {
  const x = fundToGoal({
    ...base,
    donated: 0,
    ledger: 35_000,
    payments: [{ usd: 35_000, at: 5, held: false }],
  });
  assertEquals([x.amount, x.settles], [35_000, false]);
});

Deno.test("to goal: after TheDAO paid, a donation lowers its amount and is owed back", () => {
  const after: Partial<ToGoalInput> = {
    donated: 40_000,
    ledger: 40_000,
    payments: [{ usd: 35_000, at: 5, held: true }],
    paid: { donated: 0, ledger: 0, at: 6 },
  };
  assertEquals(of(after), {
    amount: 30_000,
    missing: 0,
    raised: 30_000,
    paid: true,
    extra: 5_000,
  });
  // Sent back: nothing else moves.
  assertEquals(of({ ...after, donated: 35_000, returned: 5_000 }), {
    amount: 30_000,
    missing: 0,
    raised: 30_000,
    paid: true,
    extra: 0,
  });
});

Deno.test("balances: an unchanged balance keeps its value, and says when it was read again", () => {
  const view = { usd: 5, holdings: [], at: 100 };
  const x = mergeBalances(null, view, { at: 900, ttlSecs: 180 });
  assertEquals([x?.value?.at, x?.readAt], [100, 900]);
});

async function setup() {
  const h = await harness({ env: { RATE_LIMIT_MODE: "off" } });
  const x = await approved(h);
  const safe = (await x.row()).safeAddress;
  const m = production([OTHER_SAFE, safe], {
    slugs: ["other", x.slug],
    // Over: its pledges change without a signature.
    closesAt: 1_700_000_000,
  });
  await putRound(h, m);
  h.deps.vote = { manifest: m } as unknown as VoteRound;
  await h.db.meta.set("vote_settings", { show: true, floorPct: 25, capUsd: 200_000 });
  for (const p of await h.db.pledges.list(x.id)) await h.db.pledges.remove(x.id, p.id);
  const pledge = (usd: number) =>
    h.db.pledges.add(x.id, {
      company: `Backer ${usd}`,
      amountUsd: usd,
      status: "pledged",
      note: "",
      url: "",
      logoCid: "",
    });
  const a = await pledge(10_000);
  const b = await pledge(5_000);
  await storeFinalAwards(h.deps.db.kv, m, { [x.slug]: { tier: "S", micro: "9000000000" } });
  type Got = {
    summary: FundingSummary;
    voteAward?: { tier: string; micro: string; missing?: number; paid?: true };
    funded?: boolean;
    extraUsd?: number;
    donations: unknown;
  };
  const page = async () => {
    h.clock.now += 400;
    return await j(await h.req(`/api/initiatives/${x.slug}`)) as Got;
  };
  return { h, x, m, safe, a, b, page };
}
const usdc = (h: Harness, safe: string, usd: number) =>
  h.script.tokenBalances[`USDC:${safe.toLowerCase()}`] = BigInt(usd) * 1_000_000n;
const give = (h: Harness, id: string, usd: number, donor: string, n: number) =>
  h.db.donations.record(
    id,
    "0x" + String(n).padStart(64, "0"),
    {
      ok: true,
      found: true,
      pending: false,
      tokenSymbol: "USDC",
      tokenAddress: TOKENS.USDC[0],
      amountRaw: String(usd * 1_000_000),
      amountUsd: usd,
      donor,
      detail: "",
    } as Parameters<typeof h.db.donations.record>[2],
  );

Deno.test("the page, the board, the admin table and the feed show the same amount", async () => {
  const { h, x, page } = await setup();
  try {
    // Goal $25,000 less $15,000 pledged, whatever the vote settled on.
    const p = await page();
    assertEquals(p.voteAward, { tier: "S", micro: "10000000000" });
    assertEquals(p.extraUsd, undefined);
    const board = await j(await h.req("/api/board")) as {
      cards: Awaited<ReturnType<typeof page>>[];
    };
    assertEquals(board.cards[0].voteAward, p.voteAward);
    const table = await j(await h.req("/api/admin/initiatives", { token: x.admin })) as {
      rows: Awaited<ReturnType<typeof page>>[];
    };
    assertEquals([table.rows[0].voteAward, table.rows[0].extraUsd], [p.voteAward, 0]);
    const feed = await j(await h.req("/api/initiatives.json")) as {
      initiatives: { fromVote: unknown; status: string }[];
    };
    assertEquals(feed.initiatives[0].fromVote, { tier: "S", usd: 10_000 });
    assertEquals(feed.initiatives[0].status, "funded");
  } finally {
    h.close();
  }
});

Deno.test("cancelling a pledge opens a gap once, however often it is applied", async () => {
  const { h, x, b, page } = await setup();
  try {
    // A request that died between keeping the gap and the change, then sent again.
    await recordPledgeChange(h.deps, x.id, b.id, null);
    assertEquals((await page()).voteAward?.missing, undefined);
    const res = await h.req(`/api/admin/initiatives/${x.id}/pledges/${b.id}`, {
      method: "PATCH",
      token: x.admin,
      json: { status: "withdrawn" },
    });
    assertEquals(res.status, 200, await res.clone().text());
    await recordPledgeChange(h.deps, x.id, b.id, null);
    const p = await page();
    assertEquals(p.voteAward, { tier: "S", micro: "10000000000", missing: 5_000 });
    const feed = await j(await h.req("/api/initiatives.json")) as {
      initiatives: { status: string }[];
    };
    assertEquals(feed.initiatives[0].status, "open");
  } finally {
    h.close();
  }
});

Deno.test("a pledge marked received is no gap: its donation counts once", async () => {
  const { h, x, b, safe, page } = await setup();
  try {
    usdc(h, safe, 5_000);
    await give(h, x.id, 5_000, OTHER_SAFE, 1);
    await h.deps.funding.refreshMany([safe]);
    assertEquals((await page()).voteAward?.micro, "5000000000");
    await h.req(`/api/admin/initiatives/${x.id}/pledges/${b.id}`, {
      method: "PATCH",
      token: x.admin,
      json: { status: "received" },
    });
    assertEquals((await page()).voteAward, { tier: "S", micro: "10000000000" });
  } finally {
    h.close();
  }
});

Deno.test("TheDAO's payment is frozen once it covers the amount, and returns lower the extra", async () => {
  const { h, x, safe, page } = await setup();
  try {
    h.script.head = 20_000_000;
    usdc(h, safe, 10_000);
    await give(h, x.id, 10_000, DAO_PAYER, 2);
    h.clock.now += 400;
    await h.deps.funding.refreshMany([safe]);
    const track = async () => {
      const row = await x.row();
      const summary = await h.deps.funding.summary(row);
      return await trackDaoPayments(h.deps, [{ initiative: row, summary }]);
    };
    assertEquals(await track(), true);
    let p = await page();
    assertEquals(p.voteAward, { tier: "S", micro: "10000000000", paid: true });
    assertEquals([p.summary.donated, p.donations], [0, []]);
    assertEquals("dao" in p.summary, false);

    // $3,000 more from someone else: TheDAO is owed it back.
    usdc(h, safe, 13_000);
    await give(h, x.id, 3_000, OTHER_SAFE, 3);
    const admin = async () =>
      await j(await h.req(`/api/admin/initiatives/${x.id}`, { token: x.admin })) as typeof p;
    p = await admin();
    assertEquals([p.voteAward?.micro, p.voteAward?.paid, p.extraUsd], ["7000000000", true, 3_000]);

    // Sent back, $2,000 in USDC and some ETH.
    const at = "0x" + (20_000_010).toString(16);
    const word = (n: bigint) => "0x" + n.toString(16).padStart(64, "0");
    h.script.logs.push({
      address: TOKENS.USDC[0].toLowerCase(),
      topics: [TRANSFER_TOPIC, addressTopic(safe), addressTopic(DAO_PAYER)],
      data: word(2_000_000_000n),
      blockNumber: at,
      transactionHash: "0x" + "a".repeat(64),
    }, {
      address: DAO_PAYER.toLowerCase(),
      topics: [SAFE_RECEIVED_TOPIC, addressTopic(safe)],
      data: word(10n ** 17n),
      blockNumber: at,
      transactionHash: "0x" + "b".repeat(64),
    });
    h.script.head = 20_000_010 + MIN_CONFIRMATIONS;
    await track();
    const state = await h.db.meta.get<AwardState>(AWARD_STATE_KEY);
    const back = 2_000 + h.script.ethUsd * 0.1;
    assertEquals(state?.returns?.rows.map((r) => r.usd), [2_000, h.script.ethUsd * 0.1]);
    assertEquals((await admin()).extraUsd, Math.round((3_000 - back) * 100) / 100);
  } finally {
    h.close();
  }
});

Deno.test("one the vote didn't choose keeps TheDAO's money as a donation, without its detail", async () => {
  const { h, x, m, safe, page } = await setup();
  try {
    h.deps.vote = {
      manifest: { ...m, contract: `0x${"56".repeat(20)}` },
    } as unknown as VoteRound;
    await putRound(h, { ...m, contract: `0x${"56".repeat(20)}` });
    usdc(h, safe, 2_000);
    await give(h, x.id, 2_000, DAO_PAYER, 4);
    await h.deps.funding.refreshMany([safe]);
    const p = await page();
    assertEquals([p.voteAward, p.summary.donated], [undefined, 2_000]);
    const board = await j(await h.req("/api/board")) as { cards: typeof p[] };
    assertEquals(["dao" in p.summary, "dao" in board.cards[0].summary], [false, false]);
  } finally {
    h.close();
  }
});

Deno.test("a pledge the content sync lowers opens a gap too, inside its batch", async () => {
  const { h, x, m, page } = await setup();
  try {
    await stageDataset(
      h.db.kv,
      () =>
        syncBackers(
          h.db,
          x.id,
          [{ org: "Backer 5000", amountUsd: 2_000, url: "" }] as Parameters<typeof syncBackers>[2],
          undefined,
          m,
        ),
      [],
      h.db.now,
    );
    assertEquals((await page()).voteAward, { tier: "S", micro: "10000000000", missing: 3_000 });
  } finally {
    h.close();
  }
});

Deno.test("with the vote's awards unread, a pledge isn't changed without its gap", async () => {
  const { h, x, m, b } = await setup();
  try {
    // Another isolate: nothing kept in memory, and its read fails.
    const kv = new Proxy(h.db.kv, {
      get: (t, k) =>
        k === "get"
          ? () => Promise.reject(new Error("kv down"))
          : Reflect.get(t, k).bind?.(t) ?? Reflect.get(t, k),
    });
    await assertRejects(
      () => recordGap({ ...h.db, kv }, m, x.id, b.id, null),
      Error,
      "kv down",
    );
  } finally {
    h.close();
  }
});

Deno.test("the returns found stay when the kept state can't be read", async () => {
  const { h, x, safe } = await setup();
  try {
    h.script.head = 20_000_000;
    usdc(h, safe, 10_000);
    await give(h, x.id, 10_000, DAO_PAYER, 5);
    h.clock.now += 400;
    await h.deps.funding.refreshMany([safe]);
    const returns = { cursor: 19_000_000, rows: [{ id: "a:1", safe: safe.toLowerCase(), usd: 7 }] };
    await h.db.meta.set(AWARD_STATE_KEY, { returns });
    const row = await x.row();
    const cards = [{ initiative: row, summary: await h.deps.funding.summary(row) }];
    const down = () => Promise.reject(new Error("kv down"));
    const meta = { ...h.db.meta, get: down, getPublic: down } as typeof h.db.meta;
    await assertRejects(
      () => trackDaoPayments({ ...h.deps, db: { ...h.db, meta } }, cards),
      Error,
      "kv down",
    );
    assertEquals((await h.db.meta.get<AwardState>(AWARD_STATE_KEY))?.returns, returns);
    await trackDaoPayments(h.deps, cards);
    const kept = await h.db.meta.get<AwardState>(AWARD_STATE_KEY);
    assertEquals(kept?.returns?.rows, returns.rows);
    assertEquals(kept!.returns!.cursor > returns.cursor, true);
  } finally {
    h.close();
  }
});
