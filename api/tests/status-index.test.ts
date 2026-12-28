/** The per-status card index (#47): what the board and the daily refresh read instead of every row. */
import { assert, assertEquals } from "@std/assert";
import { harness } from "./app-helpers.ts";
import { cardRow } from "../db/initiatives.ts";
import { K, STATUS_INDEX } from "../db/keys.ts";
import { exportBackup, restoreBackup } from "../services/backup.ts";
import type { InitiativeStatus } from "../db/types.ts";

type H = Awaited<ReturnType<typeof harness>>;
const STATUSES: InitiativeStatus[] = ["pending", "approved", "rejected", "archived"];
const scanned = async (h: H, s: InitiativeStatus) =>
  (await h.db.initiatives.list([s])).map(cardRow);
const indexed = (h: H, s: InitiativeStatus) => h.db.initiatives.cards(s);
async function sameAsScan(h: H, when: string) {
  for (const s of STATUSES) assertEquals(await indexed(h, s), await scanned(h, s), `${when}: ${s}`);
}

Deno.test("status index: cards(status) equals a full scan after every kind of write", async () => {
  const h = await harness();
  const a = await h.db.initiatives.insert({
    title: "A",
    summary: "a",
    status: "approved",
    goalUsd: 10,
  });
  const b = await h.db.initiatives.insert({
    title: "B",
    summary: "b",
    status: "pending",
    goalUsd: 20,
  });
  await sameAsScan(h, "insert");
  await h.db.initiatives.update(a.id, { goalUsd: 15, sortRank: 1 });
  await sameAsScan(h, "field patch");
  await h.db.initiatives.retag(a.id, ["opsec"], { author: "", source: "admin" });
  await sameAsScan(h, "retag");
  await h.db.initiatives.update(b.id, { status: "approved", approvedAt: h.clock.now });
  await sameAsScan(h, "status move");
  await h.db.initiatives.revise(a.id, { title: "A renamed", summary: "a2", details: "" }, {
    author: "",
    source: "admin",
  });
  await sameAsScan(h, "revise");
  await h.db.initiatives.update(a.id, { status: "archived" });
  await sameAsScan(h, "archive");
  await h.db.initiatives.unarchive(a.id);
  await sameAsScan(h, "unarchive");
  await h.db.initiatives.update(a.id, { status: "archived" });
  // A new submission reclaims the archived slug: the old row moves to an archive slug.
  const c = await h.db.initiatives.insert({ title: "A", summary: "c" }, undefined, undefined, {
    reclaimArchivedSlug: true,
  });
  assertEquals(c.slug, "a");
  await sameAsScan(h, "reclaim");
  await h.db.initiatives.upsertContent("a-file", {
    title: "From a file",
    summary: "f",
    details: "",
    goalUsd: 30,
    discourseUrl: "",
    status: "approved",
    sortRank: null,
    type: "rfp",
    durationMonths: null,
    recipientTeam: "",
    recipientUrl: "",
    topup: false,
    milestoneReviewer: "",
  });
  await sameAsScan(h, "content upsert");
  h.close();
});

Deno.test("status index: rows from before the index are indexed on the first read, then the index is the source", async () => {
  const h = await harness();
  const r = await h.db.initiatives.insert({
    title: "Old",
    summary: "o",
    status: "approved",
    goalUsd: 10,
  });
  // As a database written before the index existed: no entry, no built mark.
  await h.kv.delete(K.initiativeByStatus("approved", r.id));
  await h.kv.delete(K.meta(STATUS_INDEX));
  assertEquals((await indexed(h, "approved")).map((x) => x.id), [r.id]);
  // A row that slips past the repo is not on the board: the index, not the scan, is read.
  await h.kv.set(K.initiative("raw"), { ...r, id: "raw", slug: "raw" });
  assertEquals((await indexed(h, "approved")).map((x) => x.id), [r.id]);
  assertEquals((await scanned(h, "approved")).length, 2);
  h.close();
});

