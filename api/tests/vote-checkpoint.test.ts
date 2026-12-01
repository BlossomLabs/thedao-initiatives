/** The checkpoint in KV: chunks under a generation, a pointer, and a save that a failure
 * anywhere leaves harmless. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Checkpoint } from "../../shared/vote/checkpoint.ts";
import { encodeCheckpoint } from "../../shared/vote/checkpoint.ts";
import { genesis } from "../../shared/vote/quiet-ending.ts";
import { transcriptOf } from "../../shared/vote/transcript.ts";
import { NO_ROUND, type VoteManifest } from "../../shared/vote/manifest.ts";
import { datasetKey } from "../db/dataset.ts";
import { dropCheckpoint, loadCheckpoint, saveCheckpoint } from "../services/vote-checkpoint.ts";

const manifest = (extra: Partial<VoteManifest> = {}): VoteManifest => ({
  ...NO_ROUND,
  contract: "0xAbCdEf0000000000000000000000000000000001",
  schedule: { opensAt: 0, firstTallyAt: [10, 20, 30], initialWindow: 5, maxWindows: 3 },
  configRevision: "7",
  ...extra,
});

const checkpoint = (block: number, notes = 0): Checkpoint => ({
  block: { block, timestamp: block, hash: `0x${"ab".repeat(32)}` },
  fold: genesis(),
  transcript: transcriptOf([]),
  legacy: false,
  projects: 3,
  lastState: {
    block,
    timestamp: block,
    asks: [1n, 2n, 3n],
    poolUsd: 5n,
    poolInitialized: true,
    withdrawn: [],
    event: true,
  },
  // Multi-byte text makes the encoded form longer in bytes than in characters.
  settlementValuations: Object.fromEntries(
    Array.from({ length: notes }, (_, i) => [
      `é€😀-${i}`,
      { available: true, issues: [{ project: i, currency: 1, flags: 2 }] },
    ]),
  ),
  picture: new Map([[1, { tier: "S", award: 10n ** 20n }]]),
  lastChange: null,
});

const sameText = (a: Checkpoint, b: Checkpoint) => encodeCheckpoint(a) === encodeCheckpoint(b);
const open = () => Deno.openKv(":memory:");
const all = async (kv: Deno.Kv) => {
  const out: Deno.KvEntry<unknown>[] = [];
  for await (const e of kv.list({ prefix: ["vote_log"] })) out.push(e);
  return out;
};

/** A KV whose nth write (set or delete, counted from 1) throws. */
function failingOn(kv: Deno.Kv, n: number): Deno.Kv {
  let writes = 0;
  return new Proxy(kv, {
    get(t, prop) {
      if (prop === "set" || prop === "delete") {
        return (...a: unknown[]) => {
          if (++writes === n) throw new Error("kv write failed");
          return (t[prop] as (...x: unknown[]) => unknown)(...a);
        };
      }
      const v = Reflect.get(t, prop, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

Deno.test("a checkpoint saved is loaded", async () => {
  const kv = await open();
  const m = manifest();
  assertEquals(await loadCheckpoint(kv, m), null);
  await saveCheckpoint(kv, m, checkpoint(5));
  assertEquals(await loadCheckpoint(kv, m), checkpoint(5));
  kv.close();
});

Deno.test("one of 300 KB goes in chunks under 64 KiB", async () => {
  const kv = await open();
  const m = manifest();
  const c = checkpoint(9, 6000);
  const bytes = new TextEncoder().encode(encodeCheckpoint(c)).length;
  assert(bytes >= 300_000, `only ${bytes} bytes`);
  await saveCheckpoint(kv, m, c);
  const chunks = (await all(kv)).filter((e) => e.key.length === 7);
  assert(chunks.length >= 5);
  for (const e of chunks) {
    assert(e.value instanceof Uint8Array && e.value.length <= 60_000);
  }
  assertEquals(await loadCheckpoint(kv, m), c);
  kv.close();
});

Deno.test("a save cut short at any write leaves the previous one, and a later save cleans up", async () => {
  const m = manifest();
  const before = checkpoint(1, 3000);
  const after = checkpoint(2, 3000);
  const chunkCount = Math.ceil(new TextEncoder().encode(encodeCheckpoint(after)).length / 60_000);
  assert(chunkCount >= 2);
  for (let n = 1; n <= chunkCount + 3; n++) {
    const kv = await open();
    await saveCheckpoint(kv, m, before);
    await assertRejects(() => saveCheckpoint(failingOn(kv, n), m, after), Error, "kv write");
    const got = await loadCheckpoint(kv, m);
    // Cut before the pointer was written: the previous one, whole. After it: either.
    if (n <= chunkCount) assertEquals(got, before, `write ${n}`);
    else assert(got !== null && [before, after].some((c) => sameText(c, got)), `write ${n}`);
    await saveCheckpoint(kv, m, after);
    const pointer = (await kv.get<{ generation: string; chunks: number }>(
      ["vote_log", "test", 11155111, m.contract.toLowerCase(), "checkpoint"],
    )).value!;
    const rest = (await all(kv)).filter((e) => e.key.length === 7);
    assertEquals(rest.length, pointer.chunks, `leftovers after failing write ${n}`);
    assert(rest.every((e) => e.key[5] === pointer.generation));
    assertEquals(await loadCheckpoint(kv, m), after);
    kv.close();
  }
});

Deno.test("the old generation is gone after a save", async () => {
  const kv = await open();
  const m = manifest();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  const first = (await all(kv)).filter((e) => e.key.length === 7).map((e) => e.key[5]);
  await saveCheckpoint(kv, m, checkpoint(2));
  const rest = (await all(kv)).filter((e) => e.key.length === 7);
  assertEquals(rest.length, 1);
  assert(!first.includes(rest[0].key[5]));
  kv.close();
});

Deno.test("a changed configRevision reads as none", async () => {
  const kv = await open();
  await saveCheckpoint(kv, manifest(), checkpoint(1));
  assertEquals(await loadCheckpoint(kv, manifest({ configRevision: "8" })), null);
  assertEquals(await loadCheckpoint(kv, manifest()), checkpoint(1));
  kv.close();
});

Deno.test("production and test never share one", async () => {
  const kv = await open();
  const real = manifest({
    kind: "real",
    chainId: 1,
    badge: "0x0000000000000000000000000000000000000009",
  });
  await saveCheckpoint(kv, manifest(), checkpoint(1));
  assertEquals(await loadCheckpoint(kv, real), null);
  await saveCheckpoint(kv, real, checkpoint(2));
  assertEquals((await loadCheckpoint(kv, real))!.block.block, 2);
  assertEquals((await loadCheckpoint(kv, manifest()))!.block.block, 1);
  kv.close();
});

Deno.test("a missing chunk, a bad text and another pointer shape read as none", async () => {
  const m = manifest();
  const pointerKey = ["vote_log", "test", 11155111, m.contract.toLowerCase(), "checkpoint"];
  const kv = await open();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  const chunks = (await all(kv)).filter((e) => e.key.length === 7);
  await kv.delete(chunks[1].key);
  assertEquals(await loadCheckpoint(kv, m), null);
  await kv.set(chunks[1].key, new TextEncoder().encode("not a checkpoint"));
  assertEquals(await loadCheckpoint(kv, m), null);
  await kv.set(chunks[1].key, Uint8Array.of(0xff, 0xfe)); // not UTF-8
  assertEquals(await loadCheckpoint(kv, m), null);
  await kv.set(pointerKey, { nonsense: true });
  assertEquals(await loadCheckpoint(kv, m), null);
  kv.close();
});

Deno.test("a reader that loses its generation to a newer save reads again once", async () => {
  const m = manifest();
  const kv = await open();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  let reads = 0;
  const racing = new Proxy(kv, {
    get(t, prop) {
      if (prop === "getMany") {
        return async (keys: Deno.KvKey[]) => {
          if (++reads === 1) await saveCheckpoint(kv, m, checkpoint(2, 3000));
          return t.getMany(keys);
        };
      }
      const v = Reflect.get(t, prop, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  assertEquals((await loadCheckpoint(racing, m))!.block.block, 2);
  kv.close();
});

Deno.test("a KV read failure rejects", async () => {
  const kv = await open();
  const broken = new Proxy(kv, {
    get(t, prop) {
      if (prop === "get") return () => Promise.reject(new Error("kv down"));
      const v = Reflect.get(t, prop, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  await assertRejects(() => loadCheckpoint(broken, manifest()), Error, "kv down");
  kv.close();
});

Deno.test("dropping removes the pointer and every chunk", async () => {
  const kv = await open();
  const m = manifest();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  await dropCheckpoint(kv, m);
  assertEquals((await all(kv)).length, 0);
  assertEquals(await loadCheckpoint(kv, m), null);
  kv.close();
});

Deno.test("vote_log keys are not dataset keys", () => {
  const p = ["vote_log", "production", 1, "0xabc", "checkpoint"];
  assertEquals(datasetKey(p), false);
  assertEquals(datasetKey([...p, "generation", 0]), false);
});
