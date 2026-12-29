/** A raise from its content file: parsing, storage, history, and what a later sync may change. */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { ADMIN, harness, j, proposerToken } from "./app-helpers.ts";
import { EXAMPLE_FILE, insertRaise, RAISE } from "./raise-fixture.ts";
import { minimalSubmission, revisionBody, syntheticContentFiles } from "./fixtures.ts";
import {
  checkContent,
  type ContentCheck,
  parseInitiativeFile,
  syncContent,
  tagLogoName,
} from "../services/content.ts";
import { parseRaiseBody, renderRaiseMd } from "../../shared/raise-body.ts";
import { isStructured, LIMITS } from "../../shared/draft/mod.ts";
import { K, STATUS_INDEX } from "../db/keys.ts";

const NAME = "example-raise.md";
const BODY = EXAMPLE_FILE.slice(EXAMPLE_FILE.indexOf("## Summary"));
/** The file with one piece replaced; the piece must be there. */
const edited = (from: string, to: string, text = EXAMPLE_FILE) => {
  assert(text.includes(from), `not in the file: ${from}`);
  return text.replace(from, () => to);
};
const refused = (from: string, to: string, message: string) =>
  assertThrows(() => parseInitiativeFile(edited(from, to)), Error, message);
const sync = (h: Awaited<ReturnType<typeof harness>>, text: string, name = NAME) =>
  syncContent(h.db, [{ name, text }]);

Deno.test("raise file: settings, categories and the budget with its exact ranges", () => {
  const f = parseInitiativeFile(EXAMPLE_FILE);
  assertEquals(f.type, "raise");
  assertEquals(f.status, "pending");
  assertEquals(f.goalUsd, 9_000_000);
  assertEquals(f.raise, RAISE);
  assertEquals(f.raise!.closesAt, Date.UTC(2028, 2, 20, 18) / 1000);
  assertEquals(f.categories, ["opsec", "research-education"]);
  assertEquals(f.customSlug, "example-raise");
  assertEquals(f.milestones, []);
  assertEquals(f.sections, {});
  assertEquals(f.backers, []);
  const b = f.raiseBody!;
  assertEquals(b.budget.map((l) => [l.name, l.minUsd, l.maxUsd, l.each]), [
    ["Harbour crews", 120_000, 700_000, true],
    ["Night tests", 300_000, 2_500_000, false],
    ["Spare parts", 0, 1_250_000.5, false],
  ]);
  assertEquals(b.budget[0].intro, "Three crews look after the lamps.");
  assertEquals(b.budget[0].tags, [{ name: "North Pier" }, { name: "lamp.js" }]);
  assertEquals(b.budget[1].items, [{
    title: "Hire boats",
    text: "A dozen boats for a month, one of them borrowed:",
    tags: [{ name: "Blue Gull" }],
  }]);
  assertEquals(b.budgetNote, "Ladders are shared between harbours.");
  assertEquals(b.beyond, [
    { title: "Lamp oil for later", text: "The **harbour masters** look after it." },
  ]);
  assertEquals(b.questions[0], {
    question: "Why new lamps?",
    answer: "The old ones burn oil.\n\nThey are also dim.",
  });
  assertEquals(b.questions.length, 2);
  assert(b.intro.startsWith("Every harbour") && b.why.startsWith("- **Winter"));
  assert(b.how.startsWith("1. Crews"));
  assert(isStructured(f));
});

Deno.test("raise file: labels and tag names are trimmed, Safe and notes may be missing", () => {
  const spaced = edited("| Our target", "|   Our target  ");
  assertEquals(parseInitiativeFile(spaced).raise!.marks, RAISE.marks);
  const tags = edited("Tags: North Pier, lamp.js", "Tags:  North Pier ,lamp.js ");
  assertEquals(parseInitiativeFile(tags).raiseBody, parseRaiseBody(BODY));
  const bare = EXAMPLE_FILE.replace(
    /^(safe|draft|goal_note|pledge_note|donate_note\w*):.*\n/gm,
    "",
  );
  const r = parseInitiativeFile(bare).raise!;
  assertEquals([r.proposedSafe, r.draft, r.notes.pledge, r.notes.donate], ["", "", "", ""]);
  assertEquals(r.notes.pledgeReached, RAISE.notes.pledgeReached);
});

