/** When an entry of the change log is final, and what its readers are told: final only once
 * compared, rewritten only by a repair the head counts, and the route's JSON and memo. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Hex } from "viem";
import type { Checkpoint, Picture } from "../../shared/vote/checkpoint.ts";
import { diff } from "../../shared/vote/last-change.ts";
import { NO_ROUND, type VoteManifest } from "../../shared/vote/manifest.ts";
import { tallyTimes } from "../../shared/vote/replay-round.ts";
import { loadConfig, TOKENS } from "../config.ts";
import { createDb } from "../db/mod.ts";
import { changeLog, type Entry, HeadMoved } from "../services/vote-change-log.ts";
import { type JobDeps, logVoteChanges, runVoteChanges } from "../services/vote-changes-job.ts";
import type { LoggedCause } from "../services/vote-changes.ts";
import type { VoteRound } from "../services/vote-chain.ts";
import { dropCheckpoint, loadCheckpoint, saveCheckpoint } from "../services/vote-checkpoint.ts";
import { harness, j } from "./app-helpers.ts";
import { at, type Ev, FakeChain, finalReader, type Rules, usd } from "./vote-fake-chain.ts";
import { voteRequestPath } from "./vote-path.ts";

const RULES: Rules = { first: [at(100), at(133) + 1, at(165) + 5], window: 120, drift: false };
/** After which nothing is open. */
const END = 195;
const vote = (token: string, ballot: Hex): Ev => ({ k: "ballot", token, ballot });
const give = (project: number, dollars: number): Ev => ({
  k: "donate",
  project,
  usd: usd(dollars),
});
const open = () => Deno.openKv(":memory:");

/** A KV that runs `on` around every write. */
function watched(
  kv: Deno.Kv,
  on: (when: "before" | "after") => unknown,
): Deno.Kv {
  const around = async <T>(write: () => Promise<T>): Promise<T> => {
    await on("before");
    const r = await write();
    await on("after");
    return r;
  };
  return new Proxy(kv, {
    get(t, prop) {
      if (prop === "atomic") {
        return () => {
          const op = t.atomic();
          const commit = op.commit.bind(op);
          op.commit = () => around(commit);
          return op;
        };
      }
      const v = Reflect.get(t, prop, t);
      if (typeof v !== "function") return v;
      const call = v.bind(t);
      if (prop !== "set" && prop !== "delete") return call;
      return (...a: unknown[]) => around(() => call(...a));
    },
  });
}

/** A site with a round on a chain, and a reader who looks between any two writes of a run:
 * nothing is ever final past the block of the checkpoint a run goes by. */
