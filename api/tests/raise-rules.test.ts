/** Money and the vote for a raise: when it takes pledges and donations, what a request past its
 * maximum says, and that no vote ever has it. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { ADMIN, type Harness, harness, j, PLAIN } from "./app-helpers.ts";
import { insertRaise, RAISE } from "./raise-fixture.ts";
import { transferLog } from "./helpers.ts";
import { fakeChain, NOW, roundOf } from "./pledge-chain.ts";
import { production, putRound } from "./ballot-helpers.ts";
import { CHAIN_ID, REVIEW_BADGE_CONTRACT, TOKENS } from "../config.ts";
import { publishedDonationTerms } from "../services/donation-terms.ts";
import { scanDonations } from "../services/donation-scan.ts";
import { refreshBoard } from "../services/board-job.ts";
import {
  AWARD_STATE_KEY,
  recordPledgeChange,
  trackDaoPayments,
} from "../services/award-funding.ts";
import { storeFinalAwards } from "../services/vote-final-awards.ts";
import { buildBriefs, writeBrief } from "../services/vote-briefs.ts";
import { AiError } from "../services/ai.ts";
import type { Raise } from "../../shared/raise.ts";
import type { Initiative, Pledge } from "../db/types.ts";

const UPSTREAM = "https://support.example.test/inbox";
/** The raise's Safe; not the one its file proposes. */
const OWN_SAFE = "0x" + "7".repeat(40);
const TX = "0x" + "aa".repeat(32);
const LATE = "0x" + "bb".repeat(32);
const CLOSED = "This raise is closed.";
const final = (reached: boolean) => ({ at: 5, totalUsd: 1_100_000, reached });

async function setup(
  raise: Partial<Raise> = {},
  over: Partial<Initiative> = {},
  env: Record<string, string> = { BOARD_CACHE_SECS: "0" },
) {
  const h = await harness({
    env: { SUPPORT_URL: UPSTREAM, RATE_LIMIT_MODE: "off", ...env },
    fetch: () => new Response("ok"),
  });
  const row = await insertRaise(h, {
    status: "approved",
    approvedAt: h.clock.now,
    safeAddress: OWN_SAFE,
    ...over,
    raise: { ...RAISE, ...raise },
  });
  const version = [...await publishedDonationTerms()]
    .sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate))[0].id;
  let cookie = "";
  return {
    h,
    row,
    set: (raise: Partial<Raise>) =>
      h.db.initiatives.update(row.id, { raise: { ...RAISE, ...raise } }),
    pledge: (amountUsd: number, status: Pledge["status"] = "pledged") =>
      h.db.pledges.add(row.id, {
        company: "Harbour Bank",
        amountUsd,
        status,
        note: "",
        url: "",
        logoCid: "",
      }),
    ask: (over: Record<string, unknown> = {}) =>
      h.req("/api/support", {
        method: "POST",
        json: {
          category: "pledge",
          initiativeId: row.id,
          pledgeAmount: "250000",
          pledgeOrg: "Harbour Bank",
          email: "keeper@example.com",
          pledgeTelegram: "@keeper",
          pledgeContact: "No one",
          message: "For the lamps.",
          ...over,
        },
      }),
    /** The lines of the last request the relay got. */
    sent: () => String(JSON.parse(String(h.fetchLog.at(-1)!.init!.body)).message).split("\n"),
    async donate(over: Record<string, unknown> = {}) {
      const res = await h.req("/api/donate/accept", {
        method: "POST",
        headers: { cookie },
        json: {
          slug: row.slug,
          initiativeId: row.id,
          recipient: OWN_SAFE,
          chainId: CHAIN_ID,
          agreed: true,
          version,
          method: "wallet",
          wallet: { address: PLAIN, token: TOKENS.USDC[0], amountRaw: "25000000" },
          ...over,
        },
      });
      cookie = res.headers.get("set-cookie")?.split(";")[0] ?? cookie;
      return res;
    },
    confirm: (over: Record<string, unknown> = {}) =>
      h.req("/api/donate/confirm", {
        method: "POST",
        headers: { cookie },
        json: { slug: row.slug, initiativeId: row.id, txHash: TX, ...over },
      }),
    stored: async () => (await h.db.initiatives.get(row.id))!,
  };
}

