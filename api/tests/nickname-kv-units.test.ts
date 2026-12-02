/** A page shows a dozen names at once: a dozen lookups from one visitor, one rate-limit
 * bucket. They used to conflict on it and re-read (and past eight tries, 429). */
import { assert, assertEquals } from "@std/assert";
import { harness } from "./app-helpers.ts";
import type { KvUse } from "../db/metered.ts";

Deno.test("nickname: a dozen lookups at once share the rate-limit bump", async () => {
  const use: KvUse = { reads: 0, readUnits: 0, writes: 0, writeUnits: 0 };
  const h = await harness({
    kvMeter: (u) => {
      use.readUnits += u.readUnits ?? 0;
      use.writeUnits += u.writeUnits ?? 0;
    },
  });
  const addrs = Array.from({ length: 12 }, (_, i) => "0x" + (i + 1).toString(16).padStart(40, "0"));
  const res = await Promise.all(addrs.map((a) => h.req(`/api/nickname/${a}`)));
  assertEquals(res.map((r) => r.status), addrs.map(() => 200));
  await Promise.all(res.map((r) => r.arrayBuffer()));
  // Each: the dataset head and the profile; the bucket's bump shared (was 4 to 25 each).
  assert(use.readUnits <= 12 * 2 + 6, `${use.readUnits} read units`);
  assert(use.writeUnits <= 4, `${use.writeUnits} write units`);
  h.close();
});

Deno.test("nickname: the per-visitor cap still holds, counted exactly", async () => {
  const h = await harness();
  const a = "0x" + "ab".repeat(20);
  const res = await Promise.all(Array.from({ length: 125 }, () => h.req(`/api/nickname/${a}`)));
  await Promise.all(res.map((r) => r.arrayBuffer()));
  assertEquals(res.filter((r) => r.status === 200).length, 120);
  assertEquals(res.filter((r) => r.status === 429).length, 5);
  h.close();
});