async function world() {
  const raw = await open();
  const chain = new FakeChain(RULES);
  const seen = finalReader();
  const logged: string[] = [];
  let on: ((when: "before" | "after") => unknown) | undefined;
  const log = () => changeLog(raw, chain.manifest());
  const kv = watched(raw, async (when) => {
    await seen.look(log());
    await on?.(when);
  });
  const now = () => chain.head.ts + 3;
  const deps: JobDeps = { db: createDb(kv, now), now, log: (s) => void logged.push(s) };
  return {
    kv: raw,
    chain,
    deps,
    logged,
    seen,
    log,
    onWrite: (f?: typeof on) => void (on = f),
    async run(d: VoteRound = chain.round(), budgetMs?: number) {
      const result = await runVoteChanges(deps, d, budgetMs === undefined ? {} : { budgetMs });
      await seen.look(log());
      return result;
    },
    entries: async () => (await log().page(0, 500)).entries,
    finals: async () => (await log().page(0, 500)).entries.map((e) => e.final),
    head: () => log().head(),
    checkpoint: () => loadCheckpoint(raw, chain.manifest()),
    [Symbol.dispose]: () => raw.close(),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Three voters by block 14, the head at 60, final up to 40, and a run that logged it. */
async function ready(): Promise<World> {
  const w = await world();
  w.chain.to(9).add([vote("1", "0xff0102ff")]);
  w.chain.to(11).add([vote("2", "0x01ff02ff")]);
  w.chain.to(13).add([vote("3", "0xffff0102")]);
  w.chain.to(60).finalize(40);
  assertEquals(await w.run(), "replayed");
  assertEquals(await w.finals(), [true, true, true]);
  assertEquals((await w.checkpoint())!.block.block, 40);
  w.chain.taken();
  return w;
}
/** The log of a run with nothing before it. */
async function afresh(w: World): Promise<Entry[]> {
  using kv = await open();
  const deps: JobDeps = { ...w.deps, db: createDb(kv, w.deps.now) };
  const d = w.chain.round();
  assertEquals(await runVoteChanges(deps, d), "replayed");
  return (await changeLog(kv, d.manifest).page(0, 500)).entries;
}

// ---- final after the comparison ----

Deno.test("final: an entry that a hidden donation makes wrong was never final", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.hidden.add(w.chain.head.hash);
  w.chain.add([give(2, 30)]);
  assertEquals(await w.run(), "replayed");
  w.chain.finalize(62);
  w.chain.add();
  assertEquals(await w.run(), "stopped");
  assertEquals((await w.entries()).length, 3);
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals(await w.finals(), [true, true, true, true, true]);
  assertEquals(w.seen.rewrites, 0);
  assertEquals(await w.entries(), await afresh(w));
});

Deno.test("final: an entry from a wrong checkpoint was never final; the full check comes first", async () => {
  using w = await ready();
  const { chain } = w;
  chain.to(101).finalize(98);
  await w.run();
  const c = (await w.checkpoint())!;
  const accepted = new Map(c.fold.accepted).set("1", [255, 255, 1, 1]);
  const wrong: Checkpoint = { ...c, fold: { ...c.fold, accepted } };
  await saveCheckpoint(w.kv, chain.manifest(), wrong);
  chain.add([give(0, 10)]);
  assertEquals(await w.run(), "replayed");
  chain.add([vote("2", "0xff0102ff")]);
  assertEquals(await w.run(), "replayed");
  const before = await w.finals();
  chain.finalize();
  chain.add();
  assertEquals(await w.run(), "stopped");
  assert(w.logged.some((s) => /differs from the full replay/.test(s)));
  assertEquals(w.seen.held, before.filter(Boolean).length);
  chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals(w.seen.rewrites, 0);
  assertEquals(await w.entries(), await afresh(w));
});

Deno.test("final: an entry written once its block is final is marked when the checkpoint has passed it", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.finalize();
  w.chain.add();
  const seen: [boolean | undefined, number | undefined][] = [];
  w.onWrite(async () => {
    const e = (await w.entries())[3];
    seen.push([e?.final, (await w.checkpoint())?.block.block]);
  });
  assertEquals(await w.run(), "replayed");
  assert(seen.some(([final]) => final === false));
  for (const [final, block] of seen) if (final) assertEquals(block, 61);
  assertEquals(await w.finals(), [true, true, true, true]);
});

Deno.test("final: without a checkpoint, only once the full replay confirmed the log", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  await w.run();
  // Another cause than the chain's, in a block that is final by then.
  const last = (await w.entries()).at(-1)!;
  const { picture, token } = await w.head();
  const causes = [{ kind: "ballot" as const, tokenId: "2", first: false }];
  const cut = await w.log().truncateFrom(last.moment, token);
  await w.log().append({ ...last, causes }, picture, cut);
  await dropCheckpoint(w.kv, w.chain.manifest());
  w.chain.finalize();
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals(w.seen.rewrites, 0);
  assertEquals(await w.finals(), [true, true, true, true]);
  assertEquals(await w.entries(), await afresh(w));
});

Deno.test("final: without a checkpoint, entries that aren't final yet stay so, those before them don't", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.add([give(2, 30)]);
  await w.run();
  await dropCheckpoint(w.kv, w.chain.manifest());
  w.chain.finalize(61);
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals(await w.finals(), [true, true, true, true, false]);
  assertEquals((await w.checkpoint())!.block.block, 61);
});

Deno.test("final: a quiet run doesn't take the checkpoint over an entry not compared yet", async () => {
  using w = await ready();
  // In an empty block: no activity there.
  const { picture, token } = await w.head();
  const other = new Map(picture);
  const [gone] = other.keys();
  other.delete(gone);
  await w.log().append(
    {
      ...{ moment: at(50) + 1, at: at(50), causes: [], final: false },
      block: { block: 50, hash: w.chain.blocks[50].hash },
      ...diff(picture, other),
    },
    other,
    token,
  );
  w.chain.finalize(55);
  w.chain.add();
  assertEquals(await w.run(), "stopped");
  assertEquals((await w.entries()).length, 3);
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals(w.seen.rewrites, 0);
  assertEquals((await w.checkpoint())!.block.block, 55);
  assertEquals(await w.entries(), await afresh(w));
});

