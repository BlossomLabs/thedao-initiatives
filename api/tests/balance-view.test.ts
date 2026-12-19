/** The board's job keeps every Safe's balances in one value (funding.ts refreshView). */
import { assert, assertEquals } from "@std/assert";
import { harness, SAFE_ADDR } from "./app-helpers.ts";
import { K } from "../db/keys.ts";
import { type CachedBalances, mergeBalances, type SafeBalances } from "../services/funding.ts";

const balances = (usd: number, at: number): SafeBalances => ({
  usd,
  holdings: [{ symbol: "USDC", amount: usd, usd }],
  at,
});

Deno.test("balance view: the newer read wins, and it is fresh while either says so", () => {
  const own: CachedBalances = { value: balances(10, 100), refreshAfter: 150 };
  const checked = { at: 300, ttlSecs: 180 };
  // The view's read is older: the Safe's own key (a donation just refreshed it) wins.
  assertEquals(mergeBalances(own, balances(5, 50), checked), {
    value: balances(10, 100),
    refreshAfter: 480,
    readAt: 100,
  });
  assertEquals(mergeBalances(own, balances(20, 200), checked)?.value?.usd, 20);
  assertEquals(mergeBalances(null, balances(20, 200), checked)?.refreshAfter, 480);
  // Without the job, each Safe's own key is all there is.
  assertEquals(mergeBalances(own, undefined, null), own);
  assertEquals(mergeBalances(own, balances(20, 200), null), own);
});

Deno.test("balance view: the job writes it only when a balance moved, and no Safe's own key", async () => {
  const written: string[] = [];
  const h = await harness({
    kvMeter: (u, keys) => {
      if (u.writes) written.push(...keys.map((k) => String(k[0] === "__dataset" ? k[3] : k[0])));
    },
  });
  const safe = SAFE_ADDR.toLowerCase();
  const run = () => h.deps.funding.refreshMany([SAFE_ADDR], { ttlSecs: 180, view: true });
  h.script.tokenBalances[`USDC:${safe}`] = 10_000_000n;
  assertEquals((await run()).get(safe)?.value?.usd, 10);
  assert(written.includes("safe_balances_view"));
  assert(!written.includes("safe_balances"));

  written.length = 0;
  h.clock.now += 120;
  await run();
  assertEquals(written, ["safe_balances_checked"]);

  h.clock.now += 120;
  h.script.tokenBalances[`USDC:${safe}`] = 25_000_000n;
  assertEquals((await run()).get(safe)?.value?.usd, 25);
  assert(written.includes("safe_balances_view"));
  // Every reader sees it, fresh until the job's next run is overdue.
  assertEquals(await h.deps.funding.balances(SAFE_ADDR), balances(25, h.clock.now));
  const snap = (await h.deps.funding.snapshots([SAFE_ADDR])).get(safe)!;
  assertEquals(snap.refreshAfter, h.clock.now + 180);
  assertEquals((await h.kv.get(K.safeBalances(safe))).value, null);
  h.close();
});

Deno.test("balance view: an isolate reads the whole view only when the job changed it", async () => {
  const read: string[] = [];
  const h = await harness({
    kvMeter: (u, keys) => {
      if (u.reads) read.push(...keys.map((k) => String(k[0])));
    },
  });
  const safe = SAFE_ADDR.toLowerCase();
  const job = () => h.deps.funding.refreshMany([SAFE_ADDR], { ttlSecs: 180, view: true });
  // Another isolate: its own copy of the funding service, on the same KV.
  const { createFunding } = await import("../services/funding.ts");
  const other = createFunding(h.deps);
  const views = () => read.filter((k) => k === "safe_balances_view").length;
  h.script.tokenBalances[`USDC:${safe}`] = 10_000_000n;
  await job();
  read.length = 0;
  assertEquals((await other.balances(SAFE_ADDR))?.usd, 10);
  assertEquals((await other.balances(SAFE_ADDR))?.usd, 10);
  assertEquals(views(), 1);
  // A quiet run keeps the stamp's version: still no read of the view.
  h.clock.now += 120;
  await job();
  read.length = 0;
  assertEquals((await other.balances(SAFE_ADDR))?.usd, 10);
  assertEquals(views(), 0);
  // A moved balance changes it: read once, then reused.
  h.clock.now += 120;
  h.script.tokenBalances[`USDC:${safe}`] = 30_000_000n;
  await job();
  read.length = 0;
  assertEquals((await other.balances(SAFE_ADDR))?.usd, 30);
  assertEquals((await other.balances(SAFE_ADDR))?.usd, 30);
  assertEquals(views(), 1);
  h.close();
});
