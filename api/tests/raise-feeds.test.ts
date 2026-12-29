/** A raise on the board's totals and in the agent feeds, and its `.md` read back as a file. */
import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { ADMIN, type Harness, harness, j, ORIGIN, PLAIN } from "./app-helpers.ts";
import { EXAMPLE_FILE, insertRaise, RAISE } from "./raise-fixture.ts";
import { SAFE } from "./helpers.ts";
import { FEED_JSON_SCHEMA } from "../services/feed-schema.ts";
import type { Feed, FeedInitiative } from "../services/feed.ts";
import { parseInitiativeFile } from "../services/content.ts";
import { parseRaiseBody, renderRaiseMd } from "../../shared/raise-body.ts";
import type { Raise } from "../../shared/raise.ts";
import { BOARD_FULL_BUILD_SECS, refreshBoard } from "../services/board-job.ts";
import { NO_ROUND } from "../../shared/vote/manifest.ts";
import type { VoteRound } from "../services/vote-chain.ts";
import type { InitiativeInput } from "../db/initiatives.ts";

/** The raise's Safe; not the one its file proposes. */
const OWN_SAFE = "0x" + "7".repeat(40);
const BODY = EXAMPLE_FILE.split("\n---\n")[1].trim();
const REACHED = { minimumReachedAt: 1, topMark: 0 };

const approved = (h: Harness, raise: Partial<Raise> = {}, over: Partial<InitiativeInput> = {}) =>
  insertRaise(h, {
    status: "approved",
    approvedAt: h.clock.now,
    safeAddress: OWN_SAFE,
    ...over,
    raise: { ...RAISE, ...raise },
  });
const pledge = (h: Harness, id: string, amountUsd: number, company = "Harbour Bank") =>
  h.db.pledges.add(id, { company, amountUsd, status: "pledged", note: "", url: "", logoCid: "" });
const holds = (h: Harness, usd: number) =>
  h.script.tokenBalances[`USDC:${OWN_SAFE}`] = BigInt(usd) * 1_000_000n;
const text = async (h: Harness, path: string) => await (await h.req(path)).text();
const feed = async (h: Harness, query = "") =>
  await j(await h.req("/api/initiatives.json" + query)) as unknown as Feed;
const entry = async (h: Harness): Promise<FeedInitiative> =>
  (await feed(h)).initiatives.find((x) => x.slug === "example-raise")!;
/** Harness reads are cached a few seconds: the board and the feed as of now. */
const fresh = { BOARD_CACHE_SECS: "0" };

Deno.test("the board orders a closed raise by its final total, not by what prices make of it", async () => {
  const h = await harness({ env: fresh });
  try {
    const final = { at: h.clock.now, totalUsd: 3_100_000, reached: true };
    const r = await approved(h, REACHED);
    const grant = await h.db.initiatives.insert({
      title: "Lamp study",
      status: "approved",
      goalUsd: 90_000,
    });
    await pledge(h, r.id, 40_000);
    await h.db.initiatives.update(r.id, { raise: { ...RAISE, ...REACHED, topMark: 1, final } });
    await pledge(h, grant.id, 50_000, "Lamp Friends");
    type Board = { cards: { initiative: { title: string }; summary: { total: number } }[] };
    const { cards } = await j(await h.req("/api/board")) as unknown as Board;
    assertEquals(cards.map((c) => [c.initiative.title, c.summary.total]), [
      ["Example raise", 40_000],
      ["Lamp study", 50_000],
    ]);
  } finally {
    h.close();
  }
});