Deno.test("status index: more rows than one commit can check are all indexed", async () => {
  const h = await harness();
  for (let i = 0; i < 101; i++) await h.db.initiatives.insert({ title: `Row ${i}` });
  await h.kv.delete(K.meta(STATUS_INDEX));
  assertEquals((await indexed(h, "pending")).length, 101);
  const mark = (await h.kv.get<{ until: number }>(K.meta(STATUS_INDEX))).value!;
  assertEquals(mark.until, h.clock.now + 3600, "it is whole");
  await sameAsScan(h, "rebuilt");
  h.close();
});

Deno.test("status index: while one instance rebuilds it, another never trusts the half-built index", async () => {
  const h = await harness();
  for (const title of ["One", "Two", "Three"]) {
    await h.db.initiatives.insert({ title, summary: "s", status: "approved", goalUsd: 10 });
  }
  await indexed(h, "approved");
  const mark = K.meta(STATUS_INDEX);
  const built = (await h.kv.get(mark)).value;
  const titles = async () => (await indexed(h, "approved")).map((x) => x.title).toSorted();
  /** Runs `then` before every commit of the read `run`, but for its own. */
  const during = async (run: () => Promise<unknown>, then: () => Promise<void>) => {
    const atomic = h.db.kv.atomic.bind(h.db.kv);
    let inside = false;
    let commits = 0;
    h.db.kv.atomic = () => {
      const op = atomic();
      const commit = op.commit.bind(op);
      op.commit = async () => {
        if (!inside) {
          inside = true;
          commits++;
          await then();
          inside = false;
        }
        return await commit();
      };
      return op;
    };
    await run();
    h.db.kv.atomic = atomic;
    return commits;
  };
  const all = ["One", "Three", "Two"];
  // `built` is what an instance of the same version trusts: gone before the first entry is.
  await h.kv.set(mark, 1);
  const marks: unknown[] = [];
  const commits = await during(titles, async () => {
    marks.push((await h.kv.get(mark)).value);
    if (marks.length > 1) assertEquals(await titles(), all, `commit ${marks.length}`);
  });
  assert(commits >= 4, "the claim, the old entries, the new ones, the mark");
  assertEquals(marks[0], 1);
  for (const m of marks.slice(1)) assert("rebuilding" in (m as object), JSON.stringify(m));
  assertEquals((await h.kv.get(mark)).value, built);
  await sameAsScan(h, "rebuilt");

  // One that stopped halfway is taken over a minute later, and can't write any more.
  await h.kv.set(mark, 1);
  let n = 0;
  await during(titles, async () => {
    if (++n !== 3) return;
    h.clock.now += 61;
    assertEquals(await titles(), all);
    assertEquals(
      (await h.kv.get(mark)).value,
      { until: h.clock.now + 3600 },
      "the second one finished",
    );
  });
  assertEquals((await h.kv.get(mark)).value, { until: h.clock.now + 3600 });
  await sameAsScan(h, "taken over");
  h.close();
});

Deno.test("status index: a restore drops the built mark so the index is rebuilt from the restored rows", async () => {
  const h = await harness();
  const r = await h.db.initiatives.insert({
    title: "Kept",
    summary: "k",
    status: "approved",
    goalUsd: 10,
  });
  await indexed(h, "approved");
  const file = await exportBackup(h.db, h.deps.now);
  // The live database moved on since the file was taken.
  await h.db.initiatives.update(r.id, { status: "archived" });
  await h.db.kv.set(["meta", "maintenance"], { on: true });
  await restoreBackup(h.db, file, "replace", h.deps.now);
  assertEquals((await h.kv.get(K.meta(STATUS_INDEX))).value, null);
  assertEquals((await indexed(h, "approved")).map((x) => x.id), [r.id]);
  assertEquals(await indexed(h, "archived"), []);
  h.close();
});

