/** An initiative's own address: the names it can't take, how a row gets one and keeps it. */
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import routes from "../../app/routes.ts";
import { initiativePath, RESERVED_SLUGS, slugError } from "../../shared/initiative-path.ts";
import { createApp } from "../app.ts";
import { K } from "../db/keys.ts";
import { createDb } from "../db/mod.ts";
import type { Initiative } from "../db/types.ts";
import { HttpError } from "../lib/errors.ts";
import { syncContent } from "../services/content.ts";
import { voteSettingKey } from "../services/vote-active.ts";
import { type Harness, harness, j } from "./app-helpers.ts";
import { onBallot, production, setting } from "./ballot-helpers.ts";
import { EXAMPLE_FILE, insertRaise } from "./raise-fixture.ts";

const reclaim = { reclaimArchivedSlug: true };

async function withHarness(run: (h: Harness) => Promise<void>) {
  const h = await harness({ env: { RATE_LIMIT_MODE: "off" } });
  try {
    await run(h);
  } finally {
    h.close();
  }
}

async function refused(run: () => Promise<unknown>, status: number) {
  const e = await assertRejects(run, HttpError);
  assertEquals(e.status, status);
}

Deno.test("initiativePath: at the root only with an address of its own", () => {
  assertEquals(initiativePath({ slug: "example-raise", rootPath: true }), "/example-raise");
  assertEquals(initiativePath({ slug: "example-raise" }), "/initiative/example-raise");
});

Deno.test("slugError: small letters, digits, single hyphens, 3 to 40 characters, not reserved", () => {
  for (const slug of ["vote", "admin", "api", "login", "claim", "donate", "terms", "help"]) {
    assertStringIncludes(slugError(slug)!, "isn't available", slug);
  }
  for (
    const slug of ["", "ab", "Has-Caps", "a--b", "-abc", "abc-", "a b c", "abc\n", "a".repeat(41)]
  ) assert(slugError(slug), JSON.stringify(slug));
  for (const slug of ["example-raise", "abc", "2028", "a".repeat(40)]) {
    assertEquals(slugError(slug), null, slug);
  }
});

