/** What one initiative page read costs in KV units (it polls every 15 s while open).
 * KV_UNITS=1 prints them by the kind of key that spent them. */
import { exportBackup, restoreBackup } from "../services/backup.ts";
import { MAINTENANCE_META_KEY } from "../services/maintenance.ts";
import { assert, assertEquals } from "@std/assert";
import { harness, PLAIN } from "./app-helpers.ts";
import type { KvUse } from "../db/metered.ts";
import { K } from "../db/keys.ts";
import type { Initiative, Revision } from "../db/types.ts";
import { refreshBoard } from "../services/board-job.ts";
import type { Verification } from "../chain/verify.ts";
import { minimalSubmission, revisionBody } from "./fixtures.ts";

const confirmed = (amountUsd: number, donor: string): Verification => ({
  found: true,
  pending: false,
  ok: true,
  tokenSymbol: "USDC",
  tokenAddress: "0x",
  amountRaw: "1",
  amount: 1,
  amountUsd,
  donor,
  detail: "",
});

Deno.test("initiative KV units: a page poll, signed out and in", async () => {
  const use: KvUse = { reads: 0, readUnits: 0, writes: 0, writeUnits: 0 };
  const byKey = new Map<string, number>();
  const h = await harness({
    kvMeter: (u, keys) => {
      const key = keys.find((k) => !(k[0] === "__dataset" && k[1] === "head")) ?? keys[0] ??
        ["?"];
      const k = key[0] === "__dataset"
        ? key[1] === "data" ? String(key[3]) : `__dataset/${String(key[1])}`
        : String(key[0]);
      byKey.set(k, (byKey.get(k) ?? 0) + (u.readUnits ?? 0));
      use.reads += u.reads ?? 0;
      use.readUnits += u.readUnits ?? 0;
      use.writes += u.writes ?? 0;
      use.writeUnits += u.writeUnits ?? 0;
    },
  });
  const safe = "0x" + "a1".repeat(20);
  const r = await h.db.initiatives.insert({
    ...revisionBody(minimalSubmission(100_000)),
    title: "Measured",
    status: "approved",
    goalUsd: 100_000,
    safeAddress: safe,
  });
  const first = (await h.kv.get<Revision>(K.revision(r.id, 1))).value!;
  for (let n = 2; n <= 10; n++) await h.kv.set(K.revision(r.id, n), { ...first, n });
  for (let i = 0; i < 5; i++) {
    await h.db.pledges.add(r.id, {
      company: `Company ${i}`,
      amountUsd: 5000,
      status: "pledged",
      note: "A note. ".repeat(20),
      url: "https://example.com",
      logoCid: "",
    });
  }
  for (let i = 0; i < 20; i++) {
    await h.db.donations.record(r.id, `0x${i}`, confirmed(100, `0xdonor${i}`));
  }
  h.script.tokenBalances[`USDC:${safe}`] = 100_000_000n;
  // As live for rows written before card versions began: none.
  await h.kv.delete(K.cardVersion(r.id));
  await refreshBoard(h.deps, "production");
  const token = await h.mint(PLAIN);
  const poll = async (auth?: string) => {
    const res = await h.req(`/api/initiatives/${r.slug}`, auth ? { token: auth } : undefined);
    assert(res.ok, String(res.status));
    await res.arrayBuffer();
  };
  // Warm this isolate (vote setting, balances view), as a live isolate is.
  await poll();
  await poll(token);
  const measure = async (f: () => Promise<unknown>) => {
    Object.assign(use, { reads: 0, readUnits: 0, writes: 0, writeUnits: 0 });
    byKey.clear();
    await f();
    return { ...use, byKey: Object.fromEntries(byKey) };
  };
  h.clock.now += 15;
  const out = await measure(() => poll());
  h.clock.now += 15;
  const signedIn = await measure(() => poll(token));
  if (Deno.env.get("KV_UNITS")) console.log(JSON.stringify({ out, signedIn }, null, 1));
  // Was 43 and 49 (a unit per pledge, donation and revision row), then 10 and 13 (the
  // slug index and the stored copy of the rows, read on every poll).
  assert(out.readUnits <= 7, `signed out: ${out.readUnits} read units`);
  assert(signedIn.readUnits <= 10, `signed in: ${signedIn.readUnits} read units`);
  assertEquals(out.byKey["rfp_by_slug"], undefined);
  assertEquals(out.writes, 0);

  // The copy never hides a change: each write retires it.
  const page = async () =>
    await (await h.req(`/api/initiatives/${r.slug}`)).json() as {
      pledges: unknown[];
      donations: unknown[];
      revisions: { n: number }[];
    };
  await h.db.pledges.add(r.id, {
    company: "Late",
    amountUsd: 1,
    status: "pledged",
    note: "",
    url: "",
    logoCid: "",
  });
  assertEquals((await page()).pledges.length, 6);
  await h.db.donations.record(r.id, "0xlate", confirmed(5, "0xlate"));
  assertEquals((await page()).donations.length, 21);
  await h.db.revisions.setArchived(r.id, 10, true);
  assertEquals((await page()).revisions.map((v) => v.n).includes(10), false);

  // A restore writes rows under the versions already there: they are all renewed.
  const backup = await exportBackup(h.db, () => h.clock.now);
  await h.db.revisions.setArchived(r.id, 9, true);
  assertEquals((await page()).revisions.map((v) => v.n).includes(9), false);
  await h.kv.set(K.meta(MAINTENANCE_META_KEY), { on: true });
  await restoreBackup(h.db, backup, "replace", () => h.clock.now);
  assertEquals((await page()).revisions.map((v) => v.n).includes(9), true);
  await h.kv.delete(K.meta(MAINTENANCE_META_KEY));

  // A slug the isolate knows that moved to another row is read from the index again.
  const other = await h.db.initiatives.insert({
    ...revisionBody(minimalSubmission(1_000)),
    title: "Other",
    status: "approved",
    goalUsd: 1_000,
  });
  const row = (await h.kv.get<Initiative>(K.initiative(r.id))).value!;
  const otherRow = (await h.kv.get<Initiative>(K.initiative(other.id))).value!;
  await h.kv.atomic()
    .set(K.initiative(r.id), { ...row, slug: "measured-old" })
    .set(K.initiativeBySlug("measured-old"), r.id)
    .set(K.initiative(other.id), { ...otherRow, slug: r.slug })
    .set(K.initiativeBySlug(r.slug), other.id)
    .delete(K.initiativeBySlug(other.slug))
    .commit();
  const moved = await (await h.req(`/api/initiatives/${r.slug}`)).json() as {
    initiative: { title: string };
    pledges: unknown[];
  };
  assertEquals(moved.initiative.title, "Other");
  assertEquals(moved.pledges.length, 0);
  assertEquals((await h.req(`/api/initiatives/${other.slug}`)).status, 404);
  assertEquals((await h.req("/api/initiatives/measured-old")).status, 200);
  h.close();
});