/** `tx` sends the raise's Safe $25 in USDC, in `block`. */
function pays(h: Harness, tx: string, block: number) {
  const log = transferLog(TOKENS.USDC[0], PLAIN, OWN_SAFE, 25_000_000n);
  const blockNumber = "0x" + block.toString(16);
  h.script.head = block + 5;
  h.script.receipts[tx] = { status: "0x1", blockNumber, logs: [log] };
  h.script.txs[tx] = { to: TOKENS.USDC[0], from: PLAIN, value: "0x0" };
  h.script.logs.push({ ...log, blockNumber, transactionHash: tx });
}

const answer = async (res: Response) => [res.status, (await j(res)).error];

Deno.test("a raise takes pledge requests and donations only while it is open", async () => {
  const t = await setup();
  try {
    const { h } = t;
    const takes = async (yes: boolean, name: string) => {
      const before = h.fetchLog.length;
      for (const send of [t.ask, t.donate]) {
        const res = await send();
        if (yes) assertEquals(res.status, 200, `${name}: ${await res.text()}`);
        else assertEquals(await answer(res), [409, CLOSED], name);
      }
      assertEquals(h.fetchLog.length - before, yes ? 1 : 0, name);
    };
    await takes(true, "open");
    await t.set({ minimumReachedAt: 1, topMark: 0 });
    await takes(true, "reached");
    const big = await t.pledge(9_000_000);
    await takes(false, "full");
    await h.db.pledges.setStatus(t.row.id, big.id, "withdrawn");
    await takes(true, "back under its maximum");
    await t.set({ minimumReachedAt: 1, topMark: 0, final: final(true) });
    await takes(false, "closed");
    await t.set({ final: final(false) });
    await takes(false, "missed");
    await t.set({});
    h.clock.now = RAISE.closesAt - 1;
    await takes(true, "a second to go");
    h.clock.now = RAISE.closesAt;
    await takes(false, "closing");
  } finally {
    t.h.close();
  }
});

Deno.test("a pending raise is answered like one that doesn't exist", async () => {
  const t = await setup({}, { status: "pending", approvedAt: null });
  try {
    const same = async (
      send: (over: Record<string, unknown>) => Promise<Response>,
      other: Record<string, unknown>,
      over: Record<string, unknown> = {},
    ) => {
      const res = await send(over);
      const text = await res.clone().text();
      assert(res.status >= 400 && !/raise|harbour|private/i.test(text), text);
      assertEquals(await answer(res), await answer(await send(other)));
    };
    await same(t.ask, { initiativeId: "missing" });
    await same(t.donate, { slug: "missing", initiativeId: undefined });
    await same(t.confirm, { slug: "missing", initiativeId: undefined });
    await same(t.confirm, { slug: "missing" }, { initiativeId: "a-guess" });
    assertEquals(t.h.fetchLog, []);
  } finally {
    t.h.close();
  }
});

Deno.test("a donation started before the closing time is recorded after it, and so is a late one", async () => {
  const t = await setup({}, {}, {});
  try {
    const { h } = t;
    h.clock.now = RAISE.closesAt - 60;
    const { attemptId } = await j(await t.donate());
    const closed = { minimumReachedAt: 5, topMark: 0, final: final(true) };
    h.clock.now = RAISE.closesAt + 60;
    await t.set(closed);
    assertEquals(await answer(await t.donate()), [409, CLOSED]);
    pays(h, TX, 1001);
    const res = await t.confirm({ attemptId });
    const answered = await j(res);
    assertEquals(answered.status, "confirmed", JSON.stringify(answered));
    assertEquals((await h.db.terms.association(String(attemptId)))!.state, "matched");

    // From an exchange, with nobody on the site: the ledger's scan finds it.
    pays(h, LATE, 1010);
    const { state } = await scanDonations(h.deps, { force: true });
    assert(state?.ok, state?.error);
    const rows = await h.db.donations.list(t.row.id);
    assertEquals(
      new Set(rows.map((d) => [d.txHash, d.status, d.amountUsd].join())),
      new Set([
        `${TX},confirmed,25`,
        `${LATE},confirmed,25`,
      ]),
    );
    h.script.tokenBalances[`USDC:${OWN_SAFE}`] = 9_500_000_000_000n;
    await refreshBoard(h.deps, "production");
    const { cards } = await j(await h.req("/api/board")) as {
      cards: { summary: { total: number } }[];
    };
    assertEquals(cards[0].summary.total, 9_500_000, "the job ran");
    assertEquals((await t.stored()).raise, { ...RAISE, ...closed });
  } finally {
    t.h.close();
  }
});

