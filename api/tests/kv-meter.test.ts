import { assertEquals } from "@std/assert";
import { type KvUse, meteredKv } from "../db/metered.ts";
import { prefixedKv } from "../db/prefix.ts";

const counted = async () => {
  const use: KvUse = { reads: 0, readUnits: 0, writes: 0, writeUnits: 0 };
  const raw = await Deno.openKv(":memory:");
  const kv = meteredKv(raw, (u) => {
    use.reads += u.reads ?? 0;
    use.readUnits += u.readUnits ?? 0;
    use.writes += u.writes ?? 0;
    use.writeUnits += u.writeUnits ?? 0;
  });
  const reset = () => Object.assign(use, { reads: 0, readUnits: 0, writes: 0, writeUnits: 0 });
  return { kv, use, reset, close: () => raw.close() };
};

Deno.test("meteredKv: a small key is one unit, a big one a unit per 4 KiB read and 1 KiB written", async () => {
  const { kv, use, reset, close } = await counted();
  await kv.set(["small"], { n: 1 });
  await kv.set(["big"], new Uint8Array(10_000));
  assertEquals(use, { reads: 0, readUnits: 0, writes: 2, writeUnits: 1 + 10 });

  reset();
  await kv.get(["small"]);
  await kv.get(["big"]);
  await kv.get(["missing"]);
  assertEquals(use, { reads: 3, readUnits: 1 + 3 + 1, writes: 0, writeUnits: 0 });
  close();
});

Deno.test("meteredKv: getMany and list count every key", async () => {
  const { kv, use, reset, close } = await counted();
  for (let i = 0; i < 5; i++) await kv.set(["row", i], `row ${i}`);
  reset();
  await kv.getMany([["row", 0], ["row", 1], ["nope"]]);
  assertEquals(use.reads, 3);
  assertEquals(use.readUnits, 3);
  reset();
  for await (const _ of kv.list({ prefix: ["row"] })) { /* read them all */ }
  assertEquals(use.reads, 5);
  assertEquals(use.readUnits, 5);
  close();
});

Deno.test("meteredKv: an atomic write counts its checks and writes, a failed one only its checks", async () => {
  const { kv, use, reset, close } = await counted();
  const e = await kv.get(["a"]);
  reset();
  const ok = await kv.atomic().check(e).set(["a"], "x".repeat(3000)).delete(["b"]).commit();
  assertEquals(ok.ok, true);
  assertEquals(use, { reads: 1, readUnits: 1, writes: 2, writeUnits: 3 + 1 });

  reset();
  const failed = await kv.atomic().check(e).set(["a"], "y").commit();
  assertEquals(failed.ok, false);
  assertEquals(use, { reads: 1, readUnits: 1, writes: 0, writeUnits: 0 });
  close();
});

Deno.test("meteredKv: under the prefix wrapper, reads and writes still work and are counted", async () => {
  const { kv, use, close } = await counted();
  const db = prefixedKv(kv, "p");
  await db.atomic().set(["k"], 1).commit();
  assertEquals((await db.get(["k"])).value, 1);
  assertEquals((await db.get(["k"])).key, ["k"]);
  assertEquals(use.writes, 1);
  assertEquals(use.reads, 2);
  close();
});