Deno.test("the board counts a raise's pledges and donations; once missed, only the donations", async () => {
  const h = await harness({ env: fresh });
  try {
    const r = await approved(h);
    const grant = await h.db.initiatives.insert({
      title: "Lamp study",
      status: "approved",
      goalUsd: 90_000,
    });
    await pledge(h, r.id, 40_000);
    await pledge(h, grant.id, 20_000, "Lamp Friends");
    holds(h, 5_000);
    type Board = { totals: { raised: number }; sponsors: { company: string; totalUsd: number }[] };
    const board = async () => await j(await h.req("/api/board?refresh=1")) as unknown as Board;
    let b = await board();
    assertEquals(b.totals.raised, 65_000);
    assertEquals(b.sponsors.map((s) => [s.company, s.totalUsd]), [
      ["Harbour Bank", 40_000],
      ["Lamp Friends", 20_000],
    ]);

    h.clock.now = RAISE.closesAt + 60;
    const close = async (seen: string[]) =>
      await h.req(`/api/admin/initiatives/${r.id}/raise/close`, {
        method: "POST",
        token: await h.mint(ADMIN, true),
        json: { totalUsd: 45_000, reached: false, seen },
      });
    // The Safe's $5,000 has no recorded donation: the admin says they saw that.
    const doubts = (await j(await close([]))).possibleDoubles as { id: string }[];
    assertEquals((await close(doubts.map((d) => d.id))).status, 200);
    b = await board();
    assertEquals(b.totals.raised, 25_000);
    assertEquals(b.sponsors.map((s) => s.company), ["Lamp Friends"]);
  } finally {
    h.close();
  }
});

Deno.test("a closed raise counts once while its pledges are paid", async () => {
  const h = await harness();
  try {
    const r = await approved(h, REACHED);
    const p = await pledge(h, r.id, 1_100_000);
    await h.db.initiatives.update(r.id, {
      raise: {
        ...RAISE,
        ...REACHED,
        final: { at: h.clock.now, totalUsd: 1_100_000, reached: true },
      },
    });
    type Board = {
      totals: { raised: number };
      sponsors: { company: string; totalUsd: number }[];
      cards: { summary: { total: number } }[];
    };
    const once = async (when: string, counted: number, wait = 120) => {
      h.clock.now += wait;
      await refreshBoard(h.deps, "production");
      h.clock.now += 6;
      const b = await j(await h.req("/api/board")) as unknown as Board;
      assertEquals(b.cards[0].summary.total, counted, when);
      assertEquals(b.totals.raised, 1_100_000, when);
      assertEquals(b.sponsors.map((s) => [s.company, s.totalUsd]), [["Harbour Bank", 1_100_000]]);
      const all = await feed(h);
      assertEquals([all.totals.raisedUsd, all.initiatives[0].raisedUsd], [1_100_000, 1_100_000]);
    };
    await once("closed", 1_100_000);
    // Its money is in the Safe, and the pledge still open.
    holds(h, 1_100_000);
    await once("paid, the stored board patched", 2_200_000);
    await once("paid, built from the rows", 2_200_000, BOARD_FULL_BUILD_SECS);
    await h.db.pledges.update(r.id, p.id, { status: "received" });
    await once("received", 1_100_000, BOARD_FULL_BUILD_SECS);
  } finally {
    h.close();
  }
});

Deno.test("the board: a raise at its maximum is never funded, built or patched by the job", async () => {
  const h = await harness();
  try {
    await approved(h, REACHED);
    type Shown = { funded: boolean; raise: { state: string } };
    const run = async (usd: number) => {
      holds(h, usd);
      h.clock.now += 120;
      await refreshBoard(h.deps, "production");
      h.clock.now += 6;
      const { cards } = await j(await h.req("/api/board")) as { cards: Shown[] };
      return [cards[0].raise.state, cards[0].funded];
    };
    assertEquals(await run(9_000_000), ["full", false], "built");
    assertEquals(await run(9_100_000), ["full", false], "patched");
  } finally {
    h.close();
  }
});