Deno.test("a pledge request past the maximum says so, right after the tag", async () => {
  const t = await setup({ minimumReachedAt: 1, topMark: 2 });
  try {
    const { h } = t;
    await t.pledge(7_000_000);
    h.script.tokenBalances[`USDC:${OWN_SAFE}`] = 1_900_000_000_000n;
    await h.deps.funding.balances(OWN_SAFE, true);
    const page = await j(await h.req("/api/initiatives/example-raise")) as {
      summary: { total: number };
    };
    assertEquals(page.summary.total, 8_900_000);
    assertEquals((await t.ask()).status, 200);
    const lines = t.sent();
    assertEquals(lines.slice(0, 2), [
      "[TheDAO Initiatives · Pledge to an Initiative]",
      "This would pass the $9M maximum by $150,000.",
    ]);
    for (
      const line of [
        "Type: Grant",
        "Funding Goal: $9,000,000.00",
        "Link: http://localhost:5173/example-raise",
        "Pledge Amount: $250,000.00",
      ]
    ) assert(lines.includes(line), line);

    assertEquals((await t.ask({ pledgeAmount: "100000" })).status, 200);
    assert(!t.sent().some((l) => l.includes("maximum")), "it fits exactly");

    // The total can't be read: sent all the same, without the line.
    h.deps.funding.summary = () => Promise.reject(new Error("kv down"));
    assertEquals((await t.ask()).status, 200);
    assert(!t.sent().some((l) => l.includes("maximum")));
    h.clock.now = RAISE.closesAt;
    assertEquals(await answer(await t.ask()), [409, CLOSED], "its clock still closes it");
  } finally {
    t.h.close();
  }
});

Deno.test("a raise can't be rated", async () => {
  const t = await setup();
  try {
    const { h } = t;
    h.deps.fetch = () =>
      Promise.resolve(Response.json({
        items: [{ id: "1", token: { address_hash: REVIEW_BADGE_CONTRACT } }],
        next_page_params: null,
      }));
    const rpc = h.deps.chain.rpc;
    h.deps.chain.rpc = (method, params) =>
      (params[0] as { to?: string })?.to === REVIEW_BADGE_CONTRACT.toLowerCase()
        ? Promise.resolve("0x" + ADMIN.slice(2).padStart(64, "0"))
        : rpc(method, params);
    const grant = await h.db.initiatives.insert({ title: "Lamp study", status: "approved" });
    const token = await h.mint(ADMIN, true);
    const rate = (id: string) =>
      h.req(`/api/reviews/initiatives/${id}/reviews`, {
        method: "POST",
        token,
        json: { stars: 5 },
      });
    assertEquals((await rate(grant.id)).status, 201);
    assertEquals(await answer(await rate(t.row.id)), [400, "A raise can't be rated."]);
    assertEquals(await h.db.reviews.forInitiative(t.row.id), []);
  } finally {
    t.h.close();
  }
});

Deno.test("a raise is never ready for the ballot, and nobody can claim it", async () => {
  const t = await setup();
  try {
    const { h } = t;
    assertEquals(h.clock.now, NOW);
    await t.pledge(8_900_000);
    const m = roundOf(["other-one"]);
    h.deps.vote = { chain: fakeChain(m).chain, manifest: m };
    const token = await h.mint(ADMIN, true);
    const base = "/api/admin/vote-round";
    assertEquals((await j(await h.req(`${base}/queue`, { token }))).ready, []);
    const res = await h.req(`${base}/ballot-claims/${t.row.id}`, {
      method: "POST",
      token,
      json: {},
    });
    assertEquals(await answer(res), [409, "A raise can't be on the ballot."]);
  } finally {
    t.h.close();
  }
});