Deno.test("final: where the checkpoint can't be saved, nothing is marked until it can", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.finalize();
  w.chain.add();
  const { kv } = w.deps.db;
  const set = kv.set.bind(kv);
  kv.set =
    ((key: Deno.KvKey, ...a: [unknown]) =>
      key[4] === "checkpoint" ? Promise.reject(new Error("down")) : set(key, ...a)) as typeof set;
  assertEquals(await w.run(), "replayed");
  assertEquals(await w.finals(), [true, true, true, false]);
  kv.set = set;
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals(await w.finals(), [true, true, true, true]);
});

Deno.test("final: a run cut short between the checkpoint and the marks: the next marks them, quiet", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.finalize();
  w.chain.add();
  let writes = 0;
  w.onWrite(async (when) => {
    if (when !== "before" || (await w.checkpoint())?.block.block !== 61) return;
    // The first one after the checkpoint removes its old chunks.
    if (++writes > 1) throw new Error("the isolate died");
  });
  assertEquals(await w.run(), "stopped");
  assertEquals((await w.checkpoint())!.block.block, 61);
  assertEquals(await w.finals(), [true, true, true, false]);
  w.onWrite();
  await w.kv.delete(["lock", "vote_changes:production"]);
  // Nor does it keep the checkpoint from going on.
  w.chain.add();
  w.chain.finalize(62);
  assertEquals(await w.run(), "quiet");
  assertEquals((await w.checkpoint())!.block.block, 62);
  assertEquals(await w.finals(), [true, true, true, true]);
});

Deno.test("final: in maintenance nothing is marked any more", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.finalize();
  w.chain.add();
  let saved = false;
  w.onWrite(async () => {
    saved ||= (await w.checkpoint())?.block.block === 61;
  });
  const maintenance = { on: () => Promise.resolve(saved) } as never;
  assertEquals(await runVoteChanges({ ...w.deps, maintenance }, w.chain.round()), "stopped");
  assertEquals(saved, true);
  assertEquals(await w.finals(), [true, true, true, false]);
});

Deno.test("final: a block that seems gone takes no entry another run marked final meanwhile", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  await w.run();
  w.chain.add();
  const d = w.chain.round();
  const { blockAt } = d.source!;
  let asked = 0;
  d.source!.blockAt = async (n) => {
    const b = await blockAt!(n);
    if (n !== 61 || asked++) return b;
    await w.log().finalize(61, await tokenOf(w.log()));
    return { ...b, hash: w.chain.head.hash };
  };
  assertEquals(await w.run(d), "stopped");
  assertEquals(asked > 0, true);
  assertEquals(await w.finals(), [true, true, true, true]);
  assertEquals(w.seen.rewrites, 0);
});

Deno.test("final: what a run cut short left is marked up to the checkpoint, not to the finalized block", async () => {
  using w = await ready();
  const { chain } = w;
  chain.add([give(0, 30)]);
  chain.add([give(1, 30)]);
  chain.hidden.add(chain.head.hash);
  chain.add([give(2, 30)]);
  await w.run();
  assertEquals(await w.finals(), [true, true, true, false, false]);
  chain.finalize(61);
  chain.add();
  let writes = 0;
  w.onWrite(async (when) => {
    if (when !== "before" || (await w.checkpoint())?.block.block !== 61) return;
    if (++writes > 1) throw new Error("the isolate died");
  });
  assertEquals(await w.run(), "stopped");
  w.onWrite();
  await w.kv.delete(["lock", "vote_changes:production"]);
  assertEquals(await w.finals(), [true, true, true, false, false]);
  // The last entry holds what the hidden donation did: final blocks, but not compared.
  chain.finalize(63);
  chain.add();
  assertEquals(await w.run(), "stopped");
  assertEquals(await w.finals(), [true, true, true, true]);
  chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals(w.seen.rewrites, 0);
  assertEquals(await w.entries(), await afresh(w));
});

Deno.test("final: a walk cut short at a settlement marks it only once the checkpoint has passed it", async () => {
  using w = await ready();
  // Block 109 comes after the cutoff (block 110's time).
  w.chain.to(108).add([], 2);
  w.chain.to(130).finalize();
  w.chain.add();
  assertEquals(await w.run(undefined, 0), "replayed");
  assertEquals((await w.entries()).at(-1)!.causes, [{ kind: "settled", tier: "S" }]);
  assertEquals((await w.checkpoint())!.block.block, 108);
  assertEquals(await w.finals(), [true, true, true, false]);
  assertEquals(await w.run(), "replayed");
  assert((await w.checkpoint())!.block.block > 108);
  assertEquals(await w.finals(), [true, true, true, true]);
});

