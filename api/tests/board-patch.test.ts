/** The board's job in logs mode, between full builds: a quiet run patches the stored board's
 * balances and ledgers, and stores it again only when something on it moved. */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { type Harness, harness, j, SAFE_ADDR } from "./app-helpers.ts";
import { transferLog } from "./helpers.ts";
import { TOKENS } from "../config.ts";
import { K } from "../db/keys.ts";
import { BOARD_FULL_BUILD_SECS, refreshBoard } from "../services/board-job.ts";
import { type DonationScanState, SCAN_STATE_KEY } from "../services/donation-scan.ts";

const USDC = TOKENS.USDC[0];
const DONOR = "0x4444444444444444444444444444444444444444";
const HEAD = 20_000_000;
const hex = (n: number) => "0x" + n.toString(16);

type Board = {
  totals: { raised: number; donations: number };
  cards: {
    initiative: { goalUsd: number };
    donations: number;
    ledger: { checkedAt: number | null };
  }[];
};
const board = async (h: Harness) => await j(await h.req("/api/board")) as Board;
const head = async (h: Harness) =>
  (await h.kv.get<{ generation: string; until: number }>(K.snapshotHead("board", ""))).value;
const usdc = (h: Harness, usd: number) =>
  h.script.tokenBalances[`USDC:${SAFE_ADDR.toLowerCase()}`] = BigInt(usd) * 1_000_000n;
/** The job's next run, two minutes on, and a visitor past their isolate's few seconds. */
const nextRun = async (h: Harness) => {
  h.clock.now += 120;
  await refreshBoard(h.deps, "production");
  h.clock.now += 6;
};

async function setup() {
  const h = await harness();
  h.script.head = HEAD;
  h.script.code[SAFE_ADDR.toLowerCase()] = "0x6080";
  h.script.deployedAt[SAFE_ADDR.toLowerCase()] = HEAD - 1000;
  const initiative = await h.db.initiatives.insert({
    title: "Patched",
    summary: "s",
    status: "approved",
    goalUsd: 1000,
    safeAddress: SAFE_ADDR,
  });
  usdc(h, 10);
  await refreshBoard(h.deps, "production");
  return { h, initiative };
}

Deno.test("board patch: a quiet run keeps the stored board and only makes it fresh again", async () => {
  const { h } = await setup();
  const before = (await head(h))!;
  await nextRun(h);
  const after = (await head(h))!;
  assertEquals(after.generation, before.generation);
  assert(after.until > before.until);
  // Long past the first copy's two and a half minutes, it is still served.
  for (let i = 0; i < 5; i++) await nextRun(h);
  assertEquals((await board(h)).totals.raised, 10);
  assertEquals((await head(h))!.generation, before.generation);
  h.close();
});

Deno.test("board patch: a quiet run keeps the board on a clock with fractions of a second", async () => {
  const { h } = await setup();
  // The live clock (Date.now() / 1000): KV takes expireIn in whole milliseconds only.
  h.clock.now += 0.4567;
  const logged: string[] = [];
  const log = h.deps.log;
  h.deps.log = (m: string) => (logged.push(m), log(m));
  await nextRun(h);
  const before = (await head(h))!;
  await nextRun(h);
  assertEquals((await head(h))!.generation, before.generation);
  assertEquals(logged.filter((m) => m.includes("extend failed")), []);
  h.close();
});

Deno.test("board patch: the last check shown is the scan's, though the board was not stored again", async () => {
  const { h } = await setup();
  await nextRun(h);
  await nextRun(h);
  const scan = (await h.db.meta.get<DonationScanState>(SCAN_STATE_KEY))!;
  assertEquals((await board(h)).cards[0].ledger.checkedAt, scan.at);
  h.close();
});

Deno.test("board patch: a balance that moved shows after the next run", async () => {
  const { h } = await setup();
  const before = (await head(h))!;
  usdc(h, 35);
  await nextRun(h);
  assertEquals((await board(h)).totals.raised, 35);
  assertNotEquals((await head(h))!.generation, before.generation);
  h.close();
});

Deno.test("board patch: a donation the scan finds builds the cards from their rows", async () => {
  const { h } = await setup();
  assertEquals((await board(h)).totals.donations, 0);
  const tx = "0x" + "b1".repeat(32);
  const log = transferLog(USDC, DONOR, SAFE_ADDR, 5_000_000n);
  h.script.logs.push({ ...log, blockNumber: hex(HEAD + 5), transactionHash: tx });
  h.script.receipts[tx] = { status: "0x1", blockNumber: hex(HEAD + 5), logs: [log] };
  h.script.txs[tx] = { to: USDC, from: DONOR, value: "0x0" };
  h.script.head = HEAD + 20;
  usdc(h, 15);
  await nextRun(h);
  const b = await board(h);
  assertEquals(b.totals.donations, 1);
  assertEquals(b.totals.raised, 15);
  h.close();
});

Deno.test("board patch: a row changed without dropping the board shows within a full build's interval", async () => {
  const { h, initiative } = await setup();
  // Not through the API, so nothing drops the stored board.
  await h.db.initiatives.update(initiative.id, { goalUsd: 2000 });
  await nextRun(h);
  assertEquals((await board(h)).cards[0].initiative.goalUsd, 1000);
  for (let t = 120; t <= BOARD_FULL_BUILD_SECS; t += 120) await nextRun(h);
  assertEquals((await board(h)).cards[0].initiative.goalUsd, 2000);
  h.close();
});

Deno.test("board diff: names the first field that moved, the ledgers' last check aside", async () => {
  const { boardDiff } = await import("../routes/board.ts");
  const card = (ledger: number, checkedAt: number) => ({
    summary: { ledger },
    ledger: { checkedAt, ok: true },
  });
  const board = (cards: unknown[]) =>
    ({ cards, totals: {}, builtAt: 1 }) as unknown as Parameters<typeof boardDiff>[0];
  assertEquals(boardDiff(board([card(1, 5)]), board([card(1, 9)])), null);
  assertEquals(boardDiff(board([card(1, 5)]), board([card(2, 5)])), "cards[0].summary.ledger");
});
