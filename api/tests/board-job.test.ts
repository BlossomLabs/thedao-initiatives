/** The board's job: it refreshes every due Safe, shares the built board through KV, and
 * while it runs no visitor refreshes anything. */
import { assert, assertEquals } from "@std/assert";
import { ADMIN, harness, j } from "./app-helpers.ts";
import { transferLog } from "./helpers.ts";
import { TOKENS } from "../config.ts";
import { refreshBoard } from "../services/board-job.ts";
import { BOARD_JOB_STALE_SECS, boardEpoch, storeBoardData } from "../services/board-snapshot.ts";
import { buildBoardData } from "../routes/board.ts";
import { createApp } from "../app.ts";

const SAFES = [1, 2].map((n) => "0x" + String(n).repeat(40));
type Board = {
  refreshDue: boolean;
  totals: { raised: number };
  cards: {
    initiative: { goalUsd: number; title: string };
    backers: number;
    summary: { refreshDue: boolean; total: number };
    ledger: { refreshDue: boolean; updating: boolean };
  }[];
};
type H = Awaited<ReturnType<typeof harness>>;
const board = async (h: H, query = "") => await j(await h.req("/api/board" + query)) as Board;
const due = (b: Board) =>
  b.refreshDue || b.cards.some((c) => c.summary.refreshDue || c.ledger.refreshDue);
const usdc = (h: H, safe: string, usd: number) =>
  h.script.tokenBalances[`USDC:${safe}`] = BigInt(usd) * 1_000_000n;

async function seeded(env: Record<string, string> = {}) {
  const h = await harness({ env });
  const ids: string[] = [];
  for (const [i, safeAddress] of SAFES.entries()) {
    const r = await h.db.initiatives.insert({
      title: `Job ${i}`,
      summary: "s",
      status: "approved",
      goalUsd: 100,
      safeAddress,
    });
    ids.push(r.id);
    usdc(h, safeAddress, 10);
  }
  return { h, ids };
}

Deno.test("board job: only on the production timeline, and not while paused", async () => {
  const { h } = await seeded();
  for (const t of [undefined, "", "git-branch/main", "preview/x", "Production"]) {
    await refreshBoard(h.deps, t);
  }
  await h.deps.maintenance.enter(ADMIN, "");
  await refreshBoard(h.deps, "production");
  assertEquals(h.script.calls, []);
  assert(due(await board(h)));
  h.close();
});

Deno.test("board job: without it, a visitor is asked to refresh, and can", async () => {
  const { h } = await seeded();
  assert(due(await board(h)));
  assertEquals((await board(h, "?refresh=1")).totals.raised, 20);
  h.close();
});

Deno.test("board job: nobody is asked to refresh while it runs, and ?refresh=1 only reads", async () => {
  const { h } = await seeded();
  await refreshBoard(h.deps, "production");
  const b = await board(h);
  assertEquals(b.totals.raised, 20);
  assertEquals(due(b), false);
  h.script.calls.length = 0;
  usdc(h, SAFES[0], 50);
  h.clock.now += 119;
  assertEquals(due(await board(h)), false);
  assertEquals((await board(h, "?refresh=1")).totals.raised, 20);
  assertEquals(h.script.calls, []);
  h.close();
});

Deno.test("board job: each run two minutes later reads the balances again, with none falling due between", async () => {
  const { h, ids } = await seeded();
  const r = (await h.db.initiatives.get(ids[0]))!;
  await refreshBoard(h.deps, "production");
  for (let i = 1; i <= 12; i++) {
    h.clock.now += 120;
    const page = await j(await h.req(`/api/initiatives/${r.slug}`)) as {
      summary: { refreshDue: boolean };
    };
    assertEquals(page.summary.refreshDue, false);
    usdc(h, SAFES[0], 10 + i);
    await refreshBoard(h.deps, "production");
    assertEquals((await board(h)).totals.raised, 20 + i);
  }
  h.close();
});