Deno.test("final: changed rules write final entries again, and the head says so in the same write", async () => {
  using w = await ready();
  const { picture, token, checked } = await w.head();
  const first = (await w.entries())[0];
  // As other rules had it: one entry, to other awards, and final.
  const cut = await w.log().truncateFrom(first.moment, token, { repair: true });
  const was = (await w.head()).rewrites;
  assertEquals(was, 1);
  const other: Picture = new Map(
    first.moved.map((x) => [x.project, { tier: x.to!, award: 1n }]),
  );
  await w.log().setChecked(checked, await w.log().append({ ...first, final: true }, other, cut));
  assert(picture.size);
  // Another key.
  w.chain.add([{ k: "goal", project: 2, usd: usd(149) }]);
  const seen: [number, number][] = [];
  w.onWrite(async () => {
    const { moment, rewrites } = await w.head();
    seen.push([moment, rewrites]);
  });
  assertEquals(await w.run(), "replayed");
  const { rewrites } = await w.head();
  assertEquals(rewrites, 2);
  // Never taken out without the count, nor counted without being taken out.
  assert(seen.some(([moment, n]) => !moment && n === 2));
  for (const [moment, n] of seen) assert(n === (moment === first.moment ? 1 : 2) || moment > 0);
  assertEquals(seen.filter(([moment, n]) => !moment && n !== 2), []);
  assertEquals((await w.entries()).map((e) => ({ ...e, final: true })), [
    ...(await afresh(w)).map((e) => ({ ...e, final: true })),
  ]);
});

// ---- the head's rewrites ----

const manifest = (extra: Partial<VoteManifest> = {}): VoteManifest => ({
  ...NO_ROUND,
  contract: "0xAbCdEf0000000000000000000000000000000001",
  slugs: ["foo", "bar", "baz", "qux"],
  ...extra,
});
const m = manifest();
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
/** The ballot with one award, to tell entries apart. */
const pic = (award: bigint): Picture => new Map([[0, { tier: "S" as const, award }]]);
const checked = { block: 900, hash: hash(900), time: 9000, eth: "1", key: "k" };
const entry = (moment: number, from: Picture, to: Picture, extra: Partial<Entry> = {}): Entry => ({
  ...{ moment, at: moment - 1, block: { block: moment * 10, hash: hash(moment) } },
  ...{ causes: [{ kind: "ballot", tokenId: "7", first: true }], final: false },
  ...diff(from, to),
  ...extra,
});
/** Entries at these moments, the first `finals` of them final. */
async function filled(kv: Deno.Kv, moments: number[], finals = 0) {
  const log = changeLog(kv, m);
  let before: Picture = new Map();
  for (const t of moments) {
    const { token } = await log.head();
    await log.append(entry(t, before, pic(BigInt(t))), pic(BigInt(t)), token);
    before = pic(BigInt(t));
  }
  if (finals) await log.finalize(moments[finals - 1] * 10, (await log.head()).token);
  return log;
}
const tokenOf = async (log: ReturnType<typeof changeLog>) => (await log.head()).token;

Deno.test("rewrites: goes up with a truncation that takes out a final entry, and only then", async () => {
  using kv = await open();
  const log = await filled(kv, [10, 20, 30, 40], 2);
  assertEquals((await log.head()).rewrites, 0);
  await log.truncateFrom(31, await tokenOf(log));
  await log.truncateFrom(30, await tokenOf(log));
  assertEquals([(await log.head()).rewrites, (await log.head()).moment], [0, 20]);
  // A repair that takes out none that is final.
  await log.append(entry(50, pic(20n), pic(50n)), pic(50n), await tokenOf(log));
  await log.truncateFrom(50, await tokenOf(log), { repair: true });
  await log.truncateFrom(99, await tokenOf(log), { repair: true });
  assertEquals((await log.head()).rewrites, 0);
  await log.truncateFrom(11, await tokenOf(log), { repair: true });
  assertEquals([(await log.head()).rewrites, (await log.head()).moment], [1, 10]);
  // Kept by every other write, and by an empty log.
  await log.append(entry(60, pic(10n), pic(60n)), pic(60n), await tokenOf(log));
  await log.setChecked(checked, await tokenOf(log));
  assertEquals((await log.head()).rewrites, 1);
  await log.truncateFrom(60, await tokenOf(log));
  assertEquals((await log.head()).rewrites, 1);
  await log.truncateFrom(1, await tokenOf(log), { repair: true });
  assertEquals([(await log.head()).rewrites, (await log.head()).moment], [2, 0]);
  assertEquals((await log.page(0, 10)).head.rewrites, 2);
});

