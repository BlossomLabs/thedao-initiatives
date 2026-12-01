import { assert, assertEquals } from "@std/assert";
import { snapshotsRepo } from "../db/snapshots.ts";

Deno.test("snapshots: a copy over one chunk is stored and read back whole", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const repo = snapshotsRepo(kv, () => 100);
    const bytes = Uint8Array.from({ length: 150_000 }, (_, i) => (i * 7919) % 251);
    assert(await repo.set("feed", "o", bytes, 60));
    assertEquals((await repo.get("feed", "o"))?.bytes, bytes);
  } finally {
    kv.close();
  }
});