Deno.test("reserved names: every page, server route and public file is among them", async () => {
  const names = new Set<string>();
  const add = (path: string) => {
    // A file counts without its extension too: /wallets beside wallets.json misleads.
    const first = path.replace(/^\//, "").split("/")[0];
    for (const name of [first, first.replace(/\.[a-z]+$/, "")]) {
      if (/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) names.add(name);
    }
  };
  for (const r of routes) if (r.path) add(r.path);
  for await (const f of Deno.readDir(new URL("../../public", import.meta.url))) add(f.name);
  await withHarness((h) => {
    const site = {
      policy: { enforced: "", reportOnly: "" },
      version: null,
      serve: () => Promise.resolve(new Response("")),
    };
    for (const r of createApp(h.deps, undefined, site).routes) add(r.path);
    return Promise.resolve();
  });
  // It read all three.
  for (const name of ["withdrawals", "healthz", "avatars", "initiative", "llms-full"]) {
    assert(names.has(name), name);
  }
  assertEquals([...names].filter((n) => !RESERVED_SLUGS.has(n)), []);
});

Deno.test("setSlug: the old address still finds the row, and its Safe salt is saved", async () => {
  await withHarness(async (h) => {
    const old = await h.db.initiatives.insert({ title: "Lamps", status: "approved" });
    const legacy: Initiative = { ...old };
    delete legacy.safeDeploymentKey;
    await h.kv.set(K.initiative(old.id), legacy);
    const row = await h.db.initiatives.setSlug(old.id, "harbour-lamps");
    assertEquals([row.slug, row.rootPath, row.safeDeploymentKey], ["harbour-lamps", true, "lamps"]);
    assertEquals(await h.db.initiatives.bySlug("harbour-lamps"), row);
    assertEquals(await h.db.initiatives.bySlug("lamps"), row);
    const card = (await h.db.initiatives.cards("approved"))[0];
    assertEquals([card.slug, card.rootPath], ["harbour-lamps", true]);
    const page = (await j(await h.req("/api/initiatives/lamps"))).initiative as Initiative;
    assertEquals([page.slug, page.rootPath], ["harbour-lamps", true]);
    // Again: nothing to do. Another one: both old addresses still work.
    assertEquals(await h.db.initiatives.setSlug(old.id, "harbour-lamps"), row);
    await h.db.initiatives.setSlug(old.id, "coast-lamps");
    for (const slug of ["lamps", "harbour-lamps", "coast-lamps"]) {
      assertEquals((await h.db.initiatives.bySlug(slug))?.id, old.id, slug);
    }
    // And it can go back, or keep its slug and only move to the root.
    assertEquals((await h.db.initiatives.setSlug(old.id, "harbour-lamps")).slug, "harbour-lamps");
    const other = await h.db.initiatives.insert({ title: "Night boats" });
    assertEquals(
      initiativePath(await h.db.initiatives.setSlug(other.id, "night-boats")),
      "/night-boats",
    );
  });
});

Deno.test("setSlug: refuses a bad name, and one another row has or had", async () => {
  await withHarness(async (h) => {
    const row = await h.db.initiatives.insert({ title: "Lamps" });
    await refused(() => h.db.initiatives.setSlug(row.id, "admin"), 400);
    await h.db.initiatives.insert({ title: "Night boats" });
    await refused(() => h.db.initiatives.setSlug(row.id, "night-boats"), 409);
    // An alias of another row.
    const moved = await h.db.initiatives.insert({ title: "Old pier" });
    await h.db.initiatives.setSlug(moved.id, "new-pier");
    await refused(() => h.db.initiatives.setSlug(row.id, "old-pier"), 409);
    // Released: nothing holds it now, but old links meant another initiative.
    const gone = await h.db.initiatives.insert(
      { title: "New name", status: "archived" },
      "old-name",
    );
    await h.db.initiatives.unarchive(gone.id);
    assertEquals(await h.db.initiatives.bySlug("old-name"), null);
    await refused(() => h.db.initiatives.setSlug(row.id, "old-name"), 409);
    assertEquals(await h.db.initiatives.get(row.id), row);
  });
});

Deno.test("setSlug: nothing moves to or from an address on the production ballot", async () => {
  await withHarness(async (h) => {
    const { slug } = await onBallot(h);
    const listed = (await h.db.initiatives.bySlug(slug))!;
    await refused(() => h.db.initiatives.setSlug(listed.id, "example-raise"), 409);
    const row = await h.db.initiatives.insert({ title: "Lamps" });
    // The round's slug, although no row has it now.
    await h.db.meta.set(
      voteSettingKey("production"),
      setting(production([listed.safeAddress], { slugs: ["seen-on-ballot"] })),
    );
    await refused(() => h.db.initiatives.setSlug(row.id, "seen-on-ballot"), 409);
    assertEquals((await h.db.initiatives.setSlug(row.id, "harbour-lamps")).rootPath, true);
    // Nor does a new file get it.
    const res = await syncContent(h.db, [{
      name: "second.md",
      text: EXAMPLE_FILE.replace("slug: example-raise", "slug: seen-on-ballot"),
    }]);
    assertEquals([res.created, res.errors.length], [0, 1]);
    assertStringIncludes(res.errors[0], "has or had");
  });
});

Deno.test("archive and restore: a row keeps its own address, and no submission takes it", async () => {
  using kv = await Deno.openKv(":memory:");
  const db = createDb(kv);
  const first = await db.initiatives.insert({ title: "Harbour lamps", status: "approved" });
  await db.initiatives.setSlug(first.id, "harbour-lamps");
  const same = () =>
    db.initiatives.insert({ title: "Harbour lamps" }, undefined, undefined, reclaim);
  const archived = await db.initiatives.update(first.id, { status: "archived" });
  assertEquals((await same()).slug, "harbour-lamps-2");
  assertEquals(await db.initiatives.get(first.id), archived);
  const back = await db.initiatives.unarchive(first.id);
  assertEquals([back.status, initiativePath(back)], ["approved", "/harbour-lamps"]);
  assertEquals((await same()).slug, "harbour-lamps-3");
  // Its title says something else, and its first address is an alias: both stay.
  const moved = await db.initiatives.insert({ title: "Old pier", status: "archived" });
  await db.initiatives.setSlug(moved.id, "new-pier");
  assertEquals(
    (await db.initiatives.insert({ title: "Old pier" }, undefined, undefined, reclaim))
      .slug,
    "old-pier-2",
  );
  assertEquals((await db.initiatives.unarchive(moved.id)).slug, "new-pier");
  assertEquals((await db.initiatives.bySlug("old-pier"))?.id, moved.id);
});

Deno.test("sync: the file's address is given on creation, and never changed by it later", async () => {
  await withHarness(async (h) => {
    // The file has another name than the address.
    const file = (text: string) => syncContent(h.db, [{ name: "lamps-2028.md", text }]);
    assertEquals(await file(EXAMPLE_FILE), {
      created: 1,
      updated: 0,
      backers: 0,
      errors: [],
      kept: [],
      warnings: [],
    });
    const row = (await h.db.initiatives.bySlug("example-raise"))!;
    assertEquals(initiativePath(row), "/example-raise");
    assertEquals("customSlug" in row, false);
    assertEquals((await h.db.initiatives.bySourceSlug("lamps-2028"))?.id, row.id);
    assertEquals(await h.db.initiatives.bySlug("lamps-2028"), null);
    for (const line of ["slug: other-raise\n", "slug: admin\n", ""]) {
      const res = await file(EXAMPLE_FILE.replace("slug: example-raise\n", line));
      assertEquals([res.updated, res.errors], [1, []], line);
    }
    assertEquals((await h.db.initiatives.get(row.id))?.slug, "example-raise");
    // A file named like the address is another initiative's, not this one's.
    const other = await syncContent(h.db, [{
      name: "example-raise.md",
      text: EXAMPLE_FILE.replace("slug: example-raise\n", "").replace("Example raise", "Other"),
    }]);
    assertStringIncludes(other.errors[0], "already exists");
    assertEquals((await h.db.initiatives.get(row.id))?.title, "Example raise");
  });
});

Deno.test("sync: a reserved, bad or taken address is an error, and nothing is written", async () => {
  await withHarness(async (h) => {
    await insertRaise(h);
    for (
      const [slug, why] of [
        ["vote", "isn't available"],
        ["Example", "small letters"],
        ["", "small letters"],
        ["example-raise", "has or had"],
      ]
    ) {
      const text = EXAMPLE_FILE.replace("slug: example-raise", `slug: ${slug}`);
      const res = await syncContent(h.db, [{ name: "second.md", text }]);
      assertEquals([res.created, res.errors.length], [0, 1], slug);
      assertStringIncludes(res.errors[0], "second.md: slug: ");
      assertStringIncludes(res.errors[0], why);
    }
    assertEquals((await h.db.initiatives.list(["pending"])).length, 1);
  });
});