Deno.test("a raise nobody approved is in no public list, search or file", async () => {
  const states: [string, Partial<InitiativeInput>][] = [
    ["pending", {}],
    ["rejected", { status: "rejected" }],
    ["archived, never approved", { status: "archived", approvedAt: null }],
  ];
  for (const [name, over] of states) {
    const h = await harness({
      env: { ...fresh, TYPESAFE_API_KEY: "k", RATE_LIMIT_MODE: "off" },
      fetch: () => new Response("{}"),
    });
    try {
      const r = await insertRaise(h, over);
      const grant = await h.db.initiatives.insert({
        title: "Lamp study",
        summary: "What lamps cost.",
        status: "approved",
        goalUsd: 90_000,
        type: "grant",
      });
      h.deps.vote = {
        manifest: {
          ...NO_ROUND,
          kind: "real",
          chainId: 1,
          badge: "0x3B49f45EC8796F64feBB1Ae0f5661791845ce35C",
          opensAt: 1_800_000_000,
          closesAt: 1_800_500_000,
          schedule: {
            opensAt: 1_800_000_000,
            firstTallyAt: [1_800_100_000, 1_800_200_000, 1_800_300_000],
            initialWindow: 7200,
            maxWindows: 4,
          },
          poolUsd: "1000000000000",
          slugs: [grant.slug],
          projects: [{ goalUsd: "90000000000", rfp: false, groups: [] }],
        },
        chain: { asks: () => Promise.resolve([90_000_000_000n]) },
      } as unknown as VoteRound;
      for (
        const path of [
          "/api/board",
          "/api/board?refresh=1",
          "/api/board/vote-briefs",
          "/api/initiatives.json",
          "/api/initiatives.json?type=raise",
          "/llms.txt",
          "/llms-full.txt",
          "/vote/llms.txt",
          "/api/initiatives/affiliations",
        ]
      ) {
        const res = await h.req(path);
        const body = await res.text();
        assertEquals(res.status, 200, `${name}: ${path}`);
        assertFalse(
          /example.raise|harbour|raiseBody|proposedSafe|"marks"/i.test(body),
          `${name}: ${path}`,
        );
        assertFalse(body.includes(r.id), `${name}: ${path}`);
      }
      assertEquals((await feed(h)).totals.raises, 0, name);
      assertEquals((await h.req("/initiative/example-raise.md")).status, 404, name);

      // The AI search sends the published ones only.
      await h.req("/api/ai-search", { method: "POST", json: { query: "harbour lamps" } });
      const asked = h.fetchLog.map((f) => String(f.init?.body)).join();
      assertStringIncludes(asked, "What lamps cost.", name);
      assertFalse(asked.includes("Example raise") || asked.includes(r.id), name);

      const token = await h.mint(PLAIN);
      const imported = await h.req("/api/watchlist/import", {
        method: "POST",
        token,
        json: { ids: [r.id, grant.id] },
      });
      assertEquals((await j(imported)).ids, [grant.id], name);
      const put = await h.req(`/api/watchlist/${r.id}`, { method: "PUT", token });
      assertEquals(put.status, 404, name);
    } finally {
      h.close();
    }
  }
});