Deno.test("status index: cards carry the grant's recipient team; an index from before it is rebuilt", async () => {
  const h = await harness({ env: { BOARD_CACHE_SECS: "0" } });
  const grant = await h.db.initiatives.insert({
    title: "A grant",
    summary: "g",
    status: "approved",
    goalUsd: 10,
    type: "grant",
    recipientTeam: "Trail of Bits",
  });
  await h.db.initiatives.insert({
    title: "An RFP",
    summary: "r",
    status: "approved",
    goalUsd: 10,
    type: "rfp",
    recipientTeam: "ignored for an rfp",
  });
  // An index built before the team was a card field: its entries lack it, its mark is 1.
  await h.db.initiatives.cards("approved");
  const { recipientTeam: _, ...old } = (await h.kv.get<Record<string, unknown>>(
    K.initiativeByStatus("approved", grant.id),
  )).value!;
  await h.kv.set(K.initiativeByStatus("approved", grant.id), old);
  await h.kv.set(K.meta(STATUS_INDEX), 1);

  const board = await (await h.req("/api/board")).json() as {
    cards: { initiative: { title: string; recipientTeam: string } }[];
  };
  const team = (t: string) => board.cards.find((c) => c.initiative.title === t)!.initiative;
  assertEquals(team("A grant").recipientTeam, "Trail of Bits");
  assertEquals(team("An RFP").recipientTeam, "");
  h.close();
});

/** What an instance of the version before does with its own index: entries, then its mark. */
async function oldIndex(h: H, rows: { id: string; status: string }[]) {
  await h.kv.set(K.meta("rfp_by_status"), 4);
  for (const r of rows) await h.kv.set(["rfp_by_status", r.status, r.id], { id: r.id });
}
const oldEntries = async (h: H) =>
  (await Array.fromAsync(h.kv.list({ prefix: ["rfp_by_status"] }))).length;

Deno.test("status index: an instance of the version before can't empty it during a deploy", async () => {
  const h = await harness();
  const rows = [];
  for (const title of ["One", "Two", "Three"]) {
    rows.push(await h.db.initiatives.insert({ title, status: "approved", goalUsd: 10 }));
  }
  await oldIndex(h, rows);
  assertEquals((await indexed(h, "approved")).length, 3);
  // The old one finds a mark it doesn't know, or none: it deletes its entries and stops there.
  await h.kv.set(K.meta("rfp_by_status"), 5);
  for (const r of rows) await h.kv.delete(["rfp_by_status", "approved", r.id]);
  assertEquals((await indexed(h, "approved")).length, 3);
  assertEquals((await h.kv.get(K.meta("rfp_by_status"))).value, 5, "nor is the old one's touched");
  h.close();
});

Deno.test("status index: built again an hour later, with what the version before wrote meanwhile", async () => {
  const h = await harness();
  const a = await h.db.initiatives.insert({ title: "A", status: "approved", goalUsd: 10 });
  const b = await h.db.initiatives.insert({ title: "B", status: "approved", goalUsd: 10 });
  await oldIndex(h, [a, b]);
  await indexed(h, "approved");
  // The old one archives a row: the row changes, this index doesn't hear of it.
  await h.kv.set(K.initiative(b.id), { ...b, status: "archived" });
  h.clock.now += 3599;
  assertEquals((await indexed(h, "approved")).length, 2);
  assertEquals(await oldEntries(h), 2, "kept while the old one may still run");
  // Nobody trusts it any more, and it is taken apart only once those who did have answered.
  const first = (await h.kv.get(K.meta(STATUS_INDEX))).value;
  h.clock.now += 1;
  await sameAsScan(h, "just over");
  assertEquals((await h.kv.get(K.meta(STATUS_INDEX))).value, first);
  h.clock.now += 10;
  await sameAsScan(h, "an hour later");
  assertEquals((await h.kv.get(K.meta(STATUS_INDEX))).value, 5);
  assertEquals(await indexed(h, "archived"), [cardRow({ ...b, status: "archived" })]);
  // The old copy goes with it: a version that reads it would build its own again.
  assertEquals(await oldEntries(h), 0);
  assertEquals((await h.kv.get(K.meta("rfp_by_status"))).value, null);
  h.clock.now += 7200;
  await h.kv.set(K.initiative("raw"), { ...a, id: "raw", slug: "raw" });
  assertEquals((await indexed(h, "approved")).length, 1, "for good: the index is the source");
  h.close();
});