Deno.test("raise body: rendering and parsing again gives the same body", () => {
  const b = parseRaiseBody(BODY);
  assertEquals(parseRaiseBody(renderRaiseMd(b)), b);
  assertEquals(renderRaiseMd(b), BODY.trim());
  // A heading inside a code block is text.
  const code = parseRaiseBody(
    edited("They are also dim.", "```\n## not a heading\n### nor this\n```", BODY),
  );
  assertEquals(code.questions.length, 2);
  assertEquals(parseRaiseBody(renderRaiseMd(code)), code);
});

Deno.test("raise body: a budget line may state one amount instead of a range", () => {
  const one = parseRaiseBody(edited("$120,000 to $700,000", "$120,000", BODY));
  assertEquals([one.budget[0].minUsd, one.budget[0].maxUsd, one.budget[0].each], [
    120_000,
    120_000,
    true,
  ]);
  const md = renderRaiseMd(one);
  assertEquals(md.includes("### Harbour crews | $120,000 | each\n"), true);
  assertEquals(parseRaiseBody(md), one);
  refused("$120,000 to $700,000", "$0", "Harbour crews");
  refused("$120,000 to $700,000", "$120,00", "Harbour crews");
});

Deno.test("raise body: what comes beyond the minimum may be left out, but not half written", () => {
  const line = "### Lamp oil for later | above the minimum\n\n";
  const box = line + "The **harbour masters** look after it.\n";
  const b = parseRaiseBody(edited(box, "", BODY));
  assertEquals("beyond" in b, false);
  assertEquals(parseRaiseBody(renderRaiseMd(b)), b);
  refused(box, line, "Lamp oil for later: needs a text");
  refused("Lamp oil for later | above", "| above", "a budget line has no name");
  refused("above the minimum", "over the minimum", "Lamp oil for later: needs an amount");
  refused(box, box + "\nTags: Blue Gull\n", "Lamp oil for later: tags go under");
  refused("The **harbour masters**", "w".repeat(LIMITS.SECTION_CHARS + 1), "too long");
});

Deno.test("raise body: the example has an amount, its own lines and a note", () => {
  const b = parseRaiseBody(BODY);
  assertEquals([b.example!.usd, b.example!.note], [6_000_000, "Six million is a guess."]);
  assertEquals(b.example!.budget.map((l) => [l.name, l.minUsd, l.maxUsd, l.each]), [
    ["Up to nine harbour crews", 200_000, 900_000, true],
    ["Lamp school", 1_000_000, 1_000_000, false],
  ]);
  const start = BODY.indexOf("### $6,000,000"), end = BODY.indexOf("### Note");
  const none = parseRaiseBody(BODY.slice(0, start) + BODY.slice(end));
  assertEquals("example" in none, false);
  assertEquals(none.budget, b.budget);
  refused("$6,000,000 | example", "Lots | example", "the example needs an amount");
  refused(
    BODY.slice(start, end),
    "### $6,000,000 | example\n\n",
    "the example has no budget lines",
  );
  refused("### Lamp school | $1,000,000", "### $7,000,000 | example", "only one example");
  refused("Lamp school | $1,000,000", "Lamp school | above the minimum", "needs an amount");
  refused("Six million is a guess.", "Tags: Blue Gull", "example: tags go under");
});

Deno.test("raise body: only a real code block hides a heading, and one left open is refused", () => {
  const answered = (text: string) => parseRaiseBody(edited("They are also dim.", text, BODY));
  for (
    const text of [
      "```a``` burns oil.",
      "````\n```\n### not a question\n````",
      "```\n``` still open\n### not a question\n````",
      "~~~ a`b\n```\n### not a question\n~~~",
    ]
  ) {
    const b = answered(text);
    assertEquals(b.questions.length, 2, text);
    assert(b.questions[0].answer.endsWith(text), text);
    assertEquals(parseRaiseBody(renderRaiseMd(b)), b);
  }
  for (const text of ["```\nleft open", "````\ntoo short\n```", "~~~\nother mark\n```"]) {
    assertThrows(() => answered(text), Error, "a code block is never closed", text);
  }
});