Deno.test("initiatives.json: a raise's goals, closing time, state, budget and questions", async () => {
  const h = await harness({ env: fresh });
  try {
    const r = await approved(h, REACHED);
    await h.db.initiatives.insert({ title: "Lamp study", status: "approved", type: "grant" });
    await h.db.initiatives.insert({ title: "Lamp tests", status: "approved", type: "rfp" });
    await pledge(h, r.id, 1_100_000);
    const all = await feed(h);
    assertEquals(all.schemaVersion, 4);
    assertEquals(FEED_JSON_SCHEMA.properties.schemaVersion.const, 4);
    assertEquals([all.totals.rfps, all.totals.grants, all.totals.raises], [1, 1, 1]);
    // Its maximum is no part of what the others ask; its money is part of what was raised.
    const asked = all.initiatives.filter((i) => i.type !== "raise")
      .reduce((n, i) => n + i.goalUsd, 0);
    assertEquals([all.totals.goalUsd, all.totals.raisedUsd], [asked, 1_100_000]);
    const said = FEED_JSON_SCHEMA.properties.totals.properties;
    assertStringIncludes(said.goalUsd.description, "without the raises");
    assertStringIncludes(said.raisedUsd.description, "raises included");

    const x = await entry(h);
    assertEquals([x.type, x.status, x.state], ["raise", "open", "reached"]);
    assertEquals(x.url, `${ORIGIN}/example-raise`);
    assertEquals(x.markdownUrl, `${ORIGIN}/initiative/example-raise.md`);
    assertEquals([x.goalUsd, x.raisedUsd, x.pctFunded], [9_000_000, 1_100_000, 12.2]);
    assertEquals(x.marks, [
      { usd: 1_000_000, label: "Minimum", reached: true },
      { usd: 3_000_000, label: "Our target", reached: false },
      { usd: 6_000_000, label: "Our target", reached: false },
      { usd: 9_000_000, label: "Maximum", reached: false },
    ]);
    assertEquals(x.closesAt, "2028-03-20T18:00:00.000Z");
    assertEquals(x.budget!.map((l) => [l.name, l.minUsd, l.maxUsd, l.each]), [
      ["Harbour crews", 120_000, 700_000, true],
      ["Night tests", 300_000, 2_500_000, false],
      ["Spare parts", 0, 1_250_000.5, false],
    ]);
    assertEquals(x.budget![0].tags, ["North Pier", "lamp.js"]);
    assertEquals(x.budget![1].items[0].tags, ["Blue Gull"]);
    assertEquals(x.budgetNote, "Ladders are shared between harbours.");
    assertEquals(x.beyond, [
      { title: "Lamp oil for later", text: "The **harbour masters** look after it." },
    ]);
    assertEquals([x.example!.usd, x.example!.note], [6_000_000, "Six million is a guess."]);
    assertEquals(x.example!.budget.map((l) => [l.name, l.maxUsd, l.tags]), [
      ["Up to nine harbour crews", 900_000, ["Blue Gull"]],
      ["Lamp school", 1_000_000, []],
    ]);
    assertEquals(x.questions!.map((q) => q.question), [
      "Why new lamps?",
      "Who feeds the harbour cat?",
    ]);
    assertEquals(x.sections.map((s) => s.heading), ["Summary", "Why fund this", "How it works"]);

    // Exactly the schema's fields, and none of a raise's on the others.
    const schema = FEED_JSON_SCHEMA.$defs.initiative;
    const own = schema.allOf[0].then.required as readonly string[];
    const known = Object.keys(schema.properties);
    assertEquals(Object.keys(x).sort(), known.toSorted());
    for (const other of all.initiatives.filter((o) => o.type !== "raise")) {
      assertEquals(Object.keys(other).sort(), known.filter((k) => !own.includes(k)).sort());
    }
    // The proposed Safe and the draft's banner stay with the admins.
    const raw = JSON.stringify(all);
    assertFalse(/proposedSafe|"draft"|on holiday/.test(raw) || raw.includes(SAFE));
    assertEquals((await feed(h, "?type=raise")).initiatives.map((i) => i.slug), ["example-raise"]);
  } finally {
    h.close();
  }
});

Deno.test("initiatives.json: a raise's numbers never read as a goal it hasn't met", async () => {
  const h = await harness({ env: fresh });
  try {
    const r = await approved(h);
    const p = await pledge(h, r.id, 999_999.6);
    let x = await entry(h);
    assertEquals([x.raisedUsd, x.state, x.marks![0].reached], [999_999.6, "open", false]);
    assertStringIncludes(await text(h, "/llms-full.txt"), "- Raised: $999,999 from 1 backer");
    // Over the minimum, but not confirmed yet.
    await h.db.pledges.update(r.id, p.id, { amountUsd: 1_100_000 });
    x = await entry(h);
    assertEquals([x.state, x.marks![0].reached], ["open", false]);
    const index = await text(h, "/llms.txt");
    assertStringIncludes(
      index,
      "$1,100,000 raised, its minimum of $1,000,000 not confirmed yet, closes 2028-03-20",
    );
    assertFalse(index.includes("next goal"));
    assertStringIncludes(
      await text(h, "/llms-full.txt"),
      "- Status: Open for funding, its minimum not confirmed yet",
    );
    await h.db.initiatives.update(r.id, { raise: { ...RAISE, ...REACHED } });
    await h.db.pledges.update(r.id, p.id, { amountUsd: 8_999_999.9 });
    x = await entry(h);
    assertEquals([x.state, x.pctFunded, x.status], ["reached", 99.9, "open"]);
  } finally {
    h.close();
  }
});