Deno.test("rewrites: a truncation that isn't a repair takes no final entry", async () => {
  using kv = await open();
  const log = await filled(kv, [10, 20, 30], 2);
  const before = await log.head();
  for (const from of [1, 10, 11, 20]) {
    await assertRejects(() => log.truncateFrom(from, before.token), Error, "final");
  }
  assertEquals(await log.head(), before);
  assertEquals((await log.page(0, 10)).entries.map((e) => e.final), [true, true, false]);
});

Deno.test("rewrites: an entry marked final while a truncation is on its way isn't lost uncounted", async () => {
  for (const repair of [false, true]) {
    using raw = await open();
    const log = await filled(raw, [10, 20, 30], 1);
    const token = await tokenOf(log);
    // Another run marks it just before the write lands.
    let writes = 0;
    const kv = watched(raw, async (when) => {
      if (when === "before" && !writes++) await log.finalize(200, token);
    });
    await assertRejects(
      () => changeLog(kv, m).truncateFrom(20, token, { repair }),
      HeadMoved,
    );
    assertEquals((await log.page(0, 10)).entries.map((e) => e.final), [true, true, false]);
    assertEquals((await log.head()).rewrites, 0);
    // Looked at again, it is counted.
    if (repair) {
      await log.truncateFrom(20, token, { repair });
      assertEquals((await log.head()).rewrites, 1);
    }
  }
});

Deno.test("rewrites: counted in the very write that takes the entries out", async () => {
  using raw = await open();
  const log = await filled(raw, [10, 20, 30], 3);
  const seen: string[] = [];
  const kv = watched(raw, async () => {
    const { moment, rewrites } = await log.head();
    seen.push(`${moment}:${rewrites}`);
  });
  await changeLog(kv, m).truncateFrom(20, await tokenOf(log), { repair: true });
  assertEquals([...new Set(seen)], ["30:0", "10:1"]);
});

Deno.test("finalize: of two entries in one block, only the one whose moment is in reach", async () => {
  using kv = await open();
  const log = await filled(kv, [10]);
  // A settlement at a cutoff after the block, before the next one.
  const block = { block: 100, hash: hash(10) };
  await log.append(entry(15, pic(10n), pic(15n), { block }), pic(15n), await tokenOf(log));
  await log.finalize(100, await tokenOf(log), 14);
  assertEquals((await log.page(0, 10)).entries.map((e) => e.final), [true, false]);
  await log.finalize(100, await tokenOf(log), 15);
  assertEquals((await log.page(0, 10)).entries.map((e) => e.final), [true, true]);
});

// ---- a round without a pool ----

Deno.test("a round that closed without a pool is looked at until its end is final", async () => {
  const bare = async () => {
    const w = await world();
    w.chain.blocks.length = 1;
    w.chain.final = 0;
    w.chain.add([]);
    w.chain.to(9).add([vote("1", "0xff0102ff")]);
    w.chain.to(END + 20).finalize(90);
    assertEquals(await w.run(), "replayed");
    return w;
  };
  {
    using w = await bare();
    const end = Math.max(...tallyTimes(w.chain.manifest().schedule));
    const { n } = w.chain.blocks.find((b) => b.ts + 1 >= end)!;
    for (const final of [n - 1, n - 1, n]) {
      w.chain.finalize(final);
      w.chain.add();
      // Looked at once with all of it final, and then no more.
      assertEquals(await w.run(), "replayed", `${final}`);
    }
    w.chain.add();
    w.chain.taken();
    assertEquals(await w.run(), "quiet");
    assertEquals(w.chain.taken(), {});
    // But under other rules.
    const m = { ...w.chain.manifest(), configRevision: "9" };
    assertEquals(await w.run(w.chain.round(m)), "replayed");
  }
  // The last blocks are others after all, with a pool among them.
  using w = await bare();
  w.chain.drop(w.chain.head.n - 90);
  w.chain.add([{ k: "pool", usd: usd(400) }, vote("2", "0x01ff02ff")]);
  w.chain.to(END + 30).finalize();
  assertEquals(await w.run(), "replayed", w.logged.join());
  assert((await w.entries()).length > 0);
  assertEquals(await w.entries(), await afresh(w));
});

// ---- the off switch ----

