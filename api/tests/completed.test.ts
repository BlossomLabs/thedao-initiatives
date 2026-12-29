/** Milestones an admin marked completed: apart from the text, public on the page. */
import { assert, assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { ADMIN, harness, j, PLAIN } from "./app-helpers.ts";
import { minimalSubmission, revisionBody } from "./fixtures.ts";
import { parseInitiativeFile } from "../services/content.ts";
import type { Completed } from "../../shared/completed.ts";
import type { Milestone } from "../../shared/draft/types.ts";

const LINK = "https://example.org/launch";
const BY_ADMIN = { author: ADMIN, source: "admin" } as const;

async function setup() {
  const h = await harness();
  const row = await h.db.initiatives.insert({
    ...revisionBody(minimalSubmission(50_000)),
    title: "Open wallet tests",
    goalUsd: 50_000,
    status: "approved",
  });
  const NAME = row.milestones[0].name;
  const set = async (completed: unknown, token?: string) =>
    h.req(`/api/admin/initiatives/${row.id}`, {
      method: "PATCH",
      token: token ?? await h.mint(ADMIN, true),
      json: { completed },
    });
  const stored = async () => (await h.db.initiatives.get(row.id))!;
  const page = async () =>
    (await j(await h.req(`/api/initiatives/${row.slug}`))).initiative as {
      completed: Completed[];
      milestones: Milestone[];
    };
  /** Its text as it stands, with changes: what an edit sends. */
  const edit = async (over: Record<string, unknown>) => ({ ...await stored(), ...over });
  return { h, row, NAME, set, stored, page, edit };
}

Deno.test("completed: an admin marks and clears a milestone", async () => {
  const { h, NAME, set, page } = await setup();
  assertEquals((await page()).completed, []);
  assertEquals((await set(`- [x] ${NAME} | ${LINK}`)).status, 200);
  const marked = await page();
  assertEquals(marked.completed, [{ name: NAME, link: LINK }]);
  // The edit form sends these back as text: a mark is never in them.
  assertEquals([marked.milestones[0].done, marked.milestones[0].link], [false, ""]);
  assertEquals((await set(`- [ ] ${NAME}`)).status, 200);
  assertEquals((await page()).completed, []);
  h.close();
});

Deno.test("completed: wrong lines change nothing, and only admins set them", async () => {
  const { h, NAME, set, stored } = await setup();
  await set(`- [x] ${NAME} | ${LINK}`);
  for (const link of ["", " | http://example.org", " | javascript:alert(1)"]) {
    assertEquals((await set(`- [x] ${link ? NAME : "Nope"}${link}`)).status, 400);
  }
  const http = await j(await set(`- [x] ${NAME} | http://example.org`));
  assertEquals(http.error, `Milestones: “${NAME}”: The link must be https.`);
  assertEquals((await set("", await h.mint(PLAIN))).status, 403);
  assertEquals((await stored()).completed, [{ name: NAME, link: LINK }]);
  h.close();
});

Deno.test("completed: text edits never wipe a mark", async () => {
  const { h, row, NAME, set, stored, edit } = await setup();
  await set(`- [x] ${NAME} | ${LINK}`);
  const marks = [{ name: NAME, link: LINK }];
  await h.db.initiatives.revise(row.id, await edit({ summary: "A new summary." }), BY_ADMIN);
  assertEquals((await stored()).completed, marks);
  const { revision } = await h.db.initiatives.revise(
    row.id,
    await edit({ summary: "A proposer's summary." }),
    { author: PLAIN, source: "proposer" },
    () => true,
  );
  await h.db.initiatives.review(row.id, revision!.n, "accept", ADMIN);
  assertEquals((await stored()).summary, "A proposer's summary.");
  assertEquals((await stored()).completed, marks);
  h.close();
});

Deno.test("completed: a renamed milestone loses its mark in public, not for admins", async () => {
  const { h, row, NAME, set, page, edit, stored } = await setup();
  await set(`- [x] ${NAME} | ${LINK}`);
  const milestones = (await stored()).milestones.map((m, i) => i ? m : { ...m, name: "Renamed" });
  await h.db.initiatives.revise(row.id, await edit({ milestones }), BY_ADMIN);
  assertEquals((await page()).completed, []);
  const admin = await j(
    await h.req(`/api/admin/initiatives/${row.id}`, { token: await h.mint(ADMIN, true) }),
  );
  assertEquals((admin.initiative as { completed: Completed[] }).completed, [
    { name: NAME, link: LINK },
  ]);
  h.close();
});

Deno.test("completed: approved and archived only", async () => {
  const { h, row, NAME, set } = await setup();
  await h.db.initiatives.update(row.id, { status: "pending" });
  const no = await set(`- [x] ${NAME}`);
  assertEquals(no.status, 400);
  assertStringIncludes(
    String((await j(no)).error),
    "Only approved and archived initiatives have completed milestones.",
  );
  await h.db.initiatives.update(row.id, { status: "archived" });
  assertEquals((await set(`- [x] ${NAME}`)).status, 200);
  h.close();
});

Deno.test("completed: the feeds say done, right after the save", async () => {
  const { h, NAME, set } = await setup();
  const done = async () =>
    ((await j(await h.req("/api/initiatives.json"))).initiatives as {
      milestones: { done: boolean }[];
    }[])[0].milestones[0].done;
  assertEquals(await done(), false);
  await set(`- [x] ${NAME} | ${LINK}`);
  assertEquals(await done(), true);
  assertMatch(
    await (await h.req("/llms-full.txt")).text(),
    new RegExp(`^#### ${NAME} .*\\(done\\)$`, "m"),
  );
  h.close();
});

Deno.test("completed: in the .md front matter, and a sync leaves text and marks alone", async () => {
  const { h, row, NAME, set, stored } = await setup();
  const md = async () => (await h.req(`/initiative/${row.slug}.md`)).text();
  assert(!(await md()).includes("completed:"));
  await set(`- [x] ${NAME} | ${LINK}`);
  const file = await md();
  assertStringIncludes(file, `\ncompleted:\n  - [x] ${NAME} | ${LINK}\n`);
  assert(!file.includes("(done)"));
  const before = await stored();
  await h.db.initiatives.upsertContent(row.slug, parseInitiativeFile(file));
  const after = await stored();
  assertEquals([after.milestones, after.completed], [before.milestones, before.completed]);
  h.close();
});
