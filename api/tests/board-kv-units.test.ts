/** What the board costs in Deno Deploy's KV units at the live site's size (116 initiatives):
 * the job every two minutes, and a visitor's read while it runs. KV_UNITS=1 prints them,
 * by the kind of key that spent them. */
import { assert } from "@std/assert";
import { harness } from "./app-helpers.ts";
import type { KvUse } from "../db/metered.ts";
import { refreshBoard } from "../services/board-job.ts";
import type { Verification } from "../chain/verify.ts";

const INITIATIVES = 116;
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

async function site() {
  const use: KvUse = { reads: 0, readUnits: 0, writes: 0, writeUnits: 0 };
  const byKey = new Map<string, KvUse>();
  const h = await harness({
    kvMeter: (u, keys) => {
      // An atomic write checks the dataset's head first: name it by what it writes.
      const key = keys.find((k) => !(k[0] === "__dataset" && k[1] === "head")) ?? keys[0] ??
        ["?"];
      // Durable keys live under the dataset's head: name them by what they hold.
      const k = key[0] === "__dataset"
        ? key[1] === "data" ? String(key[3]) : `__dataset/${String(key[1])}`
        : String(key[0]);
      const b = byKey.get(k) ?? { reads: 0, readUnits: 0, writes: 0, writeUnits: 0 };
      b.reads += u.reads ?? 0;
      b.readUnits += u.readUnits ?? 0;
      b.writes += u.writes ?? 0;
      b.writeUnits += u.writeUnits ?? 0;
      byKey.set(k, b);
      use.reads += u.reads ?? 0;
      use.readUnits += u.readUnits ?? 0;
      use.writes += u.writes ?? 0;
      use.writeUnits += u.writeUnits ?? 0;
    },
  });
  for (let i = 0; i < INITIATIVES; i++) {
    const safe = "0x" + (i + 1).toString(16).padStart(40, "0");
    const r = await h.db.initiatives.insert({
      title: `Initiative ${i}`,
      summary: "A security initiative. ".repeat(20),
      status: "approved",
      goalUsd: 100_000,
      safeAddress: safe,
    });
    await h.db.pledges.add(r.id, {
      company: `Company ${i}`,
      amountUsd: 5000,
      status: "pledged",
      note: "",
      url: "https://example.com",
      logoCid: "",
    });
    await h.db.donations.record(r.id, `0x${i}`, confirmed(100, `0xdonor${i}`));
    h.script.tokenBalances[`USDC:${safe}`] = 100_000_000n;
  }
  const measure = async (f: () => Promise<unknown>) => {
    Object.assign(use, { reads: 0, readUnits: 0, writes: 0, writeUnits: 0 });
    byKey.clear();
    await f();
    return { ...use, byKey: Object.fromEntries(byKey) };
  };
  return { h, measure };
}

Deno.test("board KV units: the job and a visitor at 116 initiatives", async () => {
  const { h, measure } = await site();
  const cold = await measure(() => refreshBoard(h.deps, "production"));
  h.clock.now += 120;
  const steady = await measure(() => refreshBoard(h.deps, "production"));
  h.clock.now += 1;
  const visitor = await measure(() => h.req("/api/board").then((r) => r.arrayBuffer()));
  if (Deno.env.get("KV_UNITS")) console.log(JSON.stringify({ cold, steady, visitor }, null, 1));
  assert(steady.readUnits > 0);
  h.close();
});
