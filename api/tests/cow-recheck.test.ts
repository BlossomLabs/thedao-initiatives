import { assertEquals } from "@std/assert";
import { harness, SAFE_ADDR } from "./app-helpers.ts";
import { transferLog } from "./helpers.ts";
import { COW_SETTLEMENT, TOKENS } from "../config.ts";
import { eventTopic } from "../chain/keccak.ts";
import { recheckCowDonations } from "../services/cow-recheck.ts";

const OWNER = "0x" + "77".repeat(20);
const topic = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
const hash = (n: number) => "0x" + String(n).repeat(64);

async function setup() {
  const h = await harness();
  h.script.head = 1000;
  const initiative = await h.db.initiatives.insert({
    title: "Swapped",
    status: "approved",
    goalUsd: 1000,
    safeAddress: SAFE_ADDR,
  });
  /** A CoW fill of `owner`'s order that paid the Safe, credited before swaps were told apart. */
  const fill = async (n: number, owner: string, donor = COW_SETTLEMENT) => {
    const tx = hash(n);
    const raw = 2660n * 10n ** 18n;
    h.script.receipts[tx] = {
      status: "0x1",
      blockNumber: "0x64",
      logs: [
        {
          address: COW_SETTLEMENT,
          topics: [
            eventTopic("Trade(address,address,address,uint256,uint256,uint256,bytes)"),
            topic(owner),
          ],
          data: "0x",
        },
        transferLog(TOKENS.DAI[0], COW_SETTLEMENT, SAFE_ADDR, raw),
      ],
    };
    h.script.txs[tx] = { to: COW_SETTLEMENT, from: OWNER, value: "0x0" };
    await h.db.donations.record(initiative.id, tx, {
      found: true,
      pending: false,
      ok: true,
      tokenSymbol: "DAI",
      tokenAddress: TOKENS.DAI[0],
      amountRaw: raw.toString(),
      amount: 2660,
      amountUsd: 2660,
      donor,
      detail: "verified",
    });
  };
  const status = async (n: number) => (await h.db.donations.get(initiative.id, hash(n)))!.status;
  return { h, fill, status };
}

Deno.test("CoW recheck: the initiative's own fills become swaps, a donor's order stays, once", async () => {
  const { h, fill, status } = await setup();
  try {
    await fill(1, SAFE_ADDR);
    await fill(2, OWNER);
    await fill(3, SAFE_ADDR, OWNER); // Not credited to the settlement contract: not looked at.
    assertEquals(await recheckCowDonations(h.deps), { swaps: 1, kept: 1, waiting: 0 });
    assertEquals([await status(1), await status(2), await status(3)], [
      "swap",
      "confirmed",
      "confirmed",
    ]);
    h.script.calls.length = 0;
    await fill(4, SAFE_ADDR);
    assertEquals(await recheckCowDonations(h.deps), null, "done: it never runs again");
    assertEquals(h.script.calls, []);
    assertEquals(await status(4), "confirmed");
  } finally {
    h.close();
  }
});

Deno.test("CoW recheck: a row the chain can't answer for yet is tried again on the next run", async () => {
  const { h, fill, status } = await setup();
  try {
    await fill(1, SAFE_ADDR);
    await fill(2, SAFE_ADDR);
    const receipt = h.script.receipts[hash(2)];
    delete h.script.receipts[hash(2)];
    assertEquals(await recheckCowDonations(h.deps), { swaps: 1, kept: 0, waiting: 1 });
    assertEquals(await status(2), "confirmed");
    h.script.receipts[hash(2)] = receipt;
    assertEquals(await recheckCowDonations(h.deps), { swaps: 1, kept: 0, waiting: 0 });
    assertEquals([await status(1), await status(2)], ["swap", "swap"]);
    assertEquals(await recheckCowDonations(h.deps), null);
  } finally {
    h.close();
  }
});
