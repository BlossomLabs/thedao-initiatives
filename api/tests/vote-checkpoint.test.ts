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
  burnedFrom: new Map(),
});

const sameText = (a: Checkpoint, b: Checkpoint) => encodeCheckpoint(a) === encodeCheckpoint(b);
const open = () => Deno.openKv(":memory:");
const all = async (kv: Deno.Kv) => {
  const out: Deno.KvEntry<unknown>[] = [];
  for await (const e of kv.list({ prefix: ["vote_log"] })) out.push(e);
  return out;
};

type Op = "set" | "delete" | "commit" | "committed";
/** A KV that awaits `before(op)` ahead of every write; the pointer is written by an atomic,
 * whose commit counts as one write. */
function gated(kv: Deno.Kv, before: (op: Op, key?: Deno.KvKey) => unknown): Deno.Kv {
  return new Proxy(kv, {
    get(t, prop) {
      if (prop === "set" || prop === "delete") {
        return async (key: Deno.KvKey, ...a: unknown[]) => {
          const pointer = prop === "set" && key.length === 5; // the pointer's own key
          await before(pointer ? "commit" : prop, key);
          const r = await (t[prop] as (...x: unknown[]) => Promise<unknown>)(key, ...a);
          if (pointer) await before("committed");
          return r;
        };
      }
      if (prop === "atomic") {
        return () => {
          const op = t.atomic();
          const w = {
            check: (...a: Parameters<Deno.AtomicOperation["check"]>) => (op.check(...a), w),
            set: (...a: Parameters<Deno.AtomicOperation["set"]>) => (op.set(...a), w),
            delete: (...a: Parameters<Deno.AtomicOperation["delete"]>) => (op.delete(...a), w),
            commit: async () => {
              await before("commit");
              const r = await op.commit();
              await before("committed");
              return r;
            },
          };
          return w;
        };
      }
      const v = Reflect.get(t, prop, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

/** A KV whose nth write (counting from 1) throws. */
function failingOn(kv: Deno.Kv, n: number): Deno.Kv {
  let writes = 0;
  return gated(kv, () => {
    if (++writes === n) throw new Error("kv write failed");
  });
}

/** A hold: `hit` resolves when the gated code reaches it, `release()` lets it go on. */
function hold() {
  let release!: () => void;
  let hit!: () => void;
  const reached = new Promise<void>((r) => hit = r);
  const gate = new Promise<void>((r) => release = r);
  return { reached, release, wait: () => (hit(), gate) };
}

const pointerKeyOf = (m: VoteManifest) => [
  "vote_log",
  "test",
  11155111,
  m.contract.toLowerCase(),
  "checkpoint",
];

/** After one more save, exactly the current generation's chunks are left. */
async function assertTidyAfterNextSave(kv: Deno.Kv, m: VoteManifest, why: string) {
  await saveCheckpoint(kv, m, checkpoint(99, 3000));
  const pointer = (await kv.get<{ generation: string; chunks: number }>(pointerKeyOf(m))).value!;
  const rest = (await all(kv)).filter((e) => e.key.length === 7);
  assertEquals(rest.length, pointer.chunks, why);
  assert(rest.every((e) => e.key[5] === pointer.generation), why);
  assertEquals((await loadCheckpoint(kv, m))!.block.block, 99, why);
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
    if (n <= chunkCount + 1) assertEquals(got, before, `write ${n}`);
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

Deno.test("a split inside a multi-byte character still reads whole", async () => {
  const m = manifest();
  let c: Checkpoint | null = null;
  for (let pad = 0; pad < 100 && !c; pad++) {
    const x = checkpoint(3, 3000);
    x.settlementValuations = {
      ["a".repeat(pad)]: { available: true, issues: [] },
      ...x.settlementValuations,
    };
    const bytes = new TextEncoder().encode(encodeCheckpoint(x));
    if ((bytes[60_000] & 0xc0) === 0x80) c = x; // the second chunk starts inside a character
  }
  assert(c, "no padding put the split inside a character");
  const kv = await open();
  await saveCheckpoint(kv, m, c);
  assertEquals(await loadCheckpoint(kv, m), c);
  kv.close();
});

Deno.test("a reader that loses its generation twice reads none", async () => {
  const m = manifest();
  const kv = await open();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  let reads = 0;
  const racing = gated(kv, () => {});
  const wrapped = new Proxy(racing, {
    get(t, prop) {
      if (prop === "getMany") {
        return async (keys: Deno.KvKey[]) => {
          if (++reads <= 2) await saveCheckpoint(kv, m, checkpoint(reads + 1, 3000));
          return kv.getMany(keys);
        };
      }
      const v = Reflect.get(t, prop, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  assertEquals(await loadCheckpoint(wrapped, m), null);
  kv.close();
});

Deno.test("a pointer naming an absurd number of chunks reads as none", async () => {
  const m = manifest();
  const kv = await open();
  const { checkpointKey } = await import("../../shared/vote/checkpoint.ts");
  await kv.set(pointerKeyOf(m), { key: checkpointKey(m), generation: "g", chunks: 1e9 });
  assertEquals(await loadCheckpoint(kv, m), null);
  kv.close();
});

Deno.test("overlapping saves: the later pointer's chunks survive the earlier save's sweep", async () => {
  const m = manifest();
  const kv = await open();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  const sweepHold = hold();
  const a = saveCheckpoint(
    gated(kv, (op) => op === "committed" ? sweepHold.wait() : undefined),
    m,
    checkpoint(2, 3000),
  );
  await sweepHold.reached; // A's pointer is written; its sweep is about to start
  await saveCheckpoint(kv, m, checkpoint(3, 3000)); // B starts and finishes
  sweepHold.release();
  await a;
  assertEquals((await loadCheckpoint(kv, m))!.block.block, 3);
  await assertTidyAfterNextSave(kv, m, "A's sweep after B's pointer");
  kv.close();
});

Deno.test("overlapping saves: a sweep does not remove chunks still being written", async () => {
  const m = manifest();
  const kv = await open();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  const aSweep = hold();
  const bCommit = hold();
  const a = saveCheckpoint(
    gated(kv, (op) => op === "committed" ? aSweep.wait() : undefined),
    m,
    checkpoint(2, 3000),
  );
  await aSweep.reached; // A's pointer is written
  const b = saveCheckpoint(
    gated(kv, (op) => op === "commit" ? bCommit.wait() : undefined),
    m,
    checkpoint(3, 3000),
  );
  await bCommit.reached; // B's chunks are written, its pointer is not
  aSweep.release();
  await a;
  bCommit.release();
  await b;
  assertEquals((await loadCheckpoint(kv, m))!.block.block, 3);
  await assertTidyAfterNextSave(kv, m, "A's sweep while B's chunks were in flight");
  kv.close();
});

Deno.test("overlapping saves: the one whose pointer would come second fails and leaves the first", async () => {
  const m = manifest();
  const kv = await open();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  const aCommit = hold();
  const a = saveCheckpoint(
    gated(kv, (op) => op === "commit" ? aCommit.wait() : undefined),
    m,
    checkpoint(2, 3000),
  );
  await aCommit.reached;
  await saveCheckpoint(kv, m, checkpoint(3, 3000)); // B gets its pointer in first
  aCommit.release();
  await assertRejects(() => a, Error, "another save");
  assertEquals((await loadCheckpoint(kv, m))!.block.block, 3);
  await assertTidyAfterNextSave(kv, m, "A's pointer after B's");
  kv.close();
});

Deno.test("a drop between a save's start and its pointer fails the save", async () => {
  const m = manifest();
  const kv = await open();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  const aCommit = hold();
  const a = saveCheckpoint(
    gated(kv, (op) => op === "commit" ? aCommit.wait() : undefined),
    m,
    checkpoint(2, 3000),
  );
  await aCommit.reached;
  await dropCheckpoint(kv, m);
  aCommit.release();
  await assertRejects(() => a, Error, "another save");
  assertEquals(await loadCheckpoint(kv, m), null);
  assertEquals((await all(kv)).length, 0);
  kv.close();
});

Deno.test("a drop does not remove the chunks of a save that wrote its pointer after the drop began", async () => {
  const m = manifest();
  const kv = await open();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  const dropped = hold();
  let first = true;
  const d = dropCheckpoint(
    gated(kv, (op) => {
      if (op === "delete" && first) {
        first = false;
        return dropped.wait();
      }
    }),
    m,
  );
  await dropped.reached; // the drop is about to delete the pointer
  dropped.release();
  await d;
  await saveCheckpoint(kv, m, checkpoint(4, 3000));
  assertEquals((await loadCheckpoint(kv, m))!.block.block, 4);
  kv.close();
});

Deno.test("a drop with no pointer does not delete the chunks of a save that then writes one", async () => {
  const m = manifest();
  const kv = await open();
  const aCommit = hold();
  const a = saveCheckpoint(
    gated(kv, (op) => op === "commit" ? aCommit.wait() : undefined),
    m,
    checkpoint(2, 3000),
  );
  await aCommit.reached; // A's chunks are written, no pointer exists
  await dropCheckpoint(kv, m);
  aCommit.release();
  await a;
  assertEquals((await loadCheckpoint(kv, m))!.block.block, 2);
  await assertTidyAfterNextSave(kv, m, "drop with no pointer, then A's pointer");
  kv.close();
});

Deno.test("a drop whose pointer changed since it read it leaves the newer checkpoint", async () => {
  const m = manifest();
  const kv = await open();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  const dropping = hold();
  let first = true;
  const d = dropCheckpoint(
    gated(kv, (op) => {
      if ((op === "delete" || op === "commit") && first) {
        first = false;
        return dropping.wait();
      }
    }),
    m,
  );
  await dropping.reached; // the drop has read the pointer and is about to delete it
  await saveCheckpoint(kv, m, checkpoint(2, 3000));
  dropping.release();
  await d;
  assertEquals((await loadCheckpoint(kv, m))!.block.block, 2);
  await assertTidyAfterNextSave(kv, m, "drop after a newer save");
  kv.close();
});

Deno.test("a drop leaves an in-flight save's chunks alone, and that save fails and cleans up", async () => {
  const m = manifest();
  const kv = await open();
  await saveCheckpoint(kv, m, checkpoint(1, 3000));
  const aCommit = hold();
  const a = saveCheckpoint(
    gated(kv, (op) => op === "commit" ? aCommit.wait() : undefined),
    m,
    checkpoint(2, 3000),
  );
  await aCommit.reached;
  await dropCheckpoint(kv, m);
  const left = (await all(kv)).filter((e) => e.key.length === 7);
  assert(left.length > 0, "A's chunks are still there");
  assertEquals(await loadCheckpoint(kv, m), null);
  aCommit.release();
  await assertRejects(() => a, Error, "another save");
  assertEquals((await all(kv)).length, 0);
  await assertTidyAfterNextSave(kv, m, "drop during a save");
  kv.close();
});