Deno.test("cron: VOTE_CHANGES_JOB=off: neither cron does anything", async () => {
  for (const off of ["off", " OFF "]) {
    assertEquals(loadConfig({ VOTE_CHANGES_JOB: off }).voteChangesJob, false);
  }
  for (const on of [undefined, "", "on", "1"]) {
    assertEquals(loadConfig({ VOTE_CHANGES_JOB: on }).voteChangesJob, true);
  }
  using w = await ready();
  w.chain.add([give(0, 30)]);
  const before = await w.head();
  const asked: string[] = [];
  const resolver = (env: string) => () => {
    asked.push(env);
    return Promise.resolve(env === "production" ? w.chain.round() : undefined);
  };
  const deps = {
    ...w.deps,
    maintenance: { on: () => (asked.push("maintenance"), Promise.resolve(false)) } as never,
    changesRounds: { production: resolver("production"), test: resolver("test") },
  };
  for (const env of ["production", "test"] as const) {
    const config = loadConfig({ VOTE_CHANGES_JOB: "off" });
    await logVoteChanges({ ...deps, config }, "production", env);
  }
  assertEquals(asked, []);
  assertEquals(await w.head(), before);
  assertEquals(w.logged, []);
  await logVoteChanges({ ...deps, config: loadConfig({}) }, "production", "production");
  assert(asked.includes("production"));
  assertEquals((await w.entries()).length, 4);
});

// ---- the route ----

type Harness = Awaited<ReturnType<typeof harness>>;
const serve = (h: Harness, of: VoteManifest) => {
  h.deps.vote = { manifest: of } as VoteRound;
};
const get = (h: Harness, query = "") => h.req(voteRequestPath(h.deps, "/api/vote/changes") + query);
async function served(f: (h: Harness) => Promise<void>, of = m) {
  const h = await harness();
  try {
    serve(h, of);
    await f(h);
  } finally {
    h.close();
  }
}

Deno.test("GET changes: the head tells the last moment and the rewrites, checked or not", async () => {
  await served(async (h) => {
    const head = async () => {
      h.clock.now += 5;
      return (await j(await get(h))).head;
    };
    const none = { checkedAt: null, block: null };
    assertEquals(await head(), { moment: 0, ...none, rewrites: 0 });
    const log = await filled(h.kv, [10, 20], 2);
    assertEquals(await head(), { moment: 20, ...none, rewrites: 0 });
    await log.setChecked(checked, await tokenOf(log));
    const block = { number: 900, hash: hash(900) };
    assertEquals(await head(), { moment: 20, checkedAt: 9000, block, rewrites: 0 });
    await log.truncateFrom(20, await tokenOf(log), { repair: true });
    assertEquals(await head(), { moment: 10, ...none, rewrites: 1 });
    await log.setChecked(checked, await tokenOf(log));
    assertEquals(await head(), { moment: 10, checkedAt: 9000, block, rewrites: 1 });
  });
});

/** The causes served of an entry with these, which moved the projects. */
async function shown(causes: LoggedCause[], moved: number[], o: {
  of?: VoteManifest;
  extra?: Partial<Entry>;
} = {}) {
  let out: Record<string, unknown> = {};
  await served(async (h) => {
    const of = o.of ?? m;
    const log = changeLog(h.kv, of);
    const to: Picture = new Map(moved.map((p) => [p, { tier: "S" as const, award: 1n }]));
    const e = entry(10, new Map(), to, { causes, ...o.extra });
    await log.append(e, to, await tokenOf(log));
    const { changes } = await j(await get(h)) as { changes: Record<string, unknown>[] };
    [out] = changes;
    // As stored, whatever is served.
    assertEquals((await log.page(0, 1)).entries[0].causes, causes);
  }, o.of);
  return out;
}

Deno.test("GET changes: an ask beside other causes is told only of a project that moved", async () => {
  const ask = (project: number): LoggedCause => ({ kind: "ask", project, from: 2n, to: 1n });
  const shownAsk = (slug: string) => ({ kind: "ask", slug, from: "2", to: "1" });
  const ballot: LoggedCause = { kind: "ballot", tokenId: "1", first: true };
  const told = { kind: "ballot", first: true };
  const causes = async (cs: LoggedCause[], moved: number[], of = m) =>
    (await shown(cs, moved, { of })).causes;
  assertEquals(await causes([ballot, ask(0), ask(1), ask(2)], [1, 3]), [told, shownAsk("bar")]);
  assertEquals(await causes([ballot, ask(0)], [3]), [told]);
  // Alone, they stay, whatever moved.
  assertEquals(await causes([ask(0), ask(1)], [3]), [shownAsk("foo"), shownAsk("bar")]);
  assertEquals(await causes([ask(0), ask(1)], [1]), [shownAsk("foo"), shownAsk("bar")]);
  // A settlement alone is another cause too.
  const settled: LoggedCause = { kind: "settled", tier: "S" };
  assertEquals(await causes([ask(0), settled], [3]), [settled]);
  // One that names no project of the round isn't shown: the asks are what is left.
  const away: LoggedCause = { kind: "account", project: 9 };
  assertEquals(await causes([away, ask(0)], [3]), [shownAsk("foo")]);
});