Deno.test("a raise at an awarded initiative's old address gets none of its award", async () => {
  const t = await setup();
  try {
    const { h, row } = t;
    const p = await t.pledge(2_000_000);
    const m = production([OWN_SAFE], { slugs: [row.slug] });
    await putRound(h, m);
    await storeFinalAwards(h.db.kv, m, { [row.slug]: { tier: "S", micro: "5000000000" } });
    const page = await j(await h.req(`/api/initiatives/${row.slug}`));
    assertEquals(page.voteAward, undefined);
    assertEquals((page.summary as { total: number }).total, 2_000_000);
    const board = await j(await h.req("/api/board")) as { cards: Record<string, unknown>[] };
    assertEquals(board.cards.map((c) => [c.voteAward, c.vote]), [[undefined, undefined]]);
    await recordPledgeChange(h.deps, row.id, p.id, null);
    const summary = await h.deps.funding.summary(row);
    const paid = { payments: [{ usd: 5_000, at: 5, held: true }] };
    await trackDaoPayments(h.deps, [{ initiative: row, summary: { ...summary, dao: paid } }]);
    assertEquals(await h.db.meta.get(AWARD_STATE_KEY), null);
  } finally {
    t.h.close();
  }
});

Deno.test("a raise has no vote brief, and none is written for it", async () => {
  const t = await setup();
  try {
    const { h, row } = t;
    let calls = 0;
    h.deps.ai = {
      ...h.deps.ai,
      enabled: true,
      voteBrief: () => {
        calls++;
        return Promise.resolve({ what: [], adoption: [] });
      },
    };
    await assertRejects(() => writeBrief(h.deps, row.id), AiError, "raise");
    assertEquals(calls, 0);
    assertEquals(await buildBriefs(h.deps, [{ initiative: row }]), {});
    assertEquals(await j(await h.req("/api/board/vote-briefs")), { briefs: {} });
  } finally {
    t.h.close();
  }
});

Deno.test("the board: a raise has no vote state, and takes donations only while it is open", async () => {
  const t = await setup();
  try {
    const { h } = t;
    await h.db.meta.set("vote_settings", {
      show: true,
      floorPct: 25,
      capUsd: 200_000,
      qualifyBy: null,
    });
    await h.db.initiatives.insert({ title: "Lamp study", status: "approved", goalUsd: 1000 });
    type Shown = {
      initiative: { slug: string };
      vote?: string;
      donationsEnabled: boolean;
      raise?: { state: string };
    };
    const card = async () => {
      const { cards } = await j(await h.req("/api/board")) as { cards: Shown[] };
      assertEquals(cards.find((c) => c.initiative.slug === "lamp-study")!.vote, "below");
      const c = cards.find((c) => c.initiative.slug === "example-raise")!;
      return [c.vote, c.raise?.state, c.donationsEnabled];
    };
    assertEquals(await card(), [undefined, "open", true]);
    const p = await t.pledge(8_950_000);
    assertEquals(await card(), [undefined, "open", true], "qualified, were it a grant");
    await h.db.pledges.update(t.row.id, p.id, { amountUsd: 9_000_000 });
    assertEquals(await card(), [undefined, "full", false]);
    await h.db.pledges.remove(t.row.id, p.id);
    // Nothing was written: only the clock closes it.
    await card();
    h.clock.now = RAISE.closesAt;
    assertEquals(await card(), [undefined, "closing", false]);
  } finally {
    t.h.close();
  }
});

Deno.test("the board: a goal passed between two builds stays reached when the total falls back", async () => {
  const t = await setup({ minimumReachedAt: 1, topMark: 0 }, {}, {});
  try {
    const { h } = t;
    /** The job's next run, with this much in the Safe, then what a visitor gets. */
    const run = async (usd: number) => {
      h.script.tokenBalances[`USDC:${OWN_SAFE}`] = BigInt(usd) * 1_000_000n;
      h.clock.now += 120;
      await refreshBoard(h.deps, "production");
      h.clock.now += 6;
      const { cards } = await j(await h.req("/api/board")) as {
        cards: { summary: { total: number }; raise: { topMark: number } }[];
      };
      return [cards[0].summary.total, cards[0].raise.topMark];
    };
    assertEquals(await run(1_100_000), [1_100_000, 0]);
    assertEquals(await run(3_200_000), [3_200_000, 1]);
    assertEquals(await run(2_000_000), [2_000_000, 1]);
    assertEquals((await t.stored()).raise!.topMark, 1);
  } finally {
    t.h.close();
  }
});