Deno.test("feeds: a raise that takes no more money is closed, and says how it ended", async () => {
  const h = await harness({ env: fresh });
  try {
    const r = await approved(h, REACHED);
    const p = await pledge(h, r.id, 9_000_000);
    const set = (raise: Partial<Raise>) =>
      h.db.initiatives.update(r.id, { raise: { ...RAISE, ...raise } });
    const shown = async () => {
      const x = await entry(h);
      assertEquals(x.donate!.enabled, false);
      assertEquals((await feed(h, "?status=open")).count, 0);
      assertEquals((await feed(h, "?status=funded")).count, 0);
      assertEquals((await feed(h, "?status=closed")).count, 1);
      const full = await text(h, "/llms-full.txt");
      assertFalse(full.includes("- Donate:") || /funded/i.test(full.split("\n## ")[1]));
      const index = await text(h, "/llms.txt");
      assertFalse(index.includes("next goal"));
      // The opening says it too: nothing that takes no more money looks for funding.
      const status = /- Status: (.*)/.exec(full)![1];
      const opening = index.split("## Data")[0];
      assertStringIncludes(opening, "(0 RFPs, 0 grants, 1 raise). Every donation");
      assertStringIncludes(
        opening,
        `has $${x.raisedUsd.toLocaleString("en-US")} raised. Its minimum is $1,000,000 and ` +
          `its maximum $9,000,000. ${status}.\n`,
      );
      return [x.status, x.state, x.raisedUsd, x.closesAt, /- Status: (.*)/.exec(full)![1]];
    };
    const closes = "2028-03-20T18:00:00.000Z";
    assertEquals(await shown(), [
      "closed",
      "full",
      9_000_000,
      closes,
      "Full: at its maximum, it takes no new pledges or donations",
    ]);
    // Closed early by an admin, at a total that no longer moves with prices.
    const at = Date.UTC(2028, 1, 10, 9) / 1000;
    await set({ ...REACHED, topMark: 3, final: { at, totalUsd: 9_000_000, reached: true } });
    await h.db.pledges.update(r.id, p.id, { amountUsd: 8_000_000 });
    assertEquals(await shown(), [
      "closed",
      "closed",
      9_000_000,
      "2028-02-10T09:00:00.000Z",
      "Closed: it reached its minimum",
    ]);
    await set({ final: { at: RAISE.closesAt + 60, totalUsd: 500_000, reached: false } });
    assertEquals((await shown()).slice(1), [
      "missed",
      8_000_000,
      closes,
      "Closed under its minimum: no pledge comes due",
    ]);
    // Only the clock closes it.
    await set(REACHED);
    h.clock.now = RAISE.closesAt;
    assertEquals((await shown()).slice(1), [
      "closing",
      8_000_000,
      closes,
      "Closed: its final total is being confirmed",
    ]);
  } finally {
    h.close();
  }
});

Deno.test("llms.txt and llms-full.txt: a raise with its goals, closing time in UTC and text", async () => {
  const h = await harness({ env: fresh });
  try {
    const r = await approved(h, REACHED);
    await pledge(h, r.id, 1_100_000);
    const index = await text(h, "/llms.txt");
    assertStringIncludes(index, "(0 RFPs, 0 grants, 1 raise) looking for funding. ");
    assertStringIncludes(
      index,
      `- [Example raise](${ORIGIN}/initiative/example-raise.md): Raise, OpSec, $1,100,000 raised, ` +
        "next goal $3,000,000 (Our target), closes 2028-03-20 18:00 UTC",
    );
    const full = await text(h, "/llms-full.txt");
    for (
      const line of [
        "- Type: Raise",
        "- Status: Open for funding, its minimum reached",
        "- Raised: $1,100,000 from 1 backer",
        "- Goals: $1,000,000 Minimum (reached); $3,000,000 Our target; $6,000,000 Our target; " +
        "$9,000,000 Maximum",
        "- Closes: 2028-03-20 18:00 UTC",
        `- Donate: Safe ${OWN_SAFE} on Ethereum mainnet`,
        `- Page: ${ORIGIN}/example-raise`,
        "### Summary",
        "### What we're funding",
        "#### Harbour crews | $120,000 to $700,000 | each",
        "##### Fit the new lamps",
        "#### Lamp oil for later | above the minimum",
        "#### Why new lamps?",
      ]
    ) assertStringIncludes(full, line);
    assertFalse(/funded/i.test(full), "never funded");
  } finally {
    h.close();
  }
});

