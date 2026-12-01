import { assertEquals } from "@std/assert";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { kvStateCache, memoStateCache, type StateMemo } from "../services/vote-chain.ts";

const m = {
  kind: "real",
  chainId: 1,
  contract: "0x1000000000000000000000000000000000000001",
} as unknown as VoteManifest;

/** A KV that counts its gets. */
async function counted() {
  const real = await Deno.openKv(":memory:");
  const n = { gets: 0 };
  const kv = new Proxy(real, {
    get(t, p) {
      const v = Reflect.get(t, p, t);
      if (p === "get") n.gets++;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { kv, n };
}

Deno.test("state memo: a block's state is read from KV once, also by the next replay's cache", async () => {
  const { kv, n } = await counted();
  await kvStateCache(kv, m).set("state:a", { withdrawn: [false] });
  const memo: StateMemo = new Map();
  for (let i = 0; i < 3; i++) {
    assertEquals(await memoStateCache(kv, m, memo).get("state:a"), { withdrawn: [false] });
  }
  assertEquals(n.gets, 1);
  kv.close();
});

Deno.test("state memo: what is set is in KV and in the isolate; a miss isn't kept", async () => {
  const { kv, n } = await counted();
  const cache = memoStateCache(kv, m, new Map());
  assertEquals(await cache.get("state:a"), undefined);
  await cache.set("state:a", { x: 1 });
  n.gets = 0;
  assertEquals(await cache.get("state:a"), { x: 1 });
  assertEquals(n.gets, 0);
  assertEquals(await kvStateCache(kv, m).get("state:a"), { x: 1 });
  kv.close();
});

Deno.test("state memo: a reader changing its copy changes nobody else's", async () => {
  const { kv } = await counted();
  const cache = memoStateCache(kv, m, new Map());
  const mine = { withdrawn: [false] };
  await cache.set("state:a", mine);
  mine.withdrawn[0] = true;
  ((await cache.get("state:a")) as typeof mine).withdrawn[0] = true;
  assertEquals(await cache.get("state:a"), { withdrawn: [false] });
  kv.close();
});

Deno.test("state memo: scans and account histories grow, so KV is always asked", async () => {
  const { kv } = await counted();
  const cache = memoStateCache(kv, m, new Map());
  await cache.set("balances:1", { to: 1 });
  await kvStateCache(kv, m).set("balances:1", { to: 2 });
  assertEquals(await cache.get("balances:1"), { to: 2 });
  kv.close();
});

Deno.test("state memo: rounds don't share states", async () => {
  const { kv } = await counted();
  const memo: StateMemo = new Map();
  await memoStateCache(kv, m, memo).set("state:a", { x: 1 });
  const test = { ...m, kind: "test", chainId: 11155111 } as VoteManifest;
  assertEquals(await memoStateCache(kv, test, memo).get("state:a"), undefined);
  kv.close();
});