Deno.test("board job: isolates share its board until a write drops it", async () => {
  const { h, ids } = await seeded();
  await refreshBoard(h.deps, "production");
  // Not through the API: the shared copy stands, also after an isolate's own window.
  await h.db.initiatives.update(ids[0], { goalUsd: 200 });
  h.clock.now += 6;
  const goals = (b: Board) => b.cards.map((c) => c.initiative.goalUsd).sort((a, z) => a - z);
  assertEquals(goals(await board(h)), [100, 100]);
  const other = createApp(h.deps);
  const read = async () =>
    await j(
      await other.request("http://localhost:5173/api/board", {}, {
        remoteAddr: { transport: "tcp", hostname: "203.0.113.9", port: 1 },
      }),
    ) as Board;
  assertEquals(goals(await read()), [100, 100]);
  // Through the API, on the first isolate: the other sees it after its own few seconds.
  const res = await h.req(`/api/admin/initiatives/${ids[0]}/pledges`, {
    method: "POST",
    token: await h.mint(ADMIN, true),
    json: { company: "Acme", amount: 5 },
  });
  assertEquals(res.status, 201);
  h.clock.now += 6;
  const b = await read();
  assertEquals(b.cards.reduce((n, c) => n + c.backers, 0), 1);
  assertEquals(goals(b), [100, 200]);
  h.close();
});

Deno.test("board job: a board built before a write is not shared after it", async () => {
  const { h } = await seeded();
  await refreshBoard(h.deps, "production");
  const epoch = await boardEpoch(h.deps);
  const old = await buildBoardData(h.deps, false);
  await h.db.snapshots.drop("board", "");
  await storeBoardData(h.deps, old, epoch);
  assertEquals(await h.db.snapshots.get("board", ""), null);
  await storeBoardData(h.deps, old, await boardEpoch(h.deps));
  assert(await h.db.snapshots.get("board", ""));
  h.close();
});

Deno.test("board job: once it has been down a while, visitors refresh again", async () => {
  const { h } = await seeded();
  await refreshBoard(h.deps, "production");
  h.clock.now += BOARD_JOB_STALE_SECS - 1;
  assertEquals(due(await board(h)), false);
  h.clock.now += 6;
  assert(due(await board(h)));
  usdc(h, SAFES[0], 30);
  assertEquals((await board(h, "?refresh=1")).totals.raised, 40);
  h.close();
});

Deno.test("board job: a refresh running when it was built keeps nobody polling", async () => {
  const { h, ids } = await seeded();
  await refreshBoard(h.deps, "production");
  const sync = (await h.db.meta.safeSync(ids[0]))!;
  await h.db.meta.setSafeSync(ids[0], {
    ...sync,
    updating: true,
    refreshAfter: h.clock.now + 1000,
  });
  await h.db.snapshots.drop("board", "");
  h.clock.now += 6;
  assertEquals((await board(h)).cards.some((c) => c.ledger.updating), false);
  h.close();
});

Deno.test("board job: BOARD_CACHE_SECS=0 turns it off", async () => {
  const { h } = await seeded({ BOARD_CACHE_SECS: "0" });
  await refreshBoard(h.deps, "production");
  assertEquals(h.script.calls, []);
  assert(due(await board(h)));
  h.close();
});

Deno.test("board job: a confirmed donation shows on the board at once, from either route", async () => {
  for (const pendingFirst of [false, true]) {
    const { h, ids } = await seeded();
    const tx = "0x" + "ab".repeat(32);
    const { slug } = (await h.db.initiatives.get(ids[0]))!;
    await refreshBoard(h.deps, "production");
    assertEquals((await board(h)).totals.raised, 20);
    h.script.receipts[tx] = {
      status: "0x1",
      blockNumber: "0x1f4",
      logs: [transferLog(TOKENS.USDC[0], "0x" + "44".repeat(20), SAFES[0], 25_000_000n)],
    };
    usdc(h, SAFES[0], 35);
    if (pendingFirst) h.script.head = 500;
    const res = await h.req("/api/donate/confirm", { method: "POST", json: { slug, txHash: tx } });
    assertEquals((await res.json()).status, pendingFirst ? "pending" : "confirmed");
    if (pendingFirst) {
      assertEquals((await board(h)).totals.raised, 20);
      h.script.head = 1000;
      h.clock.now += 70;
      assertEquals((await j(await h.req(`/api/donate/status/${tx}`))).status, "confirmed");
      h.clock.now += 6;
    }
    assertEquals((await board(h)).totals.raised, 45);
    h.close();
  }
});
