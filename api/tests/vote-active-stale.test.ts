/** The round a request reads while the chain is slow or down: it fails closed and fast
 * (a 503, not a hang); only the change log's readers take the last manifest read from
 * the chain, and its job alone waits for the chain. */
import { assertEquals, assertRejects } from "@std/assert";
import { createActiveVote, type VoteRoundSetting } from "../services/vote-active.ts";
import type { VoteRound } from "../services/vote-chain.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { HttpError } from "../lib/errors.ts";

const manifest = (contract: `0x${string}`): VoteManifest => ({
  kind: "test",
  chainId: 11155111,
  contract,
  deployBlock: 1,
  opensAt: 0,
  closesAt: 10,
  schedule: { opensAt: 0, firstTallyAt: [5, 6, 7], initialWindow: 1, maxWindows: 1 },
  poolUsd: "1",
  slugs: ["a"],
  projects: [{ goalUsd: "1", rfp: false, groups: [] }],
  groups: [],
  independentTiers: 1,
});
const ROUND = manifest("0x1000000000000000000000000000000000000001");
const OTHER = manifest("0x2000000000000000000000000000000000000002");
const at = (block: number) => ({ block, timestamp: block, hash: `0x${block}` as const });
const tick = () => new Promise((ok) => setTimeout(ok, 0));

/** A chain whose next refreshes answer, fail or hang as the test says. */
function chain() {
  let mode: "ok" | "fail" | "hang" = "ok";
  let block = 1;
  const hung: (() => void)[] = [];
  const refresh = (m: VoteManifest) => {
    if (mode === "fail") {
      return Promise.reject(
        new Error("rpc down at https://rpc.example/key123\nURL: https://rpc.example/key123"),
      );
    }
    if (mode === "hang") {
      return new Promise<VoteManifest>((ok) => hung.push(() => ok({ ...m, readAt: at(99) })));
    }
    return Promise.resolve({ ...m, readAt: at(block++) });
  };
  return {
    refresh,
    set: (m: typeof mode) => (mode = m),
    release: () => hung.splice(0).forEach((f) => f()),
  };
}

function setup(o: { strict?: boolean } = {}) {
  let setting: VoteRoundSetting | null = { round: { manifest: ROUND, at: 1, by: "x" } };
  let now = 0;
  const logs: string[] = [];
  const c = chain();
  const active = createActiveVote({
    read: () => Promise.resolve(setting),
    build: (m) => ({ manifest: m } as VoteRound),
    refresh: c.refresh,
    clock: () => now,
    strict: o.strict,
    waitMs: 30,
    log: (m) => logs.push(m),
  });
  return {
    active,
    chain: c,
    logs,
    later: () => (now += 6_000),
    setRound: (m: VoteManifest) => (setting = { round: { manifest: m, at: 2, by: "x" } }),
  };
}

const unavailable = async (p: () => Promise<unknown>) => {
  const e = await assertRejects(p, HttpError);
  assertEquals([e.status, e.extra?.code], [503, "chain_unavailable"]);
};

Deno.test("active vote: a failed chain read is a 503, logged once in one line", async () => {
  const t = setup();
  assertEquals((await t.active())!.manifest.readAt, at(1));
  t.chain.set("fail");
  t.later();
  await unavailable(() => t.active());
  await unavailable(() => t.active());
  assertEquals(t.logs, ["vote round: the chain's manifest can't be read (rpc down at <url>)"]);
  // Back up: the chain's copy again.
  t.chain.set("ok");
  t.later();
  assertEquals((await t.active())!.manifest.readAt, at(2));
});

Deno.test("active vote: a hung chain read is a 503 after the wait, and the next requests don't wait", async () => {
  const t = setup();
  await t.active();
  t.chain.set("hang");
  t.later();
  const started = Date.now();
  await unavailable(() => t.active());
  assertEquals(Date.now() - started >= 25, true);
  await unavailable(() => t.active());
  // Once it answers, it is the one read.
  t.chain.release();
  await tick();
  assertEquals((await t.active())!.manifest.readAt, at(99));
});

Deno.test("active vote: the change log's readers (stale) take the last manifest read from the chain", async () => {
  const t = setup();
  t.chain.set("hang");
  // Nothing read from the chain yet: the stored manifest, at once.
  assertEquals((await t.active({ stale: true }))!.manifest, ROUND);
  t.chain.release();
  await tick();
  assertEquals((await t.active({ stale: true }))!.manifest.readAt, at(99));
  // The chain down: still the last one read, never waited for.
  t.chain.set("fail");
  t.later();
  assertEquals((await t.active({ stale: true }))!.manifest.readAt, at(99));
  t.chain.set("hang");
  t.later();
  assertEquals((await t.active({ stale: true }))!.manifest.readAt, at(99));
});

Deno.test("active vote: a round admins just set is never answered with the last one's manifest", async () => {
  const t = setup();
  await t.active();
  t.chain.set("fail");
  t.setRound(OTHER);
  t.later();
  assertEquals((await t.active({ stale: true }))!.manifest, OTHER);
});

Deno.test("active vote: the change log's job (strict) waits for the chain and fails with it", async () => {
  const t = setup({ strict: true });
  await t.active();
  t.chain.set("hang");
  t.later();
  const read = t.active();
  await new Promise((ok) => setTimeout(ok, 60)); // Past the requests' wait.
  t.chain.release();
  assertEquals((await read)!.manifest.readAt, at(99));
  t.chain.set("fail");
  t.later();
  await assertRejects(() => t.active({ stale: true }), Error, "vote manifest refresh failed");
});