Deno.test("llms.txt without a raise says nothing of them", async () => {
  const h = await harness({ env: fresh });
  try {
    const g = await h.db.initiatives.insert({
      title: "Lamp study",
      status: "approved",
      goalUsd: 90_000,
      type: "grant",
    });
    await pledge(h, g.id, 20_000);
    const index = await text(h, "/llms.txt");
    assertStringIncludes(
      index,
      "\n> 1 approved Ethereum security initiatives (0 RFPs, 1 grants) looking for funding: " +
        "$20,000 raised of $90,000 asked, from 1 backers. Every donation goes to that initiative's " +
        "own Safe on Ethereum mainnet and is paid out to the team only as milestones are accepted.\n" +
        "\nTo evaluate an initiative, read its full text: who ends up safer and from what attack, " +
        "what gets built, and the adoption milestone that proves",
    );
    assertStringIncludes(index, "?type=rfp|grant, ?cat=<slug>, ?status=open|ballot|funded\n");
    assertFalse(/\braises?\b/i.test(index));
  } finally {
    h.close();
  }
});

Deno.test("llms.txt never says a raise is paid by milestones, nor adds it to what is asked", async () => {
  const h = await harness({ env: fresh });
  try {
    const r = await approved(h, REACHED);
    await pledge(h, r.id, 1_100_000);
    const opening = async () => (await text(h, "/llms.txt")).split("## Data")[0];
    const own = 'The raise "Example raise" has $1,100,000 raised. Its minimum is $1,000,000 and ' +
      "its maximum $9,000,000.";
    let o = await opening();
    assertStringIncludes(o, own);
    assertFalse(/ asked|as milestones are accepted|adoption milestone/.test(o), "only a raise");

    const g = await h.db.initiatives.insert({
      title: "Lamp study",
      status: "approved",
      goalUsd: 90_000,
      type: "grant",
    });
    await pledge(h, g.id, 20_000, "Lamp Friends");
    o = await opening();
    assertStringIncludes(o, own);
    assertStringIncludes(
      o,
      "The RFPs and grants have $20,000 raised of $90,000 asked, from 1 backers.",
    );
    // Every sentence on milestones names whose they are.
    for (const s of o.split(/(?<=\.)\s/).filter((s) => /milestone/i.test(s))) {
      assert(/\bRFP\b.*\bgrant\b|in place of milestones/.test(s), s);
    }
    assertEquals(o.match(/never in TheDAO's vote/g)?.length, 1);
  } finally {
    h.close();
  }
});

Deno.test("a raise's .md: which note is for when, and the one for now", async () => {
  const h = await harness({ env: fresh });
  try {
    const r = await approved(h);
    const { pledge: before, pledgeReached: after, donate, donateReached } = RAISE.notes;
    const now = async () => {
      const md = await text(h, "/initiative/example-raise.md");
      const line = (key: string) => new RegExp(`\n${key}: (.*)`).exec(md)?.[1];
      assertEquals(
        [line("pledge_note_when"), line("donate_note_when")],
        Array(2).fill("while it is open, until its minimum is confirmed"),
      );
      assertEquals(
        [line("pledge_note_reached_when"), line("donate_note_reached_when")],
        Array(2).fill("while it is open, once its minimum is confirmed"),
      );
      const full = await text(h, "/llms-full.txt");
      const fact = (key: string) => new RegExp(`\n- ${key}: (.*)`).exec(full)?.[1];
      const x = await entry(h);
      const notes = [line("pledge_note_now"), line("donate_note_now")];
      assertEquals([fact("Pledging now"), fact("Donating now")], notes);
      assertEquals([x.pledgeNote || undefined, x.donateNote || undefined], notes);
      parseInitiativeFile(md.replace("type: raise", "type: raise\nstatus: pending"));
      return notes;
    };
    assertEquals(await now(), [before, donate]);
    await h.db.initiatives.update(r.id, { raise: { ...RAISE, ...REACHED } });
    assertEquals(await now(), [after, donateReached]);
    h.clock.now = RAISE.closesAt;
    assertEquals(await now(), [undefined, undefined]);
  } finally {
    h.close();
  }
});

Deno.test("a raise's .md: when it closed, and no Safe to send to once it takes no money", async () => {
  const h = await harness({ env: fresh });
  try {
    const r = await approved(h, REACHED);
    const md = () => text(h, "/initiative/example-raise.md");
    assertFalse((await md()).includes("closed_at"));
    assertStringIncludes(await md(), `\nsafe: ${OWN_SAFE}`);
    const at = Date.UTC(2028, 1, 10, 9) / 1000;
    const final = { at, totalUsd: 9_000_000, reached: true };
    await h.db.initiatives.update(r.id, { raise: { ...RAISE, ...REACHED, final } });
    const closed = await md();
    assertStringIncludes(closed, "\ncloses: 2028-03-20 18:00 UTC\nclosed_at: 2028-02-10 09:00 UTC");
    assertFalse(/\n(safe|chain_id):/.test(closed));
    parseInitiativeFile(closed.replace("type: raise", "type: raise\nstatus: pending"));
    // An admin settled it later: it closed on time.
    await h.db.initiatives.update(r.id, {
      raise: { ...RAISE, ...REACHED, final: { ...final, at: RAISE.closesAt + 900 } },
    });
    assertStringIncludes(await md(), "\nclosed_at: 2028-03-20 18:00 UTC");
  } finally {
    h.close();
  }
});

Deno.test("a raise's .md: its text, and a file the content sync reads again", async () => {
  const h = await harness({ env: fresh });
  try {
    const r = await approved(h, REACHED);
    await pledge(h, r.id, 1_100_000);
    const md = await text(h, "/initiative/example-raise.md");
    assertStringIncludes(md, renderRaiseMd(r.raiseBody!));
    assertEquals(parseRaiseBody(md.split("\n---\n")[1]), parseRaiseBody(BODY));
    for (
      const line of [
        "closes: 2028-03-20 18:00 UTC",
        `url: ${ORIGIN}/example-raise`,
        "funding_status: open",
        "raise_state: reached",
        "raised: 1100000",
        `safe: ${OWN_SAFE}`,
      ]
    ) assertStringIncludes(md, line);
    // What only the admins see, and what a raise doesn't say.
    assertFalse(/on holiday|funded_pct|\ndraft:|\ngoal:/.test(md) || md.includes(SAFE));

    // Read back once its status line is there again: an export never publishes one.
    const back = parseInitiativeFile(md.replace("type: raise", "type: raise\nstatus: pending"));
    const file = parseInitiativeFile(EXAMPLE_FILE);
    assertEquals(back, {
      ...file,
      raise: { ...file.raise!, draft: "", proposedSafe: back.raise!.proposedSafe },
    });
    assertEquals(back.raise!.proposedSafe.toLowerCase(), OWN_SAFE);
  } finally {
    h.close();
  }
});

Deno.test("a pending raise's private .md reads back whole, its banner and proposed Safe too", async () => {
  const h = await harness();
  try {
    const r = await insertRaise(h, { proposer: PLAIN });
    const res = await h.req("/initiative/example-raise-PRIVATE.md", {
      token: await h.mint(ADMIN, true),
    });
    assertEquals(res.status, 200);
    const md = await res.text();
    assert(r.raise!.proposedSafe && md.includes(`safe: ${SAFE}`));
    assertEquals(parseInitiativeFile(md), parseInitiativeFile(EXAMPLE_FILE));
  } finally {
    h.close();
  }
});
