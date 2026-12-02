/** What reading an initiative's comments costs in KV units. KV_UNITS=1 prints each read. */
import { assert, assertEquals } from "@std/assert";
import { K } from "../db/keys.ts";
import { exportBackup, restoreBackup } from "../services/backup.ts";
import { MAINTENANCE_META_KEY } from "../services/maintenance.ts";
import { harness, PLAIN } from "./app-helpers.ts";
import type { KvUse } from "../db/metered.ts";
import { minimalSubmission, revisionBody } from "./fixtures.ts";

Deno.test("comments KV units: a page's comments and their experts", async () => {
  const use: KvUse & { keys: string[] } = {
    reads: 0,
    readUnits: 0,
    writes: 0,
    writeUnits: 0,
    keys: [],
  };
  const h = await harness({
    kvMeter: (u, keys) => {
      use.reads += u.reads ?? 0;
      use.readUnits += u.readUnits ?? 0;
      use.writes += u.writes ?? 0;
      use.writeUnits += u.writeUnits ?? 0;
      if (u.reads || u.writes) {
        use.keys.push(
          `${u.writes ? "W" : "R"}${u.writes ? u.writeUnits : u.readUnits} ` +
            keys.map((k) => k.map(String).slice(0, 3).join("/")).join(" , "),
        );
      }
    },
  });
  const r = await h.db.initiatives.insert({
    ...revisionBody(minimalSubmission(100_000)),
    title: "Talked about",
    status: "approved",
    goalUsd: 100_000,
  });
  for (let i = 0; i < 10; i++) {
    await h.db.comments.create({
      rfpId: r.id,
      parentId: null,
      type: "other",
      body: "A thoughtful comment. ".repeat(20),
      address: `0x${String(i).padStart(40, "0")}`,
      displayName: `Commenter ${i}`,
      email: "",
      status: "published",
      aiSummary: "",
      roles: [],
    } as never);
  }
  // As live: comments written before versions began have none.
  await h.kv.delete(K.commentsVersion(r.id));
  const token = await h.mint(PLAIN);
  const read = async (path: string, auth?: string) => {
    const res = await h.req(path, auth ? { token: auth } : undefined);
    assert(res.ok, `${path} ${res.status}`);
    await res.arrayBuffer();
  };
  const paths = [
    `/api/initiatives/${r.slug}/comments`,
    `/api/initiatives/${r.slug}/comments/experts`,
  ];
  for (const p of paths) await read(p);
  for (const p of paths) await read(p, token);
  const out: Record<string, unknown> = {};
  for (const auth of [undefined, token]) {
    for (const p of paths) {
      h.clock.now += 15;
      Object.assign(use, { reads: 0, readUnits: 0, writes: 0, writeUnits: 0, keys: [] });
      await read(p, auth);
      out[`${auth ? "in" : "out"} ${p.split("/").slice(-1)[0]}`] = { ...use };
    }
  }
  if (Deno.env.get("KV_UNITS")) console.log(JSON.stringify(out, null, 1));
  const units = (k: string) => (out[k] as KvUse).readUnits;
  // Were 16, 15, 41 and 19 at ten comments: a unit per comment, and a signed-in reader's
  // votes a unit per comment again (after listing them twice).
  assert(units("out comments") <= 7, `signed out comments: ${units("out comments")}`);
  assert(units("out experts") <= 6, `signed out experts: ${units("out experts")}`);
  assert(units("in comments") <= 13, `signed in comments: ${units("in comments")}`);
  assert(units("in experts") <= 10, `signed in experts: ${units("in experts")}`);

  type Page = {
    entries: { id: string; votes: number; myvote?: number; featured?: number }[];
  };
  const page = async (auth?: string) =>
    await (await h.req(paths[0], auth ? { token: auth } : undefined)).json() as Page;
  // A new comment, a vote and moderation each show on the next read.
  const late = await h.db.comments.create({
    rfpId: r.id,
    parentId: null,
    type: "other",
    body: "Late",
    address: "",
    displayName: "Late",
    email: "",
    status: "published",
    aiSummary: "",
    roles: [],
  } as never);
  assertEquals((await page()).entries.length, 11);
  const first = (await page(token)).entries[0];
  await h.db.comments.setVote(first.id, PLAIN, 1);
  const voted = (await page(token)).entries.find((e) => e.id === first.id)!;
  assertEquals([voted.votes, voted.myvote], [first.votes + 1, 1]);
  await h.db.comments.set(late.id, { status: "hidden" } as never);
  assertEquals((await page()).entries.length, 10);

  // A restore writes rows under the versions already there: they are all renewed.
  const backup = await exportBackup(h.db, () => h.clock.now);
  const target = (await page()).entries[0].id;
  await h.db.comments.set(target, { featured: 1, featuredAt: h.clock.now });
  assertEquals((await page()).entries.find((e) => e.id === target)?.featured, 1);
  await h.kv.set(K.meta(MAINTENANCE_META_KEY), { on: true });
  await restoreBackup(h.db, backup, "replace", () => h.clock.now);
  assertEquals((await page()).entries.find((e) => e.id === target)?.featured, 0);
  h.close();
});