Deno.test("GET changes: a swap says its token's decimals, null when unknown", async () => {
  const of = manifest({
    currencies: [
      { symbol: "USD", asset: `0x${"00".repeat(20)}`, usdFeed: `0x${"00".repeat(20)}` },
      { symbol: "ETH", asset: `0x${"00".repeat(20)}`, usdFeed: `0x${"00".repeat(20)}` },
      {
        symbol: "Dollar",
        asset: TOKENS.USDC[0].toLowerCase() as Hex,
        usdFeed: `0x${"11".repeat(20)}`,
      },
      { symbol: "DAI", asset: `0x${"22".repeat(20)}`, usdFeed: `0x${"11".repeat(20)}` },
    ],
  });
  const decimals = async (token: string | null) => {
    const swap: LoggedCause = {
      ...{ kind: "swap", project: 0, change: -4n, token },
      ...{ amount: token ? 5n : null, tx: hash(2) },
    };
    const { causes } = await shown([swap], [0], { of });
    assertEquals(causes, [{
      ...{ kind: "swap", slug: "foo", change: "-4", token, amount: token ? "5" : null },
      ...{ tx: hash(2), decimals: (causes as { decimals: unknown }[])[0].decimals },
    }]);
    return (causes as { decimals: unknown }[])[0].decimals;
  };
  assertEquals(await decimals("ETH"), 18);
  // The round's own name for it, and a token only the site lists.
  assertEquals(await decimals("Dollar"), 6);
  assertEquals(await decimals("USDT"), 6);
  assertEquals(await decimals("crvUSD"), 18);
  // The round's DAI here is another token.
  assertEquals(await decimals("DAI"), null);
  assertEquals(await decimals("NOPE"), null);
  assertEquals(await decimals("constructor"), null);
  assertEquals(await decimals(null), null);
});

Deno.test("GET changes: an entry whose causes were cut says how many more there were", async () => {
  const ballot: LoggedCause = { kind: "ballot", tokenId: "1", first: true };
  assertEquals((await shown([ballot], [0], { extra: { left: 21 } })).more, 21);
  assertEquals("more" in await shown([ballot], [0]), false);
});

// ---- the route's memo ----

const moments = async (res: Response) => {
  assertEquals(res.headers.get("Cache-Control"), "no-store");
  return ((await j(res)).changes as { moment: number }[]).map((x) => x.moment);
};

Deno.test("GET changes: a page is read again after 5 seconds, each page by itself", async () => {
  await served(async (h) => {
    const log = await filled(h.kv, [10]);
    const more = async (t: number, before: number) =>
      await log.append(
        entry(t, pic(BigInt(before)), pic(BigInt(t))),
        pic(BigInt(t)),
        await tokenOf(log),
      );
    assertEquals(await moments(await get(h)), [10]);
    await more(20, 10);
    h.clock.now += 4.9;
    assertEquals(await moments(await get(h)), [10]);
    // The same page, asked for in other words.
    assertEquals(await moments(await get(h, "?after=0&limit=100")), [10]);
    assertEquals(await moments(await get(h, "?limit=99")), [10, 20]);
    assertEquals(await moments(await get(h, "?after=5")), [10, 20]);
    h.clock.now += 0.1;
    assertEquals(await moments(await get(h)), [10, 20]);
    await more(30, 20);
    h.clock.now += 4.9;
    assertEquals(await moments(await get(h)), [10, 20]);
    // Another contract's, and back.
    serve(h, manifest({ contract: `0x${"12".repeat(20)}` }));
    assertEquals(await moments(await get(h)), []);
    serve(h, m);
    assertEquals(await moments(await get(h)), [10, 20]);
    // A clock that went back keeps nothing.
    h.clock.now -= 60;
    assertEquals(await moments(await get(h)), [10, 20, 30]);
  });
});