Deno.test("raise body: a line that only looks like a Tags line is refused", () => {
  for (
    const near of ["tags: Blue Gull", " Tags: Blue Gull", "Tag: Blue Gull", "**Tags:** Blue Gull"]
  ) {
    refused("Tags: Blue Gull", near, "Hire boats: write the tags as");
  }
  refused("Ladders are", "Tags: Blue Gull\n\nLadders are", "Note: tags go under");
});

Deno.test("raise file: what is wrong is named", () => {
  refused("status: pending", "status: approved", "status must be pending");
  refused("status: pending\n", "", "status must be pending");
  refused("closes: 2028-03-20 18:00 UTC", "goal: 9000000\ncloses: 2028-03-20 18:00 UTC", "goal");
  refused("draft:", "darft:", "darft");
  refused("  3000000 | Our target\n  6000000", "  6000000 | Our target\n  3000000", "higher than");
  refused("1000000 | Minimum", "about 1M | Minimum", "marks");
  refused("2028-03-20 18:00 UTC", "20 March 2028", "closes");
  refused("2028-03-20 18:00 UTC", "2028-02-30 18:00 UTC", "closes");
  refused("2028-03-20 18:00 UTC", "2028-03-20 18:00", "closes");
  refused("safe: 0x8393", "safe: 0x839", "safe");
  // One letter's case changed: the checksum no longer fits.
  refused("bbB182fa", "bbb182fa", "safe");
  refused("opsec,", "lighthouses,", "Unknown category: lighthouses");
  refused("## How it works", "## How it goes", "unknown heading: How it goes");
  refused("## How it works", "## Why fund this", "listed twice: Why fund this");
  refused("$300,000 to $2,500,000", "$5 to $1", "Night tests");
  refused("$300,000 to $2,500,000", "$300,00 to $2,500,000", "Night tests");
  refused(" | $300,000 to $2,500,000", "", "Night tests");
  refused("| each", "| every", "Harbour crews");
  refused("Tags: Blue Gull", "Tags: Blue Gull\nTags: Red Gull", "Hire boats");
  refused("The old ones burn oil.\n\nThey are also dim.\n", "", "Why new lamps?");
});

Deno.test("raise body: every reason comes back at once", () => {
  const e = assertThrows(
    () =>
      parseRaiseBody(
        edited("$300,000 to $2,500,000", "$5 to $1", BODY)
          .replace(/## How it works[\s\S]*?(?=## FAQ)/, "## Extra\n\ntext\n\n"),
      ),
    Error,
  );
  for (const part of ["missing: How it works", "unknown heading: Extra", "Night tests"]) {
    assert(e.message.includes(part), `${part} in: ${e.message}`);
  }
});

Deno.test("raise body: text past a cap is refused, never cut", () => {
  refused("The old ones burn oil.", "w".repeat(LIMITS.SECTION_CHARS + 1), "too long");
  const answers = Array.from(
    { length: 6 },
    (_, i) => `### Question ${i}?\n\n${"w".repeat(LIMITS.SECTION_CHARS - 10)}\n\n`,
  ).join("");
  refused("### Why new lamps?", answers + "### Why new lamps?", "too long");
  refused("Sign today, bring coins when the lamps arrive.", "w".repeat(501), "pledge_note");
});

Deno.test("raise sync: tag logos come from the pinned ones and survive a sync without them", async () => {
  const h = await harness();
  assertEquals(["lamp.js", "North Pier", "!!"].map(tagLogoName), [
    "lamp-js.png",
    "north-pier.png",
    null,
  ]);
  await h.db.logos.set("lamp-js.png", "bafylamp", "sha");
  assertEquals((await sync(h, EXAMPLE_FILE)).errors, []);
  const tags = async () =>
    (await h.db.initiatives.bySourceSlug("example-raise"))!.raiseBody!.budget[0].tags;
  const want = [{ name: "North Pier" }, { name: "lamp.js", logoCid: "bafylamp" }];
  assertEquals(await tags(), want);
  await h.kv.delete(K.contentLogo("lamp-js.png"));
  await sync(h, EXAMPLE_FILE);
  assertEquals(await tags(), want);
  assertEquals((await h.db.initiatives.bySourceSlug("example-raise"))!.revision, 1);
  h.close();
});

Deno.test("raise sync: the file creates a pending row with no Safe, and its first revision", async () => {
  const h = await harness();
  assertEquals((await sync(h, EXAMPLE_FILE)).created, 1);
  const row = (await h.db.initiatives.bySourceSlug("example-raise"))!;
  assertEquals([row.type, row.status, row.goalUsd, row.safeAddress], [
    "raise",
    "pending",
    9_000_000,
    "",
  ]);
  assertEquals(row.raise, RAISE);
  assertEquals(row.categories, ["opsec", "research-education"]);
  assertEquals((await h.db.revisions.get(row.id, 1))!.raiseBody, row.raiseBody);
  h.close();
});

Deno.test("raise sync: a closing time in the past is refused on creation only", async () => {
  const h = await harness();
  const past = edited("2028-03-20 18:00 UTC", "2020-03-20 18:00 UTC");
  const first = await sync(h, past);
  assertEquals(first.created, 0);
  assert(first.errors[0].includes("closes"), first.errors[0]);
  await sync(h, EXAMPLE_FILE);
  const again = await sync(h, past);
  assertEquals([again.updated, again.errors], [1, []]);
  h.close();
});

Deno.test("raise sync: after approval a sync changes words, never status or money settings", async () => {
  const h = await harness();
  await sync(h, EXAMPLE_FILE);
  const { id } = (await h.db.initiatives.bySourceSlug("example-raise"))!;
  const closesAt = RAISE.closesAt + 86_400;
  const settings = {
    closesAt,
    minimumReachedAt: h.clock.now,
    topMark: 1,
    final: { at: h.clock.now, totalUsd: 3_100_000, reached: true },
  };
  const safeAddress = "0x5256d6d94eD14667fa1661a99F5B142B1e051B8e";
  await h.db.initiatives.update(id, {
    status: "approved",
    safeAddress,
    raise: { ...RAISE, ...settings },
  });
  await h.db.initiatives.retag(id, ["defi"], { author: ADMIN, source: "admin" });

  let next = edited("**Winter is close.**", "**Winter is here.**");
  next = edited("9000000 | Maximum", "8000000 | Top", next);
  next = edited("draft: Two harbour masters are", "draft: One harbour master is", next);
  next = edited("pledge_note: Sign today", "pledge_note: Sign tonight", next);
  next = edited("An invented raise", "A made-up raise", next);
  next = edited(/safe: .*/.exec(next)![0], `safe: ${"0x" + "11".repeat(20)}`, next);
  assertEquals((await sync(h, next)).errors, []);

  const row = (await h.db.initiatives.get(id))!;
  assertEquals([row.status, row.goalUsd, row.safeAddress], ["approved", 9_000_000, safeAddress]);
  assertEquals(row.raise, {
    ...RAISE,
    ...settings,
    draft: "One harbour master is still on holiday.",
    notes: { ...RAISE.notes, pledge: "Sign tonight, bring coins when the lamps arrive." },
  });
  assert(row.summary.startsWith("A made-up raise"));
  assert(row.raiseBody!.why.includes("Winter is here."));
  assertEquals(row.categories, ["defi"], "an admin's categories stay");
  assertEquals(row.revision, 3);
  assert((await h.db.revisions.get(id, 3))!.raiseBody!.why.includes("Winter is here."));
  assert((await h.db.revisions.get(id, 2))!.raiseBody!.why.includes("Winter is close."));
  h.close();
});

Deno.test("raise sync: a file never turns a grant into a raise, or a raise into a grant", async () => {
  const h = await harness();
  const grant = syntheticContentFiles().find((f) => f.text.includes("type: grant"))!;
  assertEquals((await sync(h, grant.text, grant.name)).created, 1);
  const toRaise = await sync(h, EXAMPLE_FILE, grant.name);
  assertEquals(toRaise.updated, 0);
  assert(toRaise.errors[0].includes("raise"), toRaise.errors[0]);
  await sync(h, EXAMPLE_FILE);
  const toGrant = await sync(h, grant.text);
  assertEquals(toGrant.updated, 0);
  assert(toGrant.errors[0].includes("raise"), toGrant.errors[0]);
  assertEquals((await h.db.initiatives.bySourceSlug("example-raise"))!.type, "raise");
  h.close();
});

Deno.test("raise: a submission and an edit take its own fields only; categories alone as ever", async () => {
  const h = await harness();
  const GOOD = minimalSubmission(25000);
  const submit = await h.req("/api/initiatives", {
    method: "POST",
    token: await proposerToken(h),
    json: { ...GOOD, type: "raise" },
  });
  assertEquals(submit.status, 400);
  assertEquals(await h.db.initiatives.list(["pending"]), []);

  const row = await insertRaise(h);
  const admin = await h.mint(ADMIN, true);
  const post = (json: unknown) =>
    h.req(`/api/initiatives/${row.slug}/revisions`, { method: "POST", token: admin, json });
  const text = await post(revisionBody(GOOD));
  assertEquals(text.status, 400);
  assertStringIncludes(String((await j(text)).error), "Unsupported field");
  assertEquals((await post({ goal: 5 })).status, 400);
  assertEquals((await post({ categories: ["defi"] })).status, 201);
  const next = (await h.db.initiatives.get(row.id))!;
  assertEquals(next.categories, ["defi"]);
  assertEquals(next.raiseBody, row.raiseBody);
  assertEquals((await h.db.revisions.get(row.id, 2))!.raiseBody, row.raiseBody);
  h.close();
});

Deno.test("raise: its type and goal are not page facts, and no row becomes a raise by one", async () => {
  const h = await harness();
  const row = await insertRaise(h);
  const token = await h.mint(ADMIN, true);
  const patch = (slug: string, json: unknown) =>
    h.req(`/api/initiatives/${slug}`, { method: "PATCH", token, json });
  assertEquals((await patch(row.slug, { type: "grant" })).status, 400);
  assertEquals((await patch(row.slug, { goal: "5" })).status, 400);
  assertEquals((await patch(row.slug, { contact: "@keeper" })).status, 200);
  const rfp = await h.db.initiatives.insert({ title: "An RFP", goalUsd: 10 });
  assertEquals((await patch(rfp.slug, { type: "raise" })).status, 400);
  const kept = (await h.db.initiatives.get(row.id))!;
  assertEquals([kept.type, kept.goalUsd, kept.contact], ["raise", 9_000_000, "@keeper"]);
  h.close();
});

Deno.test("raise: cards carry its settings; an index from before them is rebuilt", async () => {
  const h = await harness();
  const row = await insertRaise(h, { status: "approved" });
  await assertRejects(() => insertRaise(h), Error, "slug already exists");
  const [card] = await h.db.initiatives.cards("approved");
  assertEquals(card.raise, RAISE);
  assert(!("raiseBody" in card));
  const { raise: _, ...old } = card;
  await h.kv.set(K.initiativeByStatus("approved", row.id), old);
  await h.kv.set(K.meta(STATUS_INDEX), 4);
  assertEquals((await h.db.initiatives.cards("approved"))[0].raise, RAISE);
  h.close();
});

Deno.test("raise sync: words the site avoids are named in the result, and synced all the same", async () => {
  const h = await harness({ env: { RATE_LIMIT_MODE: "off" } });
  const push = async (text: string) => {
    const res = await h.req("/api/admin/sync-content", {
      method: "POST",
      token: await h.mint(ADMIN, true),
      json: { files: [{ name: NAME, text }] },
    });
    return await res.json() as { created: number; updated: number; warnings: string[] };
  };
  assertEquals((await push(EXAMPLE_FILE)).warnings, []);
  let text = edited("Sign today", "Fully Refundable: sign today");
  text = edited("Wicks, glass", "Wicks held by a 3 of 5, glass", text);
  // In a link's address the word is nobody's copy.
  text = edited("https://lamps.example/old", "https://lamps.example/escrow", text);
  const result = await push(text);
  assertEquals([result.updated, result.warnings], [1, [
    `${NAME}: words the site avoids for a raise: refundable, held, 3 of 5`,
  ]]);
  const row = (await h.db.initiatives.bySourceSlug("example-raise"))!;
  assert(row.raise!.notes.pledge.startsWith("Fully Refundable"));
  // Nobody but the admin who syncs is told.
  assert(!(await (await h.req("/api/initiatives/example-raise")).text()).includes("avoids"));
  h.close();
});

Deno.test("check: what an upload would do, and nothing written", async () => {
  const h = await harness({ env: { RATE_LIMIT_MODE: "off" } });
  const token = await h.mint(ADMIN, true);
  const check = async (text: string, name = NAME, as = token) => {
    const res = await h.req("/api/admin/check-content", {
      method: "POST",
      token: as,
      json: { name, text },
    });
    return { status: res.status, body: await res.json() as ContentCheck };
  };
  const { body: fresh } = await check(EXAMPLE_FILE);
  assertEquals([fresh.error, fresh.type, fresh.status, fresh.existing, fresh.words], [
    null,
    "raise",
    "pending",
    null,
    [],
  ]);
  const tags = parseInitiativeFile(EXAMPLE_FILE).raiseBody!.budget
    .flatMap((l) => [...l.tags, ...l.items.flatMap((i) => i.tags)]);
  assertEquals(fresh.missingLogos, [...new Set(tags.map((t) => tagLogoName(t.name)))]);
  assertEquals(await h.db.initiatives.bySourceSlug("example-raise"), null);

  await sync(h, EXAMPLE_FILE);
  await h.db.logos.set(fresh.missingLogos[0], "bafylogo", "x");
  const { body: again } = await check(edited("Wicks, glass", "Wicks held, glass"));
  const row = (await h.db.initiatives.bySourceSlug("example-raise"))!;
  assertEquals(again.existing, { slug: row.slug, title: row.title, status: "pending" });
  assertEquals([again.words, again.missingLogos], [["held"], fresh.missingLogos.slice(1)]);

  const { body: wrong } = await check(edited("status: pending", "status: approved"));
  assertEquals(wrong.error, "status must be pending: an admin approves a raise on the site");
  assert((await check(EXAMPLE_FILE, "notes.txt")).body.error?.includes(".md"));
  assert((await checkContent(h.db, { name: NAME, text: "x".repeat(200_001) })).error);
  assertEquals((await check(EXAMPLE_FILE, NAME, await proposerToken(h))).status, 403);
  h.close();
});

Deno.test("raise: an admin adds one on the route of every submission, private until approved", async () => {
  const h = await harness();
  const add = async (text: unknown, token?: string) =>
    await h.req("/api/initiatives", {
      method: "POST",
      token: token ?? await h.mint(ADMIN, true),
      json: { type: "raise", text },
    });
  const file = EXAMPLE_FILE.replace(/^slug: .*\n/m, "");
  assertEquals((await add(file, await proposerToken(h))).status, 403);
  const early = await h.mint(ADMIN, true);
  h.clock.now += 3600;
  assertEquals((await j(await add(file, early))).reauthenticate, true);
  for (const bad of ["", 5, "no file", file.replace("type: raise", "type: grant")]) {
    assertEquals((await add(bad)).status, 400, String(bad));
  }
  assertEquals(await h.db.initiatives.list(["pending", "approved"]), []);

  const lines: string[] = [];
  h.deps.log = (line) => void lines.push(line);
  const res = await add(file);
  assertEquals(res.status, 201);
  const { slug, status } = await j(res) as { slug: string; status: string };
  assertEquals(status, "pending");
  assert(lines.some((l) => l.includes('"raise.add"') && l.includes('"success"')));
  const row = (await h.db.initiatives.bySlug(slug))!;
  assertEquals([row.type, row.revision, row.proposer], ["raise", 1, ""]);
  const rev = (await h.db.revisions.get(row.id, 1))!;
  assertEquals([rev.source, rev.author.toLowerCase()], ["admin", ADMIN.toLowerCase()]);
  assertEquals((await h.req(`/api/initiatives/${slug}`)).status, 401);
  h.close();
});