/** The KV, whose lists of log entries are counted and first wait for `on`. */
function counted(kv: Deno.Kv, on: () => unknown = () => {}) {
  const c = { lists: 0, kv };
  c.kv = new Proxy(kv, {
    get(t, prop) {
      if (prop === "list") {
        return async function* (...a: Parameters<Deno.Kv["list"]>) {
          c.lists++;
          await on();
          yield* t.list(...a);
        };
      }
      const v = Reflect.get(t, prop, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return c;
}

Deno.test("GET changes: requests during a read join it; one that takes too long isn't joined", async () => {
  await served(async (h) => {
    await filled(h.kv, [10]);
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const c = counted(h.kv, () => (reached.resolve(), gate.promise));
    h.db.kv = c.kv;
    const asked = [get(h), get(h), get(h, "?after=0")];
    await reached.promise;
    asked.push(get(h));
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(c.lists, 1);
    h.clock.now += 5;
    asked.push(get(h));
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(c.lists, 2);
    gate.resolve();
    for (const res of await Promise.all(asked)) assertEquals(await moments(res), [10]);
    // The older read, done last, isn't what stays.
    assertEquals(await moments(await get(h)), [10]);
    assertEquals(c.lists, 2);
    h.db.kv = h.kv;
  });
});

Deno.test("GET changes: a read that fails late leaves the newer one", async () => {
  await served(async (h) => {
    await filled(h.kv, [10]);
    const late = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const c = counted(h.kv, () => {
      reached.resolve();
      return c.lists === 1 ? late.promise : undefined;
    });
    h.db.kv = c.kv;
    const first = get(h);
    await reached.promise;
    h.clock.now += 5;
    assertEquals(await moments(await get(h)), [10]);
    late.reject(new Error("down"));
    const res = await first;
    assertEquals(res.status, 500);
    await res.body?.cancel();
    assertEquals(await moments(await get(h)), [10]);
    assertEquals(c.lists, 2);
    h.db.kv = h.kv;
  });
});

Deno.test("GET changes: a failed read isn't kept", async () => {
  await served(async (h) => {
    await filled(h.kv, [10]);
    h.db.kv = counted(h.kv, () => Promise.reject(new Error("down"))).kv;
    const [a, b] = await Promise.all([get(h), get(h)]);
    assertEquals([a.status, b.status], [500, 500]);
    await Promise.all([a.body?.cancel(), b.body?.cancel()]);
    h.db.kv = h.kv;
    assertEquals(await moments(await get(h)), [10]);
  });
});

Deno.test("GET changes: 64 pages are kept, the oldest goes first", async () => {
  await served(async (h) => {
    await filled(h.kv, [10]);
    const c = counted(h.kv);
    h.db.kv = c.kv;
    const ask = async (limit: number) => await (await get(h, `?limit=${limit}`)).body?.cancel();
    for (let i = 1; i <= 64; i++) await ask(i);
    assertEquals(c.lists, 64);
    await ask(1);
    assertEquals(c.lists, 64);
    await ask(65);
    assertEquals(c.lists, 65);
    // The second to go is the second asked for.
    await ask(2);
    assertEquals(c.lists, 65);
    await ask(1);
    assertEquals(c.lists, 66);
    await ask(64);
    assertEquals(c.lists, 66);
    await ask(2);
    assertEquals(c.lists, 67);
    // One read again is the newest: the next to go is another.
    h.clock.now += 5;
    await ask(5);
    await ask(66);
    await ask(67);
    assertEquals(c.lists, 70);
    await ask(5);
    assertEquals(c.lists, 70);
    h.db.kv = h.kv;
  });
});

Deno.test("GET changes: the two votes' pages are kept apart", async () => {
  const h = await harness();
  try {
    const real = manifest({ kind: "real", chainId: 1, badge: `0x${"34".repeat(20)}` });
    h.deps.voteRound = () => Promise.resolve({ manifest: real } as VoteRound);
    h.deps.testVoteRound = () => Promise.resolve({ manifest: m } as VoteRound);
    await filled(h.kv, [10]);
    assertEquals(await moments(await h.req("/api/vote/changes")), []);
    assertEquals(await moments(await h.req("/api/vote-test/changes")), [10]);
    // The gate is asked each time, whatever is kept.
    h.deps.testVoteRound = () => Promise.resolve(undefined);
    assertEquals((await h.req("/api/vote-test/changes")).status, 503);
  } finally {
    h.close();
  }
});
