/** The job that writes the ballot's change log: what makes it replay, what a checkpoint may
 * hold, and a log that is whole again after any failure, reorganisation or overlap. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { CallExecutionError, custom, HttpRequestError, toHex } from "viem";
import { changesSince, tellsFunded } from "../../shared/vote/changes.ts";
import { type Checkpoint, checkpointKey, sameCheckpoint } from "../../shared/vote/checkpoint.ts";
import { type Fold, genesis } from "../../shared/vote/quiet-ending.ts";
import {
  checkpointAt,
  ReplayError,
  replayRound,
  type Round,
} from "../../shared/vote/replay-round.ts";
import { pledgeChainId } from "../../shared/vote/typed-data.ts";
import { createDb } from "../db/mod.ts";
import { voteSettingKey } from "../services/vote-active.ts";
import { logVoteChanges, runVoteChanges } from "../services/vote-changes-job.ts";
import { changeLog, type Entry } from "../services/vote-change-log.ts";
import { firstUnlike } from "../services/vote-changes-checks.ts";
import { resolveCauses } from "../services/vote-changes.ts";
import { dropCheckpoint, loadCheckpoint, saveCheckpoint } from "../services/vote-checkpoint.ts";
import {
  blockTime,
  createStateSource,
  stateSourceMemo,
  type VoteRound,
} from "../services/vote-chain.ts";
import { harness } from "./app-helpers.ts";
import {
  at,
  donor,
  ETHER,
  type Ev,
  FakeChain,
  finalReader,
  M,
  type Rules,
  usd,
} from "./vote-fake-chain.ts";

const RULES: Rules = {
  first: [at(100), at(133) + 1, at(165) + 5],
  window: 120,
  drift: false,
};
/** After which nothing is open. */
const END = 195;
const vote = (token: string, ballot: string): Ev => ({
  k: "ballot",
  token,
  ballot: ballot as `0x${string}`,
});
const give = (project: number, dollars: number, by?: number): Ev => ({
  k: "donate",
  project,
  usd: usd(dollars),
  ...(by ? { by } : {}),
});
const open = () => Deno.openKv(":memory:");
const big = (_: string, x: unknown) => typeof x === "bigint" ? String(x) : x;
const count = (of: Record<string, number>, ...names: string[]) =>
  names.reduce((a, n) => a + (of[n] ?? 0), 0);

/** A site with a round on a chain. */
async function world(o: { rules?: Partial<Rules>; kv?: Deno.Kv; chain?: FakeChain } = {}) {
  const kv = o.kv ?? await open();
  const chain = o.chain ?? new FakeChain({ ...RULES, ...o.rules });
  const logged: string[] = [];
  const now = () => chain.head.ts + 3.25;
  const db = createDb(kv, now);
  const deps = { db, now, log: (s: string) => void logged.push(s) };
  return {
    kv,
    chain,
    db,
    deps,
    logged,
    run: (budgetMs?: number, d: VoteRound = chain.round()) =>
      runVoteChanges(deps, d, budgetMs === undefined ? {} : { budgetMs }),
    get m() {
      return chain.manifest();
    },
    log: () => changeLog(kv, chain.manifest()),
    entries: async () => (await changeLog(kv, chain.manifest()).page(0, 500)).entries,
    head: async () => await changeLog(kv, chain.manifest()).head(),
    checkpoint: () => loadCheckpoint(kv, chain.manifest()),
    /** Everything of the log and the checkpoint, as text. */
    async stored(): Promise<string> {
      const out: unknown[] = [];
      for await (const e of kv.list({ prefix: ["vote_log"] })) {
        out.push([e.key, e.value, e.versionstamp]);
      }
      return JSON.stringify(out);
    },
    [Symbol.dispose]: () => kv.close(),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** A replay of the chain as it is, from the beginning. */
async function fullReplay(chain: FakeChain): Promise<Round> {
  const { manifest: m, chain: reads, source } = chain.round();
  const { ballots, committed, rulesHistory } = reads;
  return await replayRound(m, { ...source!, ballots, committed, rulesHistory }, {
    now: chain.head.ts + 1,
    eventsFrom: m.opensAt,
  });
}
/** What the log has to hold: the changes of that replay, from the beginning. */
async function wanted(chain: FakeChain, full: Round, pledges = new Map<string, string>()) {
  const priors = new Map<number, Fold>();
  const { changes } = changesSince(genesis(), full.input, 0, new Map(), chain.head.ts + 1, {
    from: (m, f) => priors.set(m, f),
    quiet: true,
  });
  const d = chain.round();
  const entries: Entry[] = [];
  for (const c of changes) {
    const { n, hash, ts } = chain.blocks[c.block];
    const block = { block: n, hash };
    const since = c.since === undefined ? undefined : chain.blocks[c.since];
    const causes = await resolveCauses(c, {
      source: d.blocks!,
      m: d.manifest,
      pledges: (id) => pledges.get(id) ?? null,
      block,
      ...(since ? { since: { block: since.n, hash: since.hash } } : {}),
      tellsFunded: (asks) => tellsFunded(priors.get(c.moment)!, full.input, c.moment, asks),
    });
    assert(ts < c.moment);
    const { moment, at, moved, amounts, covered } = c;
    const final = moment <= chain.blocks[chain.final].ts + 1;
    const free = covered ? { covered } : {};
    entries.push({ moment, at, block, causes, moved, amounts, ...free, final });
  }
  return { entries, picture: changes.at(-1)?.picture ?? new Map() };
}
/** The log is the full replay's, and the checkpoint too, at its block; the log has reached
 * the head. */
async function assertWhole(w: World, why = "", pledges?: Map<string, string>) {
  const { chain } = w;
  const full = await fullReplay(chain);
  const want = await wanted(chain, full, pledges);
  assertEquals(await w.entries(), want.entries, why);
  const head = await w.head();
  assertEquals([...head.picture], [...want.picture], why);
  const c = await w.checkpoint();
  // A closed round is left as it is.
  if (c?.fold.settled.length !== 3) assertEquals(head.checked?.hash, chain.head.hash, why);
  if (c) {
    assertEquals(chain.blocks[c.block.block].hash, c.block.hash, why);
    assert(sameCheckpoint(c, checkpointAt(full, c.block)), `${why}: the checkpoint differs`);
  }
  return { entries: want.entries, checkpoint: c, full };
}
/** The checkpoint holds nothing that isn't final, and nothing the log hasn't walked. */
async function assertBehind(w: World, why = "") {
  const c = await w.checkpoint();
  if (c) assert(c.block.block <= w.chain.final, `${why}: past the finalized block`);
}

const REPLAY = ["ballots", "stateAt", "committed", "rulesHistory"];
/** Three voters by block 14, the head at 60, final up to 40, and a run that logged it. */
async function ready(o: Parameters<typeof world>[0] = {}) {
  const w = await world(o);
  const { chain } = w;
  chain.to(9);
  chain.add([vote("1", "0xff0102ff")]);
  chain.to(11).add([vote("2", "0x01ff02ff")]);
  chain.to(13).add([vote("3", "0xffff0102")]);
  chain.to(60).finalize(40);
  assertEquals(await w.run(), "replayed");
  assertEquals((await assertWhole(w)).entries.length, 3);
  assertEquals((await w.checkpoint())!.block.block, 40);
  chain.taken();
  return w;
}

// ---- when nothing is new ----

Deno.test("quiet: nothing new: no replay, no state read, checked block moves", async () => {
  using w = await ready();
  const before = await w.checkpoint();
  for (let i = 0; i < 3; i++) {
    const head = w.chain.add();
    assertEquals(await w.run(), "quiet");
    const reads = w.chain.taken();
    assertEquals(count(reads, ...REPLAY), 0);
    assertEquals((await w.head()).checked, {
      block: head.n,
      hash: head.hash,
      time: head.ts,
      eth: "0,0,0,0",
      key: checkpointKey(w.m),
    });
  }
  assertEquals((await w.checkpoint())!, before!);
  await assertWhole(w);
  // The same head again.
  assertEquals(await w.run(), "quiet");
});

Deno.test("quiet: before the opening nothing is read and nothing is written", async () => {
  using w = await world();
  w.chain.to(4);
  assertEquals(await w.run(), "quiet");
  assertEquals(w.chain.taken(), {});
  assertEquals((await w.head()).moment, 0);
});

const AWAKE: { name: string; events: Ev[]; first?: (w: World) => Promise<void> }[] = [
  { name: "an ERC-20 donation", events: [give(0, 30)] },
  { name: "SafeReceived", events: [{ k: "ethIn", project: 0, wei: ETHER / 50n }] },
  {
    name: "ETH leaving a Safe",
    events: [{ k: "ethOut", project: 0, wei: ETHER / 100n }],
    first: async (w) => {
      w.chain.add([{ k: "ethIn", project: 0, wei: ETHER / 50n }]);
      assertEquals(await w.run(), "replayed");
    },
  },
  {
    name: "a balance change with no log",
    events: [{ k: "ethIn", project: 0, wei: ETHER / 50n, silent: true }],
  },
  { name: "a config change", events: [{ k: "goal", project: 2, usd: usd(140) }] },
  { name: "a ballot", events: [vote("1", "0x0102ff02")] },
];
for (const { name, events, first } of AWAKE) {
  Deno.test(`quiet: ${name} makes it replay`, async () => {
    using w = await ready();
    await first?.(w);
    const had = (await w.entries()).length;
    w.chain.add(events);
    w.chain.to(w.chain.head.n + 2);
    assertEquals(await w.run(), "replayed");
    const { entries } = await assertWhole(w);
    assertEquals(entries.length, had + 1);
    w.chain.add();
    // Still not final: the head is quiet.
    assertEquals(await w.run(), "quiet");
  });
}

Deno.test("quiet: a pledge names the site's row, read only when a change needs it", async () => {
  using w = await ready();
  await w.db.pledges.add("foo", {
    company: "Acme",
    amountUsd: 30,
    status: "pledged",
    note: "",
    url: "",
    logoCid: "",
  }, "row-1");
  const id = pledgeChainId("row-1");
  w.chain.add([{ k: "pledge", id, project: 0, usd: usd(30) }]);
  assertEquals(await w.run(), "replayed");
  w.chain.add([{ k: "pledge", id: pledgeChainId("other"), project: 2, usd: usd(20) }]);
  assertEquals(await w.run(), "replayed");
  const { entries } = await assertWhole(w, "", new Map([[id, "Acme"]]));
  assertEquals(entries.slice(-2).map((e) => e.causes.map((c) => "name" in c && c.name)), [
    ["Acme"],
    [null],
  ]);
});

Deno.test("quiet: a burn alone makes it replay and writes a revoked entry", async () => {
  using w = await ready();
  w.chain.add([{ k: "burn", token: "2" }]);
  assertEquals(await w.run(), "replayed");
  const { entries } = await assertWhole(w);
  assertEquals(entries.at(-1)!.causes, [{ kind: "revoked", tokenId: "2" }]);
});

Deno.test("quiet: a mint back alone makes it replay and writes a back entry", async () => {
  using w = await ready();
  w.chain.add([{ k: "burn", token: "2" }]);
  assertEquals(await w.run(), "replayed");
  w.chain.finalize();
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  // The burn is in the checkpoint.
  assertEquals([...(await w.checkpoint())!.burnedFrom.keys()], ["2"]);
  w.chain.add();
  assertEquals(await w.run(), "quiet");
  w.chain.add([{ k: "mint", token: "2" }]);
  assertEquals(await w.run(), "replayed");
  const { entries } = await assertWhole(w);
  assertEquals(entries.at(-1)!.causes, [{ kind: "back", tokenId: "2" }]);
  assertEquals(entries.at(-1)!.moved.length > 0, true);
  // To another wallet it is no change, but it makes it replay: the checkpoint goes over it.
  w.chain.add([{ k: "burn", token: "2" }]);
  w.chain.add([{ k: "mint", token: "2", to: donor(7) }]);
  assertEquals(await w.run(), "replayed");
  w.chain.finalize();
  w.chain.add();
  await w.run();
  const { entries: after, checkpoint } = await assertWhole(w);
  assertEquals(after.length, entries.length + 1);
  assertEquals(after.at(-1)!.causes, [{ kind: "revoked", tokenId: "2" }]);
  assertEquals([...checkpoint!.burnedFrom], []);
});

Deno.test("log: an entry that tells a ballot back as another cause is not confirmed", async () => {
  using w = await ready();
  w.chain.add([{ k: "burn", token: "2" }]);
  w.chain.add([{ k: "mint", token: "2" }]);
  assertEquals(await w.run(), "replayed");
  const { entries, full } = await assertWhole(w);
  const head = await w.head();
  const unconfirmedFrom = async () => {
    const { moment: upTo, token } = await w.head();
    const before = new Map();
    const { changes } = changesSince(genesis(), full.input, 0, before, upTo, { quiet: true });
    return await firstUnlike(w.log(), token, changes, { after: 0, upTo, before });
  };
  assertEquals(await unconfirmedFrom(), null);
  const e = entries.at(-1)!;
  assertEquals(e.causes, [{ kind: "back", tokenId: "2" }]);
  const token = await w.log().truncateFrom(e.moment, head.token);
  await w.log().append({ ...e, causes: [{ kind: "back", tokenId: "3" }] }, head.picture, token);
  assertEquals(await unconfirmedFrom(), e.moment);
});

Deno.test("quiet: a cutoff passing with no event makes it replay", async () => {
  using w = await ready();
  w.chain.to(99);
  assertEquals(await w.run(), "quiet");
  // S-Tier's first tally, at block 100's time.
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  w.chain.add();
  assertEquals(await w.run(), "quiet");
  // The first cutoff is block 110's time: block 109 is the last before it, 110 is past it.
  w.chain.to(108);
  assertEquals(await w.run(), "quiet");
  w.chain.to(109);
  assertEquals(await w.run(), "quiet");
  w.chain.to(110);
  assertEquals(await w.run(), "replayed");
  const { entries } = await assertWhole(w);
  assertEquals(entries.at(-1), {
    ...entries.at(-1)!,
    moment: at(110),
    at: at(110),
    block: { block: 109, hash: w.chain.blocks[109].hash },
    causes: [{ kind: "settled", tier: "S" }],
  });
});

Deno.test("quiet: what was checked under another key makes it replay", async () => {
  using w = await ready();
  const { token, checked } = await w.head();
  await w.log().setChecked({ ...checked!, key: "another" }, token);
  assertEquals(await w.run(), "replayed");
  assertEquals((await w.head()).checked!.key, checkpointKey(w.m));
  assertEquals(await w.run(), "quiet");
});

Deno.test("quiet: a reorg of the checked block makes it replay", async () => {
  using w = await ready();
  w.chain.drop(1);
  w.chain.add();
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  await assertWhole(w);
});

Deno.test("quiet: a log still filling makes it replay", async () => {
  using w = await world();
  w.chain.to(9);
  for (const t of ["1", "2", "3"]) w.chain.add([vote(t, "0x01ff02ff")]);
  w.chain.to(60).finalize(40);
  assertEquals(await w.run(0), "replayed");
  assertEquals((await w.head()).checked, null);
  assertEquals(await w.run(), "replayed");
  await assertWhole(w);
  assertEquals(await w.run(), "quiet");
});

Deno.test("quiet: no checkpoint makes it replay, once one can be made", async () => {
  using w = await world();
  w.chain.to(9).add([vote("1", "0x01ff02ff")]);
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals(await w.checkpoint(), null);
  w.chain.finalize();
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals((await w.checkpoint())!.block.block, 11);
  w.chain.add();
  assertEquals(await w.run(), "quiet");
});

/** Every read of a run failing in turn: the run stops, and `before` the failing step stands
 * however the run ended up to there. */
async function failEachRead(
  make: () => Promise<World>,
  each: (w: World, why: string) => Promise<void>,
): Promise<number> {
  for (let n = 1;; n++) {
    using w = await make();
    const { chain } = w;
    chain.failIn = n;
    const result = await w.run();
    const failed = chain.failIn <= 0;
    chain.failIn = Infinity;
    if (!failed) return n - 1;
    const why = `read ${n} failed`;
    assertEquals(result, "stopped", why);
    const lines = w.logged.filter((s) => s.startsWith("vote changes"));
    assertEquals(lines.length, 1, why);
    assert(!/node\.example|\n/.test(lines[0]), lines[0]);
    await each(w, why);
  }
}

Deno.test("quiet: a failed read moves nothing", async () => {
  let before = "";
  const reads = await failEachRead(async () => {
    const w = await ready();
    w.chain.to(70);
    before = await w.stored();
    return w;
  }, async (w, why) => {
    assertEquals(await w.stored(), before, why);
    assertEquals(await w.run(), "quiet", why);
    await assertWhole(w, why);
  });
  assert(reads >= 5, `${reads} reads`);
});

Deno.test("quiet: a head before what was checked, or before the log, stops the run", async () => {
  using w = await ready();
  w.chain.add([vote("1", "0x0102ff02")]);
  const old = w.chain.round();
  w.chain.to(70);
  assertEquals(await w.run(), "replayed");
  const before = await w.stored();
  assertEquals(await w.run(undefined, old), "stopped");
  assertEquals(await w.stored(), before);
});

Deno.test("quiet: an event a lagging node hid is in the log and the checkpoint once final", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.add();
  w.chain.hidden.add(w.chain.blocks[61].hash);
  assertEquals(await w.run(), "quiet");
  assertEquals((await w.entries()).length, 3);
  // Nothing at the head, but the blocks that became final hold it.
  w.chain.finalize();
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  const { entries, checkpoint } = await assertWhole(w);
  assertEquals(entries.length, 4);
  assertEquals(checkpoint!.block.block, 62);
});

// ---- finality ----

Deno.test("finality: an event that becomes final in a quiet minute is in the next checkpoint", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  const { n } = w.chain.head;
  assertEquals(await w.run(), "replayed");
  assertEquals((await w.checkpoint())!.block.block, 40);
  w.chain.finalize(n - 1);
  w.chain.add();
  assertEquals(await w.run(), "quiet");
  assertEquals((await w.checkpoint())!.block.block, n - 1);
  w.chain.finalize(n);
  w.chain.add();
  // Quiet at the head, but the donation became final.
  assertEquals(await w.run(), "replayed");
  const { checkpoint } = await assertWhole(w);
  assertEquals(checkpoint!.block.block, n);
  assertEquals(checkpoint!.lastState.asks[0], usd(120));
});

Deno.test("finality: F moves with the same state, and no replay, over nothing", async () => {
  using w = await ready();
  const before = (await w.checkpoint())!;
  w.chain.to(80).finalize(70);
  w.chain.taken();
  assertEquals(await w.run(), "quiet");
  assertEquals(count(w.chain.taken(), ...REPLAY), 0);
  const { checkpoint } = await assertWhole(w);
  const b = w.chain.blocks[70];
  assertEquals(checkpoint!, {
    ...before,
    block: { block: 70, timestamp: b.ts, hash: b.hash },
    fold: { ...before.fold, time: b.ts + 1 },
  });
});

Deno.test("finality: F moves with the same state only with equal balances", async () => {
  using w = await ready();
  // ETH that came and went without a log, between the heads checked.
  w.chain.add([{ k: "ethIn", project: 0, wei: ETHER / 50n, silent: true }]);
  w.chain.finalize();
  assertEquals(await w.run(), "replayed");
  assertEquals((await w.checkpoint())!.block.block, 61);

  using v = await ready();
  v.chain.add([{ k: "ethIn", project: 0, wei: ETHER / 50n, silent: true }]);
  assertEquals(await v.run(), "replayed");
  v.chain.finalize();
  v.chain.add();
  // Quiet at the head; the balances at the two finalized blocks differ.
  assertEquals(await v.run(), "replayed");
  const { checkpoint } = await assertWhole(v);
  assertEquals(checkpoint!.lastState.asks[0], usd(110));
});

Deno.test("finality: F moves with the same state only with no tally between", async () => {
  using w = await ready();
  w.chain.to(101).finalize(98);
  assertEquals(await w.run(), "replayed");
  assertEquals((await w.checkpoint())!.fold.open!.baseline, null);
  w.chain.finalize(99); // The tally is at block 99's time and a bit.
  w.chain.add();
  assertEquals(await w.run(), "quiet");
  w.chain.finalize(100);
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  const { checkpoint } = await assertWhole(w);
  assert(checkpoint!.fold.open!.baseline);
});

/** Counts the replays of a run by their first read. */
const replays = (reads: Record<string, number>) => count(reads, "ballots");

Deno.test("finality: a block finalizing during the run: the checkpoint and its check use the F read at the start", async () => {
  using w = await ready();
  w.chain.to(104);
  w.chain.add([vote("1", "0x0102ff02")]);
  w.chain.finalize(95);
  w.chain.to(107);
  assertEquals(await w.run(), "replayed");
  w.chain.finalize(105);
  w.chain.to(108);
  const started = w.chain.calls;
  let moved = 0;
  // From the second read on, another block is final at each.
  w.chain.onCall = (_name, call) => {
    if (call <= started + 1 || w.chain.final >= 107) return;
    w.chain.finalize(w.chain.final + 1);
    moved++;
  };
  w.chain.taken();
  assertEquals(await w.run(), "replayed");
  w.chain.onCall = undefined;
  const reads = w.chain.taken();
  assertEquals([moved, replays(reads), reads.finalized], [2, 2, 1]);
  assertEquals((await w.checkpoint())!.block.block, 105);
  const final = w.chain.final;
  assertEquals(final, 107);
  assertEquals((await w.entries()).at(-1)!.final, true);
  w.chain.add();
  await w.run();
  await assertWhole(w);
});

Deno.test("finality: entries are marked final, in a quiet run too", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.add([give(2, 30)]);
  assertEquals(await w.run(), "replayed");
  const finals = async () => (await w.entries()).map((e) => e.final);
  assertEquals(await finals(), [true, true, true, false, false]);
  w.chain.finalize(61);
  w.chain.add();
  await w.run();
  assertEquals(await finals(), [true, true, true, true, false]);
  w.chain.finalize(62);
  w.chain.add();
  await w.run();
  assertEquals(await finals(), [true, true, true, true, true]);
});

Deno.test("finality: a settlement is final only once every block before its cutoff is", async () => {
  using w = await ready();
  w.chain.to(108);
  assertEquals(await w.run(), "replayed");
  // Block 109 comes one slot late, after the cutoff (block 110's time).
  w.chain.add([], 2);
  w.chain.finalize(108);
  assertEquals(await w.run(), "replayed");
  const last = async () => (await w.entries()).at(-1)!;
  assertEquals([(await last()).block.block, (await last()).final], [108, false]);
  await assertWhole(w);
  // Block 109 comes before it after all, with a ballot: the settlement is another.
  const entries = await w.entries();
  w.chain.drop(1);
  w.chain.add([vote("1", "0x0102ff02")]);
  w.chain.to(112);
  assertEquals(await w.run(), "replayed");
  const { entries: now } = await assertWhole(w);
  assertEquals(now.slice(0, entries.length - 1), entries.slice(0, -1));
  assertEquals(now.at(entries.length - 1)!.block.block, 109);
});

// ---- the full check ----

Deno.test("full check: none before S-Tier's first tally", async () => {
  using w = await ready();
  for (let n = 61; n < 99; n += 2) {
    w.chain.add([give(n % 2 ? 0 : 2, 3)]);
    w.chain.add();
    w.chain.finalize(n);
    w.chain.taken();
    assertEquals(await w.run(), "replayed");
    assertEquals(replays(w.chain.taken()), 1);
    assertEquals((await w.checkpoint())!.block.block, n);
  }
  await assertWhole(w);
});

Deno.test("full check: one per batch of final blocks with a tally or an event; none without", async () => {
  using w = await ready({ rules: { window: 1200 } });
  const { chain } = w;
  chain.to(98).finalize(97);
  await w.run();
  const step = async (final: number, result: string, n: number) => {
    chain.finalize(final);
    chain.add();
    chain.taken();
    assertEquals(await w.run(), result);
    assertEquals(replays(chain.taken()), n, `final ${final}`);
    assertEquals((await w.checkpoint())!.block.block, final);
  };
  chain.to(101);
  await w.run();
  await step(98, "quiet", 0);
  // The first tally, with nothing else in its batch.
  await step(100, "replayed", 2);
  await step(101, "quiet", 0);
  // An event alone is checked once it is final, and not before: a ballot, a donation, both.
  const batches: Ev[][] = [
    [vote("1", "0x0102ff02")],
    [give(0, 2)],
    [vote("1", "0xff0102ff"), give(0, 2)],
  ];
  for (const [i, events] of batches.entries()) {
    for (const e of events) chain.add([e]);
    const { n } = chain.head;
    chain.add();
    chain.taken();
    assertEquals(await w.run(), "replayed");
    assertEquals(replays(chain.taken()), 1, `batch ${i}`);
    await step(n, "replayed", 2);
  }
  // A log that changes nothing is replayed, and no check is due.
  assert(chain.head.n < 130);
  chain.add([{ k: "safeLog", project: 1 }]);
  const { n } = chain.head;
  await w.run();
  await step(n, "replayed", 1);
  await assertWhole(w);
});

/** The stored checkpoint, with its counted ballots changed: a wrong result. */
async function spoil(w: World) {
  const c = (await w.checkpoint())!;
  const accepted = new Map(c.fold.accepted);
  accepted.set("1", [255, 255, 1, 1]);
  const wrong: Checkpoint = { ...c, fold: { ...c.fold, accepted } };
  await saveCheckpoint(w.kv, w.m, wrong);
}

Deno.test("full check: a checkpoint that differs is not saved, the old one is dropped, an error is logged, entries past the last agreed block are written again", async () => {
  using w = await ready();
  const { chain } = w;
  chain.to(101).finalize(98);
  await w.run();
  await assertWhole(w);
  const good = await w.entries();
  await spoil(w);
  // What is logged from here on starts from a wrong result.
  chain.add([give(0, 10)]);
  assertEquals(await w.run(), "replayed");
  chain.add([vote("2", "0xff0102ff")]);
  assertEquals(await w.run(), "replayed");
  const wrong = await w.entries();
  assert(wrong.length > good.length);
  chain.finalize(101);
  chain.add();
  w.logged.length = 0;
  assertEquals(await w.run(), "stopped");
  assert(/ERROR: the checkpoint .* differs from the full replay/.test(w.logged[0]), w.logged[0]);
  assertEquals(await w.checkpoint(), null);
  assertEquals(await w.entries(), good);
  assertEquals((await w.head()).checked, null);
  chain.add();
  assertEquals(await w.run(), "replayed");
  const { entries } = await assertWhole(w);
  assert(entries.length >= good.length);
  assertEquals((await w.checkpoint())!.block.block, 101);
});

Deno.test("full check: a checkpoint that differs is dropped though every entry is right", async () => {
  using w = await ready();
  const { chain } = w;
  chain.to(101).finalize(98);
  await w.run();
  const c = (await w.checkpoint())!;
  const nonces = new Map(c.fold.acceptedNonces).set("1", 7);
  await saveCheckpoint(w.kv, w.m, { ...c, fold: { ...c.fold, acceptedNonces: nonces } });
  chain.finalize(101);
  chain.add();
  const entries = await w.entries();
  assertEquals(await w.run(), "stopped");
  assertEquals(await w.checkpoint(), null);
  assertEquals(await w.entries(), entries);
  chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals((await assertWhole(w)).checkpoint!.block.block, 101);
});

Deno.test("full check: with every write of that failing in turn, the next runs repair it", async () => {
  let n = 1;
  for (;; n++) {
    const raw = await open();
    const gate = gated(raw);
    using w = await ready({ kv: gate.kv });
    const { chain } = w;
    chain.to(101).finalize(98);
    await w.run();
    await spoil(w);
    chain.add([give(0, 10)]);
    await w.run();
    chain.add([vote("2", "0xff0102ff")]);
    await w.run();
    chain.finalize(101);
    chain.add();
    gate.failAt(n);
    await w.run();
    const failed = gate.failed();
    gate.failAt(Infinity);
    if (!failed) break;
    for (let i = 0; i < 3; i++) {
      // Where letting go of the lock failed, it is left behind.
      await w.kv.delete(["lock", "vote_changes:production"]);
      chain.add();
      await w.run();
    }
    await assertWhole(w, `write ${n} failed`);
  }
  assert(n > 4, `${n} writes`);
});

Deno.test("full check: a checkpoint from a replay that is the full one needs no other", async () => {
  using w = await world();
  w.chain.to(9).add([vote("1", "0x01ff02ff")]);
  w.chain.to(120).finalize(118);
  assertEquals(await w.run(), "replayed");
  assertEquals(replays(w.chain.taken()), 1);
  const { checkpoint } = await assertWhole(w);
  assertEquals(checkpoint!.block.block, 118);
});

Deno.test("without a checkpoint, the entries a full replay doesn't confirm are written again", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  await w.run();
  const log = w.log();
  const { token, moment, picture } = await log.head();
  // An entry nothing on the chain explains, after the last right one.
  const other = new Map(picture);
  other.delete(0);
  await log.append(
    {
      moment: moment + 1,
      at: moment,
      block: (await w.entries()).at(-1)!.block,
      causes: [],
      moved: [{ project: 0, from: picture.get(0)!.tier, to: null }],
      amounts: [],
      final: false,
    },
    other,
    token,
  );
  // A correction changes the checkpoint's key: the stored one isn't this round's.
  w.chain.add([{ k: "goal", project: 2, usd: usd(149) }]);
  assertEquals(await w.run(), "replayed");
  await assertWhole(w);
});

Deno.test("without a checkpoint, entries with other awards or causes than the full replay's are written again", async () => {
  for (const what of ["awards", "causes"]) {
    using w = await ready();
    w.chain.add([vote("1", "0x01ffffff")]);
    await w.run();
    const log = w.log();
    const { picture } = await log.head();
    const last = (await w.entries()).at(-1)!;
    const token = await log.truncateFrom(last.moment, (await log.head()).token);
    // The same moves, to another award.
    const other = new Map(picture);
    const moved = last.moved.find((x) => x.to !== null)!.project;
    if (what === "awards") other.set(moved, { ...other.get(moved)!, award: 1n });
    const causes = [{ kind: "ballot" as const, tokenId: "2", first: false }];
    await log.append(what === "causes" ? { ...last, causes } : last, other, token);
    await dropCheckpoint(w.kv, w.m);
    w.chain.add();
    assertEquals(await w.run(), "replayed");
    await assertWhole(w, what);
  }
});

Deno.test("without a checkpoint of its key, a run cut short once entries were taken out leaves none before them", async () => {
  let tested = 0;
  for (let n = 1;; n++) {
    const gate = gated(await open());
    using w = await ready({ kv: gate.kv });
    const { chain } = w;
    const log = w.log();
    const [first] = await w.entries();
    const { token: was } = await log.head();
    const token = await log.truncateFrom(first.moment, was, { repair: true });
    const moves = first.moved.map((x) => [x.project, { tier: x.to!, award: 1n }] as const);
    await log.append(first, new Map(moves), token);
    chain.add();
    // The configuration is read as another for one run, whose nth write fails.
    const d = chain.round();
    const configAnchor = { block: 2, hash: chain.blocks[2].hash };
    gate.failAt(n);
    await w.run(undefined, { ...d, manifest: { ...d.manifest, configAnchor } });
    const failed = gate.failed();
    gate.failAt(Infinity);
    if (!failed) break;
    await w.kv.delete(["lock", "vote_changes:production"]);
    if ((await w.head()).moment === first.moment) continue;
    tested++;
    chain.add();
    await w.run();
    await assertWhole(w, `write ${n}`);
  }
  assert(tested > 3, `${tested} tested`);
});

// ---- what became final ----

Deno.test("final: a donation a node hid at the head gets its own entry once final", async () => {
  using w = await ready();
  const { chain } = w;
  // Its logs are missing while the donation after it is logged: its effect is in that entry.
  chain.add([give(0, 30)]);
  chain.hidden.add(chain.head.hash);
  chain.add([give(2, 30)]);
  assertEquals(await w.run(), "replayed");
  const first = await w.entries();
  assertEquals(first.length, 4);
  chain.add();
  assertEquals(await w.run(), "quiet");
  chain.finalize(62);
  chain.add();
  assertEquals(await w.run(), "stopped");
  assert(w.logged.some((s) => /written again/.test(s)));
  assertEquals((await w.entries()).length, 3);
  assertEquals(await w.checkpoint(), null);
  chain.add();
  assertEquals(await w.run(), "replayed");
  const { entries, checkpoint } = await assertWhole(w);
  assertEquals(entries.length, 5);
  assertEquals(entries[3].causes.map((c) => c.kind), ["donation"]);
  assertEquals(checkpoint!.block.block, 62);
  chain.add();
  assertEquals(await w.run(), "quiet");
});

Deno.test("final: a donation hidden in the block of a logged ballot, too", async () => {
  using w = await ready();
  const { chain } = w;
  // Each alone changes the ballot; together, the same moves are told by one cause more.
  chain.add([vote("1", "0x01ffffff"), {
    k: "pledge",
    id: pledgeChainId("p"),
    project: 0,
    usd: usd(5),
  }]);
  const d = chain.round();
  const { accountingEventBlocks } = d.source!;
  d.source!.accountingEventBlocks = async (from, to) =>
    (await accountingEventBlocks(from, to)).filter((n) => n !== 61);
  assertEquals(await w.run(undefined, d), "replayed");
  // The ask it moved is read at the ballot's block all the same, and its logs tell why.
  const told = (await w.entries()).at(-1)!.causes.map((c) => c.kind);
  assertEquals(told, ["ballot", "pledge"]);
  chain.finalize();
  chain.add();
  assertEquals(await w.run(), "replayed");
  const { entries } = await assertWhole(w);
  assertEquals(entries.at(-1)!.causes.map((c) => c.kind), ["ballot", "pledge"]);
  assertEquals((await w.head()).rewrites, 0);
});

Deno.test("final: what a price did to an ask is told from the block before, also if that was hidden", async () => {
  using w = await ready({ rules: { drift: true } });
  const { chain } = w;
  chain.add([{ k: "ethIn", project: 3, wei: ETHER / 100n }]);
  await w.run();
  // Changes nothing on the ballot, but its block is where the next entry's asks start from.
  chain.add([{ k: "pledge", id: pledgeChainId("p"), project: 1, usd: 0n }]);
  chain.hidden.add(chain.head.hash);
  chain.add([give(2, 30)]);
  assertEquals(await w.run(), "replayed");
  const before = await w.entries();
  chain.finalize();
  chain.add();
  assertEquals(await w.run(), "stopped");
  chain.add();
  assertEquals(await w.run(), "replayed");
  const { entries } = await assertWhole(w);
  // The pledge's block, once read, is a quiet entry: it moved nothing, and its event tells
  // only what the price did there.
  assertEquals(entries.length, before.length + 1);
  const quiet = entries.filter((e) => !before.some((b) => b.moment === e.moment));
  assertEquals(quiet.map((e) => [e.moved.length, e.amounts.length, e.causes.map((x) => x.kind)]), [
    [0, 0, ["price"]],
  ]);
  // Told as a price where the fake chain's ETH moved, else as asks.
  const asks = (es: Entry[]) =>
    es.at(-1)!.causes.filter((x) => x.kind === "ask" || x.kind === "price");
  assert(asks(entries).length && asks(before).length);
  assert(JSON.stringify(asks(entries), big) !== JSON.stringify(asks(before), big));
});

Deno.test("upgrade: a log of bare asks is written again from its first one, prices told", async () => {
  using w = await ready({ rules: { drift: true } });
  const { chain } = w;
  chain.add([{ k: "ethIn", project: 3, wei: ETHER / 100n }]);
  chain.add([give(2, 30)]);
  assertEquals(await w.run(), "replayed");
  const now = await w.entries();
  const old = now.find((e) => e.causes.some((x) => x.kind === "price"));
  assert(old && !old.final);
  // The entry as the log told it before prices: each ask the price moved, bare.
  const causes = old.causes.flatMap((x) =>
    x.kind === "price" ? x.asks.map((a) => ({ kind: "ask" as const, ...a })) : [x]
  );
  const log = w.log();
  const { checked } = await log.head();
  const { picture } = await log.pictureAt(old.moment);
  let { token } = await log.head();
  token = await log.truncateFrom(old.moment, token);
  token = await log.append({ ...old, causes }, picture, token);
  await log.setChecked(checked, token);
  for await (const e of w.kv.list({ prefix: ["vote_log"] })) {
    if (e.key.at(-1) === "causes_format") await w.kv.delete(e.key);
  }
  assertEquals(await w.run(), "stopped");
  assert(w.logged.some((x) => x.includes(`entries from ${now[0].moment} on are written again`)));
  assertEquals(await w.checkpoint(), null);
  assertEquals(await w.run(), "replayed");
  const { entries } = await assertWhole(w);
  assertEquals(entries.find((e) => e.moment === old.moment)?.causes, old.causes);
  // Once upgraded, never again.
  chain.add([give(0, 30)]);
  assertEquals(await w.run(), "replayed");
  assertEquals(w.logged.filter((x) => x.includes("written again")).length, 1);
});

Deno.test("final: an entry nothing on the chain explains, or with another award, is taken out", async () => {
  for (const what of ["extra", "award", "project"]) {
    using w = await ready();
    const { chain } = w;
    chain.add([give(0, 30)]);
    chain.add([give(2, 30)]);
    await w.run();
    const log = w.log();
    const entries = await w.entries();
    const last = entries.at(-1)!;
    const { picture, checked } = await log.head();
    let { token } = await log.head();
    if (what === "extra") {
      const other = new Map(picture);
      other.delete(0);
      const { block } = last;
      token = await log.append(
        {
          ...{ moment: last.moment + 1, at: last.moment, block, causes: [], final: false },
          ...{ moved: [{ project: 0, from: picture.get(0)!.tier, to: null }], amounts: [] },
        },
        other,
        token,
      );
    } else if (what === "project") {
      token = await log.truncateFrom(last.moment, token);
      const causes = last.causes.map((x) => ({ ...x, project: 1 }) as typeof x);
      token = await log.append({ ...last, causes }, picture, token);
    } else {
      token = await log.truncateFrom(last.moment, token);
      const other = new Map(picture);
      const c = last.amounts[0] ?? last.moved.find((x) => x.to)!.project;
      other.set(c, { ...other.get(c)!, award: 7n });
      token = await log.append(last, other, token);
    }
    await log.setChecked(checked, token);
    chain.add();
    chain.finalize();
    chain.add();
    assertEquals(await w.run(), "stopped", what);
    chain.add();
    assertEquals(await w.run(), "replayed", what);
    assertEquals((await assertWhole(w, what)).entries.length, entries.length);
  }
});

Deno.test("final: a change missing after the log's last entry is written in the next run", async () => {
  using w = await ready();
  const { chain } = w;
  chain.add([give(0, 30)]);
  await w.run();
  // As if the award were already what the next donation makes it.
  const log = w.log();
  const last = (await w.entries()).at(-1)!;
  const { picture, checked, token } = await log.head();
  const other = new Map(picture).set(0, { tier: picture.get(0)!.tier, award: usd(110) });
  const cut = await log.truncateFrom(last.moment, token);
  await log.setChecked(checked, await log.append(last, other, cut));
  chain.add([give(0, 10)]);
  assertEquals(await w.run(), "replayed");
  // The donation moves nothing from the head's picture: a quiet entry, which the full
  // replay doesn't confirm (it moves the award there).
  assertEquals((await w.entries()).length, 5);
  chain.finalize();
  chain.add();
  assertEquals(await w.run(), "stopped");
  assertEquals(await w.checkpoint(), null);
  chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals((await assertWhole(w)).entries.length, 5);
});

Deno.test("final: an entry whose causes were cut is confirmed, not taken out again and again", async () => {
  using w = await ready();
  const { chain } = w;
  const ballots = Array.from({ length: 120 }, (_, i) => vote(String(100 + i), "0x01ff02ff"));
  chain.add([...ballots, give(0, 30)]);
  assertEquals(await w.run(), "replayed");
  const entries = await w.entries();
  chain.finalize();
  chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals((await w.checkpoint())!.block.block, 61);
  // Nor by a run that looks at all of them.
  await dropCheckpoint(w.kv, w.m);
  chain.add();
  assertEquals(await w.run(), "replayed");
  const open = (es: Entry[]) => es.map((e) => ({ ...e, final: false }));
  assertEquals(open(await w.entries()), open(entries));
  assert(!w.logged.some((s) => /written again/.test(s)), w.logged.join());
  // But one with a cause the replay doesn't have is.
  const last = (await w.entries()).at(-1)!;
  const { picture, token } = await w.head();
  const causes = [{ kind: "revoked" as const, tokenId: "77" }, ...last.causes.slice(1)];
  await w.log().append(
    { ...last, causes },
    picture,
    await w.log().truncateFrom(last.moment, token, { repair: true }),
  );
  await dropCheckpoint(w.kv, w.m);
  chain.add();
  assertEquals(await w.run(), "replayed");
  assert(w.logged.some((s) => /written again/.test(s)));
  assertEquals((await w.entries()).at(-1)!.causes, last.causes);
});

// ---- the log ----

/** A round's whole life, block by block. */
function story(chain: FakeChain) {
  const say: Record<number, Ev[]> = {
    10: [vote("1", "0xff0102ff")],
    20: [vote("2", "0x01ff02ff"), vote("3", "0xffff0102")],
    30: [give(0, 30)],
    40: [{ k: "ethIn", project: 2, wei: ETHER / 100n }],
    50: [{ k: "pool", usd: usd(500) }],
    55: [{ k: "pool", usd: usd(320) }],
    60: [{ k: "goal", project: 1, usd: usd(90) }],
    70: [{ k: "pledge", id: pledgeChainId("x"), project: 1, usd: usd(20) }],
    80: [{ k: "burn", token: "3" }],
    85: [vote("4", "0x0102ff02")],
    99: [vote("5", "0x01ffff02")],
    103: [vote("2", "0x01ff0203"), give(0, 10)],
    107: [{ k: "withdraw", project: 3, on: true }],
    125: [vote("1", "0x01ff0203")],
    138: [vote("2", "0x01ffff02")],
    145: [{ k: "ethOut", project: 2, wei: ETHER / 200n }],
    170: [vote("4", "0x01ff0302")],
  };
  while (chain.head.n < END) chain.add(say[chain.blocks.length] ?? []);
}

Deno.test("log: filled from the opening over several runs within the budget", async () => {
  using w = await world();
  story(w.chain);
  w.chain.finalize();
  const lengths: number[] = [];
  let runs = 0;
  for (; runs < 100; runs++) {
    assertEquals(await w.run(0), "replayed");
    const n = (await w.entries()).length;
    assert(n >= (lengths.at(-1) ?? 0));
    lengths.push(n);
    const c = await w.checkpoint();
    // Never past the log.
    if (c && n) assert(c.block.timestamp + 1 >= (await w.head()).moment - 12 * 12);
    if ((await w.head()).checked) break;
  }
  const { entries } = await assertWhole(w);
  assert(runs > 8, `${runs} runs`);
  assertEquals(entries.length, lengths.at(-1));
  assert(new Set(lengths).size > 8, "it grew over the runs");
});

Deno.test("log: the budget is looked at between entries, and one is always written", async () => {
  using w = await world();
  story(w.chain);
  w.chain.finalize(180);
  // The time is over while the first entry's block is read: after the replay's last check
  // of its head and its finalized block.
  const now = Date.now;
  let since = -1;
  w.chain.onCall = (name) => {
    if (name === "confirmHead" && since < 0) since = 0;
    else if (name === "blockAt" && since >= 0 && ++since === 2) Date.now = () => now() + 60_000;
  };
  let runs = 0;
  try {
    while (!(await w.head()).checked && ++runs < 60) {
      [Date.now, since] = [now, -1];
      assertEquals(await w.run(), "replayed");
      assertEquals((await w.entries()).length, runs);
    }
  } finally {
    Date.now = now;
    w.chain.onCall = undefined;
  }
  assert(runs > 10, `${runs} runs`);
  await assertWhole(w);
});

Deno.test("log: filled from the opening in one run, the state cache read by the next", async () => {
  using w = await world();
  story(w.chain);
  w.chain.finalize(180);
  assertEquals(await w.run(), "replayed");
  const first = w.chain.taken();
  const { entries } = await assertWhole(w);
  assert(entries.length > 10, `${entries.length} entries`);
  assert(first.stateAt > 10);
  // A full replay again: the states of final blocks come from KV.
  w.chain.add([{ k: "goal", project: 3, usd: usd(140) }]);
  w.chain.taken();
  assertEquals(await w.run(), "replayed");
  assert(w.chain.taken().stateAt < first.stateAt / 2);
});

Deno.test("log: marked final, blocks and causes as the chain has them", async () => {
  using w = await world();
  story(w.chain);
  w.chain.finalize(140);
  await w.run();
  const { entries } = await assertWhole(w);
  const kinds = new Set(entries.flatMap((e) => e.causes.map((c) => c.kind)));
  for (const k of ["ballot", "revoked", "donation", "pledge", "goal", "pool", "settled"]) {
    assert(kinds.has(k as never), k);
  }
  assert(entries.some((e) => e.final) && entries.some((e) => !e.final));
  const donation = entries.flatMap((e) => e.causes).find((c) => c.kind === "donation")!;
  assertEquals("donor" in donation && donation.donor?.toLowerCase(), donor(1));
});

Deno.test("log: a reorg removes the tail and writes it again", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.add([give(2, 30)]);
  w.chain.add([{ k: "pool", usd: usd(300) }]);
  await w.run();
  const before = await w.entries();
  assertEquals(before.length, 6);
  w.chain.drop(2);
  w.chain.add([give(0, 20)]);
  w.chain.add();
  w.chain.add([give(2, 35)]);
  assertEquals(await w.run(), "replayed");
  const { entries, checkpoint } = await assertWhole(w);
  assertEquals(entries.slice(0, 4), before.slice(0, 4));
  assertEquals(entries.length, 6);
  assertEquals(checkpoint!.block.block, 40);
  // Gone altogether, with nothing in its place.
  w.chain.drop(1);
  w.chain.add();
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  assertEquals((await assertWhole(w)).entries.length, 5);
});

Deno.test("log: an entry of a block the chain no longer reaches, though its time has passed, is gone", async () => {
  using w = await ready();
  w.chain.add();
  w.chain.add();
  w.chain.add([give(0, 30)]);
  await w.run();
  assertEquals((await w.entries()).at(-1)!.block.block, 63);
  // (As a run leaves it that stopped before its end: nothing says the head is behind.)
  await w.log().setChecked(null, (await w.head()).token);
  // Fewer blocks, later ones, with a change before that entry.
  w.chain.drop(3);
  w.chain.add([give(2, 30)]);
  w.chain.add([], 8);
  assertEquals(await w.run(), "replayed");
  const { entries } = await assertWhole(w);
  assertEquals(entries.map((e) => e.block.block), [10, 12, 14, 61]);
});

Deno.test("log: two runs at once: one works", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  const results = await Promise.all([w.run(), w.run()]);
  assertEquals(results.toSorted(), ["locked", "replayed"]);
  await assertWhole(w);
  // The lock was let go.
  assertEquals(await w.run(), "quiet");
});

Deno.test("log: a lock left behind is taken over once it expired, and only its owner lets it go", async () => {
  using w = await ready();
  const key = ["lock", "vote_changes:production"];
  await w.kv.set(key, w.deps.now());
  assertEquals(await w.run(), "locked");
  w.chain.to(w.chain.head.n + 26); // 312 s.
  assertEquals(await w.run(), "quiet");
  assertEquals((await w.kv.get(key)).value, null);
  // A run that outlasted its lock doesn't let go of another's.
  w.chain.add();
  const { hold, release } = holdAt(w.chain, 1);
  const slow = w.run();
  await hold;
  await w.kv.set(key, w.deps.now() + 1);
  release();
  assertEquals(await slow, "quiet");
  assertEquals((await w.kv.get(key)).value, w.deps.now() + 1);
});

Deno.test("log: another writer, between any two of a run's looks at the log, ends it", async () => {
  let n = 1;
  for (;; n++) {
    using w = await ready();
    const { chain } = w;
    chain.add([give(0, 30)]);
    chain.add([give(2, 30)]);
    await w.run();
    // A reorg, an entry, entries to mark final, a checkpoint.
    chain.drop(1);
    chain.add([give(2, 35)]);
    chain.finalize(61);
    let gets = 0;
    const get = w.db.kv.get.bind(w.db.kv);
    w.db.kv.get = (async (key: Deno.KvKey, ...a: []) => {
      if (key.at(-1) === "changes_head" && ++gets === n) {
        // As another run leaves it: only its version is another.
        const { value } = await w.kv.get(key);
        await w.kv.set(key, value);
      }
      return await get(key, ...a);
    }) as typeof get;
    const result = await w.run();
    w.db.kv.get = get;
    if (gets < n) break;
    // Until the run has taken the head (tidy, then head), it is the newer one it takes.
    assertEquals(result, n > 2 ? "stopped" : "replayed", `look ${n}`);
    chain.add();
    await w.run();
    await assertWhole(w, `look ${n}`);
  }
  assert(n > 10, `${n} looks`);
});

/** Stops a run at its nth read from now. */
function holdAt(chain: FakeChain, n: number) {
  const hit = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const stop = chain.calls + n;
  chain.onCall = (_name, call) => {
    if (call !== stop) return;
    hit.resolve();
    return gate.promise;
  };
  return { hold: hit.promise, release: gate.resolve };
}

Deno.test("log: a run that outlasts its lock, at any read, leaves the other's log as it is", async () => {
  let stopped = 0;
  for (let n = 1;; n++) {
    using w = await ready();
    w.chain.to(100).finalize(98);
    await w.run();
    w.chain.add([give(0, 10)]);
    w.chain.add([vote("2", "0x0102ff02")]);
    w.chain.finalize(102);
    const { hold, release } = holdAt(w.chain, n);
    let ended = false;
    const slow = w.run().finally(() => ended = true);
    await Promise.race([hold, slow]);
    if (ended) {
      assert(n > 12, `${n} reads`);
      break;
    }
    await w.kv.delete(["lock", "vote_changes:production"]);
    w.chain.add([give(2, 10)]);
    const fast = await w.run();
    assertEquals(fast, "replayed");
    const entries = await w.entries();
    release();
    if (await slow === "stopped") stopped++;
    assertEquals(await w.entries(), entries, `held at read ${n}`);
    w.chain.add();
    await w.run();
    await assertWhole(w, `held at read ${n}`);
  }
  assert(stopped > 6, `${stopped} stopped`);
});

Deno.test("log: a transaction the node doesn't have yet: stopped, retried", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  const before = await w.stored();
  w.chain.noReceipts = true;
  assertEquals(await w.run(), "stopped");
  assertEquals(await w.stored(), before);
  w.chain.noReceipts = false;
  assertEquals(await w.run(), "replayed");
  await assertWhole(w);
});

Deno.test("log: whichever read fails, the run stops and the next writes what is left", async () => {
  const reads = await failEachRead(async () => {
    const w = await ready();
    w.chain.to(101).finalize(98);
    await w.run();
    w.chain.add([give(0, 10)]);
    w.chain.add([vote("2", "0x0102ff02")]);
    w.chain.finalize(101);
    w.logged.length = 0;
    return w;
  }, async (w, why) => {
    const c = (await w.checkpoint())!;
    assert(c.block.block === 98, why);
    assertEquals(await w.run(), "replayed", why);
    await assertWhole(w, why);
  });
  assert(reads > 25, `${reads} reads`);
});

/** A KV whose nth write from `failAt` throws, before it lands or after it did. `look`
 * runs around every write. */
function gated(kv: Deno.Kv, look: () => unknown = () => {}) {
  let left = Infinity;
  let when: "before" | "after" = "before";
  let failed = false;
  const proxy = new Proxy(kv, {
    get(t, prop) {
      if (prop === "atomic") {
        return () => {
          const op = t.atomic();
          const commit = op.commit.bind(op);
          op.commit = async () => {
            const fails = --left === 0;
            if (fails) failed = true;
            if (fails && when === "before") throw new Error("kv write failed");
            await look();
            const r = await commit();
            await look();
            if (fails) throw new Error("kv write failed");
            return r;
          };
          return op;
        };
      }
      const v = Reflect.get(t, prop, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return {
    kv: proxy,
    failed: () => failed,
    failAt(n: number, at: "before" | "after" = "before") {
      [left, when, failed] = [n, at, false];
    },
  };
}

Deno.test("log: whichever KV write fails, before or after it landed, the next runs finish it", async () => {
  for (const when of ["before", "after"] as const) {
    let n = 1;
    for (;; n++) {
      const gate = gated(await open());
      using w = await ready({ kv: gate.kv });
      w.chain.to(101).finalize(98);
      await w.run();
      w.chain.add([give(0, 10)]);
      w.chain.add([vote("2", "0x0102ff02")]);
      await w.run();
      // A reorg, new entries, entries to mark final, a checkpoint to check.
      w.chain.drop(1);
      w.chain.add([vote("3", "0x01ffff02")]);
      w.chain.add([give(2, 10)]);
      w.chain.finalize(102);
      gate.failAt(n, when);
      await w.run();
      const failed = gate.failed();
      gate.failAt(Infinity);
      if (!failed) break;
      // The lock may have been left behind.
      await w.kv.delete(["lock", "vote_changes:production"]);
      await assertBehind(w, `write ${n} failed`);
      w.chain.add();
      await w.run();
      w.chain.add();
      await w.run();
      await assertWhole(w, `write ${n} failed ${when} it landed`);
    }
    assert(n > 8, `${n} writes`);
  }
});

Deno.test("log: a checkpoint that can't be saved is logged, and the run goes on", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.finalize();
  // The pointer is taken by another save while this one writes its chunks.
  const set = w.db.kv.set.bind(w.db.kv);
  w.db.kv.set = (async (key: Deno.KvKey, ...a: [unknown]) => {
    const r = await set(key, ...a);
    if (key[4] === "checkpoint" && key.length === 7) {
      w.db.kv.set = set;
      await saveCheckpoint(w.db.kv, w.m, (await w.checkpoint())!);
    }
    return r;
  }) as typeof set;
  assertEquals(await w.run(), "replayed");
  assert(w.logged.some((s) => /another save or drop came first/.test(s)));
  assertEquals((await w.checkpoint())!.block.block, 40);
  w.chain.add();
  await w.run();
  assertEquals((await assertWhole(w)).checkpoint!.block.block, 61);
});

/** What a run has to do: entries to take out, to mark final and to write, and a checkpoint
 * to check; where its checkpoint is wrong, or can't be gone on from, to drop it. */
const TO_DO: [string, ((c: Checkpoint) => Checkpoint) | null][] = [
  ["a checkpoint that is right", null],
  ["a wrong one", (c) => ({
    ...c,
    fold: { ...c.fold, acceptedNonces: new Map(c.fold.acceptedNonces).set("1", 7) },
  })],
  ["one refused", (c) => ({ ...c, transcript: { ...c.transcript, count: 99 } })],
];
for (const [name, wrong] of TO_DO) {
  Deno.test(`log: in maintenance nothing is replayed or written any more, with ${name}`, async () => {
    let stops = 0;
    for (const by of ["reads", "writes"]) {
      for (let n = 0;; n++) {
        using w = await ready();
        const { chain } = w;
        chain.to(101).finalize(98);
        await w.run();
        chain.add([give(0, 30)]);
        chain.add([give(2, 30)]);
        await w.run();
        assertEquals((await w.entries()).length, 5);
        chain.drop(1);
        chain.add([give(2, 32)]);
        if (wrong) await saveCheckpoint(w.kv, w.m, wrong((await w.checkpoint())!));
        chain.finalize(102);
        chain.add();
        let [on, count, started] = [n === 0, 0, ""];
        const late: string[] = [];
        chain.onCall = (read) => {
          if (on && read === "ballots" && started !== "rulesHistory") late.push(read);
          if (by === "reads" && ++count === n) [on, started] = [true, read];
        };
        const atomic = w.kv.atomic.bind(w.kv);
        w.kv.atomic = () => {
          const op = atomic();
          const [commit, mutate] = [op.commit.bind(op), op.mutate.bind(op)];
          let key: Deno.KvKey = [];
          op.mutate = (...ms) => {
            key = ms[0]?.key ?? key;
            return mutate(...ms);
          };
          op.commit = async () => {
            // A write begun goes on to its end. (What is kept of the chain has its own test.)
            if (on && by === "reads" && key[0] === "vote_log") late.push(key.join("/"));
            const r = await commit();
            if (by === "writes" && key[0] === "vote_log" && ++count === n) on = true;
            return r;
          };
          return op;
        };
        const maintenance = { on: () => Promise.resolve(on) } as never;
        const result = await runVoteChanges({ ...w.deps, maintenance }, chain.round());
        w.kv.atomic = atomic;
        chain.onCall = undefined;
        if (!on) break;
        stops++;
        assertEquals(late, [], `${by} ${n}`);
        if (by === "reads" && started !== "confirmHead") assertEquals(result, "stopped");
        for (let i = 0; i < 3; i++) {
          chain.add();
          await w.run();
        }
        await assertWhole(w, `${by} ${n}`);
      }
    }
    assert(stops > 10, `${stops}`);
  });
}

Deno.test("log: in maintenance a truncation cut short isn't finished", async () => {
  const gate = gated(await open());
  using w = await ready({ kv: gate.kv });
  const { token } = await w.head();
  gate.failAt(2);
  await assertRejects(() => w.log().truncateFrom(1, token));
  gate.failAt(Infinity);
  const before = await w.stored();
  const maintenance = { on: () => Promise.resolve(true) } as never;
  assertEquals(await runVoteChanges({ ...w.deps, maintenance }, w.chain.round()), "stopped");
  assertEquals(await w.stored(), before);
});

Deno.test("log: in maintenance no chain read is kept", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.add([{ k: "goal", project: 3, usd: usd(149) }]);
  w.chain.finalize();
  const cached = async () => (await Array.fromAsync(w.kv.list({ prefix: ["vote"] }))).length;
  const before = await cached();
  let on = false;
  w.chain.onCall = (name) => void (on ||= name === "ballots");
  const maintenance = { on: () => Promise.resolve(on) } as never;
  assertEquals(await runVoteChanges({ ...w.deps, maintenance }, w.chain.round()), "stopped");
  w.chain.onCall = undefined;
  assertEquals(await cached(), before);
  assertEquals(await w.run(), "replayed");
  assert(await cached() > before);
});

Deno.test("log: an entry gone from below the checkpoint takes the checkpoint with it", async () => {
  for (const fails of [false, true]) {
    using w = await ready();
    const { chain } = w;
    const log = w.log();
    const last = (await w.entries()).at(-1)!;
    const { picture, token } = await log.head();
    // Not marked final, though its block is.
    await log.append(
      { ...last, final: false },
      picture,
      await log.truncateFrom(last.moment, token, { repair: true }),
    );
    chain.add();
    const d = chain.round();
    const { blockAt } = d.source!;
    // Once, the node has another block there.
    let asked = 0;
    d.source!.blockAt = async (n) => {
      const b = await blockAt!(n);
      return n === last.block.block && !asked++ ? { ...b, hash: chain.head.hash } : b;
    };
    // The run's next read after the truncation fails: the next run goes on from there.
    if (fails) d.source!.ethBalances = () => Promise.reject(new Error("down"));
    assertEquals(await w.run(undefined, d), fails ? "stopped" : "replayed");
    if (fails) assertEquals(await w.checkpoint(), null);
    chain.add();
    await w.run();
    await assertWhole(w, `${fails}`);
  }
});

Deno.test("log: a round that closed without a pool is left alone, once it was looked at", async () => {
  const chain = new FakeChain(RULES);
  chain.blocks.length = 1;
  chain.final = 0;
  chain.add([]);
  using w = await world({ chain });
  chain.to(9).add([vote("1", "0xff0102ff")]);
  chain.to(60).finalize(40);
  assertEquals(await w.run(), "replayed");
  chain.to(END + 20).finalize(END);
  assertEquals(await w.run(), "replayed");
  assertEquals((await w.head()).moment, 0);
  chain.add();
  chain.taken();
  // The first run with nothing to do marks the round as over.
  assertEquals(await w.run(), "quiet");
  const before = await w.stored();
  assertEquals(await w.run(), "quiet");
  assertEquals(chain.taken(), {});
  assertEquals(await w.stored(), before);
});

Deno.test("log: a round first looked at after it closed is logged", async () => {
  using w = await world();
  story(w.chain);
  w.chain.to(END + 20).finalize();
  assertEquals(await w.run(), "replayed");
  assert((await assertWhole(w)).entries.length > 10);
});

Deno.test("log: at most 100 causes an entry, in the spec's order, the rest logged", async () => {
  using w = await ready();
  const ballots = Array.from({ length: 120 }, (_, i) => vote(String(100 + i), "0x01ff02ff"));
  w.chain.add([...ballots, give(0, 30)]);
  assertEquals(await w.run(), "replayed");
  const { causes } = (await w.entries()).at(-1)!;
  assertEquals(causes.length, 100);
  assert(causes.every((c) => c.kind === "ballot" && c.first));
  assert(w.logged.some((s) => /21 causes/.test(s)), w.logged.join());
  w.chain.add();
  assertEquals(await w.run(), "quiet");
});

Deno.test("log: an entry over the KV limit loses the causes that don't fit", async () => {
  using w = await ready();
  const events: Ev[] = [];
  for (let i = 0; i < 80; i++) {
    const id = `row-${i}`;
    await w.db.pledges.add("foo", {
      company: "é".repeat(600),
      amountUsd: 1,
      status: "pledged",
      note: "",
      url: "",
      logoCid: "",
    }, id);
    events.push({ k: "pledge", id: pledgeChainId(id), project: 0, usd: usd(1) });
  }
  w.chain.add(events);
  assertEquals(await w.run(), "replayed");
  const { causes } = (await w.entries()).at(-1)!;
  assert(causes.length > 30 && causes.length < 80, `${causes.length}`);
  assert(w.logged.some((s) => new RegExp(`${80 - causes.length} causes`).test(s)));
});

Deno.test("log: a head that changes before an entry is written stops the run", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  const before = await w.stored();
  // Reorganised while the causes are read.
  w.chain.onCall = (name) => {
    if (name !== "transfers") return;
    w.chain.onCall = undefined;
    const { head } = w.chain;
    w.chain.drop(1);
    w.chain.add([give(0, 25)]);
    w.chain.blocks.push({ ...head, n: head.n + 1, ts: head.ts + 12, events: [] });
  };
  assertEquals(await w.run(), "stopped");
  assertEquals(await w.stored(), before);
});

Deno.test("log: a head that changes during a quiet run stops it", async () => {
  using w = await ready();
  w.chain.add();
  const before = await w.stored();
  // The last read before its end: the head is another block, as quiet.
  w.chain.onCall = (name) => {
    if (name !== "activity") return;
    w.chain.onCall = undefined;
    w.chain.drop(1);
    w.chain.add();
  };
  assertEquals(await w.run(), "stopped");
  assertEquals(await w.stored(), before);
});

Deno.test("log: a block with another time than the one replayed isn't written", async () => {
  using w = await world();
  w.chain.to(9).add([vote("1", "0xff0102ff")]);
  w.chain.to(60).finalize(40);
  const d = w.chain.round();
  const { blockAt } = d.source!;
  let reads = 0;
  d.source!.blockAt = async (n) => {
    const b = await blockAt!(n);
    // Its first read is the replay's, the next the entry's.
    return n === 10 && ++reads > 1 ? { ...b, timestamp: b.timestamp + 1 } : b;
  };
  assertEquals(await w.run(undefined, d), "stopped");
  assertEquals(reads, 2);
  assertEquals((await w.entries()).length, 0);
});

Deno.test("log: entries are taken out only as the pinned head's chain has them gone", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  const before = await w.stored();
  const d = w.chain.round();
  w.chain.drop(2);
  w.chain.add();
  w.chain.add();
  assertEquals(await w.run(undefined, d), "stopped");
  assertEquals(await w.stored(), before);
});

Deno.test("log: a checkpoint whose block isn't canonical isn't gone on from", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.finalize();
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  // What was final is gone.
  w.chain.final = 40;
  w.chain.drop(2);
  w.chain.add([give(0, 20)]);
  w.chain.add();
  w.chain.finalize();
  assertEquals(await w.run(), "replayed");
  assert(w.logged.some((s) => /isn't canonical/.test(s)));
  // (The entry was final, and its block alone isn't looked at again.)
  const c = (await w.checkpoint())!;
  assert(sameCheckpoint(c, checkpointAt(await fullReplay(w.chain), c.block)));
});

/** A run whose source hides badge moves, or ballots. */
function lying(w: World, what: string): VoteRound {
  const d = w.chain.round();
  const { ballots, committed } = d.chain;
  d.chain.ballots = async (...a) => ({ ...await ballots(...a), [what]: [] });
  // The badge that voted again is asked about.
  if (what === "badgeMoves") {
    d.chain.committed = async (b, ids) => {
      const r = await committed(b, ids);
      return { ...r, exists: ids.map((id) => id !== 1n && r.exists![ids.indexOf(id)]) };
    };
  }
  return d;
}
const LIES = [["badgeMoves", "burns_mismatch"], ["events", "transcript_mismatch"]];

Deno.test("resume: a missed burn, and ballots that don't match the contract, drop the checkpoint and stop the run", async () => {
  for (const [what, code] of LIES) {
    using w = await ready();
    w.chain.add([{ k: "burn", token: "2" }, vote("1", "0x0102ff02")]);
    const [entries, head] = [await w.entries(), await w.head()];
    assertEquals(await w.run(undefined, lying(w, what)), "stopped");
    assert(w.logged.some((s) => s.includes(code)), w.logged.join());
    assertEquals(await w.checkpoint(), null);
    assertEquals([await w.entries(), await w.head()], [entries, head]);
    // A full replay failing the same way changes nothing.
    const before = await w.stored();
    assertEquals(await w.run(undefined, lying(w, what)), "stopped");
    assertEquals(await w.stored(), before);
    assertEquals(await w.run(), "replayed");
    await assertWhole(w, what);
  }
});

Deno.test("resume: the full check failing so keeps the checkpoint", async () => {
  for (const [what, code] of LIES) {
    using w = await ready();
    const { chain } = w;
    chain.to(101).finalize(98);
    await w.run();
    chain.add([{ k: "burn", token: "2" }, vote("1", "0x0102ff02")]);
    chain.finalize();
    const d = chain.round();
    const bad = lying(w, what);
    const { ballots, committed } = d.chain;
    let replay = 0;
    d.chain.ballots = (...a) => (++replay > 1 ? bad.chain : { ballots }).ballots(...a);
    d.chain.committed = (...a) => (replay > 1 ? bad.chain : { committed }).committed(...a);
    assertEquals(await w.run(undefined, d), "stopped");
    assertEquals(replay, 2);
    assert(w.logged.some((s) => s.includes(code)), w.logged.join());
    assertEquals((await w.checkpoint())!.block.block, 98);
  }
});

const REFUSED: { name: string; of: (c: Checkpoint) => Checkpoint }[] = [
  {
    name: "other projects",
    of: (c) => ({ ...c, fold: { ...c.fold, accepted: new Map([["1", [1, 255]]]) } }),
  },
  { name: "a time past the head", of: (c) => ({ ...c, fold: { ...c.fold, time: at(900) } }) },
  { name: "other records", of: (c) => ({ ...c, transcript: { ...c.transcript, count: 99 } }) },
  {
    name: "no pool",
    of: (c) => ({ ...c, lastState: { ...c.lastState, poolInitialized: false } }),
  },
];
for (const { name, of } of REFUSED) {
  Deno.test(`resume: a checkpoint with ${name} is dropped, and the next run replays it all`, async () => {
    using w = await ready();
    await saveCheckpoint(w.kv, w.m, of((await w.checkpoint())!));
    w.chain.add([{ k: "safeLog", project: 0 }]);
    w.chain.finalize();
    assertEquals(await w.run(), "stopped");
    assertEquals(await w.checkpoint(), null);
    assert(w.logged.some((s) => /the checkpoint is dropped/.test(s)), w.logged.join());
    w.chain.add();
    assertEquals(await w.run(), "replayed");
    await assertWhole(w);
  });
}

Deno.test("resume: a checkpoint past what the log holds is dropped", async () => {
  using w = await ready();
  w.chain.to(120).finalize(118);
  await w.run();
  const last = (await w.entries()).at(-1)!;
  assertEquals(last.causes, [{ kind: "settled", tier: "S" }]);
  await w.log().truncateFrom(last.moment, (await w.head()).token, { repair: true });
  w.chain.add();
  assertEquals(await w.run(), "stopped");
  assertEquals(await w.checkpoint(), null);
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  await assertWhole(w);
});

Deno.test("resume: an initiative the manifest lacks keeps the checkpoint", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  const before = await w.stored();
  const d = w.chain.round();
  d.chain.rulesHistory = () => {
    const addedAt: { block: number; logIndex: number }[] = [];
    addedAt[M] = { block: 61, logIndex: 0 };
    return Promise.resolve({ addedAt, pool: [] });
  };
  assertEquals(await w.run(undefined, d), "stopped");
  assert(w.logged.at(-1)!.includes("round_out_of_date"));
  assertEquals(await w.stored(), before);
});

// ---- what a run logs ----

const BODY = Array.from(
  { length: 150 },
  (_, i) => `{"method":"eth_call","data":"0x${"ab".repeat(400)}${i.toString(16)}"}`,
);
/** Errors that carry what no log line may. */
const LOUD: [string, () => Error][] = [
  ["burns_mismatch", () =>
    new ReplayError(
      "burns_mismatch",
      `burns_mismatch: badges ${
        Array.from({ length: 150 }, (_, i) => 70000 + i).join(", ")
      } don't match the burns and mints read up to block 9`,
    )],
  ["an HTTP request", () =>
    new HttpRequestError({
      url: "https://node.example/secret-key",
      status: 503,
      body: BODY.map((x) => JSON.parse(x)),
      details: "upstream is busy, see https://node.example/secret-key",
    })],
  ["a contract call", () =>
    new CallExecutionError(
      new HttpRequestError({
        url: "https://node.example/secret-key",
        body: BODY.map((x) => JSON.parse(x)),
        details: "execution reverted",
      }) as never,
      { data: `0x${"cd".repeat(5000)}`, to: donor(1) },
    )],
  ["a long message", () => new Error(`no block 0x${"12".repeat(32)} ${"x ".repeat(5000)}\nend`)],
];
for (const [name, error] of LOUD) {
  Deno.test(`logged: ${name} is one short line without ids, data or URLs`, async () => {
    using w = await ready();
    w.chain.add([give(0, 30)]);
    w.chain.finalize();
    const d = w.chain.round();
    d.source!.activity = () => Promise.reject(error());
    assertEquals(await w.run(undefined, d), "stopped");
    // And what a run goes on after.
    const set = w.db.kv.set.bind(w.db.kv);
    w.db.kv.set = ((key: Deno.KvKey, ...a: [unknown]) =>
      key[4] === "checkpoint" ? Promise.reject(error()) : set(key, ...a)) as typeof set;
    assertEquals(await w.run(), "replayed");
    w.db.kv.set = set;
    assertEquals(w.logged.length, 2);
    for (const s of w.logged) {
      assert(s.startsWith("vote changes (production): "), s);
      assert(s.length <= 300, `${s.length}`);
      assert(!/\n|700\d\d|node\.example|secret|Request body|URL:|0x[0-9a-f]{16}/i.test(s), s);
      assert(s.length > 40, s);
      if (name === "an HTTP request") {
        assert(s.endsWith("HTTP request failed. upstream is busy, see <rpc>"), s);
      }
    }
  });
}

Deno.test("log: a closed round is left alone, without a read of the chain", async () => {
  using w = await world();
  story(w.chain);
  w.chain.finalize(150);
  await w.run();
  w.chain.add();
  // All settled at the head, not final yet.
  await w.run();
  w.chain.finalize();
  w.chain.add();
  await w.run();
  const { checkpoint } = await assertWhole(w);
  assertEquals(checkpoint!.fold.settled.length, 3);
  w.chain.taken();
  // The first run with nothing to do marks the round as over.
  assertEquals(await w.run(), "quiet");
  const before = await w.stored();
  w.chain.add([give(0, 10)]);
  // From then on a run reads the mark and what it names, and takes no lock.
  const { kv } = w.db;
  const read: Deno.KvKeyPart[] = [];
  const [get, getMany, list] = [kv.get.bind(kv), kv.getMany.bind(kv), kv.list.bind(kv)];
  kv.get = ((key: Deno.KvKey) => (read.push(key.at(-1)!), get(key))) as typeof kv.get;
  kv.getMany = ((keys: Deno.KvKey[]) => {
    read.push(...keys.map((k) => k.at(-1)!));
    return getMany(keys);
  }) as typeof kv.getMany;
  kv.list =
    ((...a: Parameters<typeof kv.list>) => (read.push("list"), list(...a))) as typeof kv.list;
  assertEquals(await w.run(), "quiet");
  assertEquals(read, ["changes_over", "checkpoint", "changes_head"]);
  Object.assign(kv, { get, getMany, list });
  assertEquals(w.chain.taken(), {});
  assertEquals(await w.stored(), before);
});

Deno.test("log: a closed round's log is checked again once its checkpoint is dropped", async () => {
  using w = await world();
  story(w.chain);
  w.chain.finalize(150);
  await w.run();
  w.chain.add();
  w.chain.finalize();
  for (let i = 0; i < 4 && await w.run() !== "quiet"; i++) w.chain.add();
  assertEquals(await w.run(), "quiet");
  await dropCheckpoint(w.kv, w.m);
  assertEquals(await w.run(), "replayed");
  await assertWhole(w);
});

Deno.test("log: a manifest that isn't pinned stops the run", async () => {
  using w = await ready();
  const { block, timestamp } = w.m.readAt!;
  const before = await w.stored();
  for (const readAt of [undefined, { block, timestamp }]) {
    const m = { ...w.m, readAt };
    assertEquals(await w.run(undefined, { ...w.chain.round(), manifest: m }), "stopped");
  }
  assertEquals(await w.stored(), before);
});

Deno.test("log: a checkpoint isn't saved once another run took entries back", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  w.chain.finalize();
  await dropCheckpoint(w.kv, w.m);
  // Between the chunk and the pointer.
  const set = w.db.kv.set.bind(w.db.kv);
  let truncated = false;
  w.db.kv.set = (async (key: Deno.KvKey, ...a: [unknown]) => {
    const r = await set(key, ...a);
    if (key[4] === "checkpoint" && !truncated) {
      truncated = true;
      await w.log().truncateFrom(1, (await w.head()).token, { repair: true });
    }
    return r;
  }) as typeof set;
  await w.run();
  assert(truncated);
  assertEquals(await w.checkpoint(), null);
  w.chain.add();
  assertEquals(await w.run(), "replayed");
  await assertWhole(w);
});

Deno.test("log: entries and the checkpoint past them go in one write", async () => {
  using w = await ready();
  const { chain } = w;
  chain.to(101).finalize(98);
  await w.run();
  await spoil(w);
  chain.add([give(0, 10)]);
  await w.run();
  const wrong = (await w.checkpoint())!;
  chain.finalize(101);
  chain.add();
  // Whenever the log is read, another run, which began before, saves the wrong one again.
  const list = w.db.kv.list.bind(w.db.kv);
  let [looks, saved] = [0, 0];
  let token: string | null = null;
  w.db.kv.list = ((...a: Parameters<typeof list>) => {
    const keys = JSON.stringify(a[0]);
    if (!keys.includes("changes") || chain.counts.ballots !== 2) return list(...a);
    const { m } = w;
    return (async function* () {
      if (!looks++) token = (await w.head()).token;
      await saveCheckpoint(w.kv, m, wrong, w.log().at(token)).then(() => saved++, () => {});
      yield* list(...a);
    })() as never;
  }) as typeof list;
  chain.taken();
  assertEquals(await w.run(), "stopped");
  w.db.kv.list = list;
  assert(saved >= 2 && looks > saved, `${looks} looks, ${saved} saved`);
  assertEquals(await w.checkpoint(), null);
  chain.add();
  await w.run();
  await assertWhole(w);
});

Deno.test("checkpoint: a save lands only while the log is where it was made from", async () => {
  using w = await ready();
  const c = (await w.checkpoint())!;
  const { token, checked } = await w.head();
  await saveCheckpoint(w.kv, w.m, { ...c, legacy: true }, w.log().at(token));
  assertEquals((await w.checkpoint())!.legacy, true);
  const next = await w.log().setChecked(checked, token);
  await assertRejects(() => saveCheckpoint(w.kv, w.m, c, w.log().at(token)));
  assertEquals((await w.checkpoint())!.legacy, true);
  await saveCheckpoint(w.kv, w.m, c, w.log().at(next));
  assertEquals((await w.checkpoint())!.legacy, false);
});

Deno.test("the results are the same whatever the log and the checkpoint say", async () => {
  const chain = new FakeChain(RULES);
  story(chain);
  chain.drop(END - 150);
  chain.finalize(140);
  const round = async (prepare: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>) => {
    const h = await harness();
    try {
      h.deps.now = () => chain.head.ts + 3;
      h.deps.vote = chain.round();
      await prepare(h);
      const res = await h.req("/api/vote/round");
      assertEquals(res.status, 200);
      return await res.text();
    } finally {
      h.close();
    }
  };
  const clean = await round(() => Promise.resolve());
  const spoiled = await round(async (h) => {
    const w = await world({ chain, kv: h.kv });
    assertEquals(await w.run(), "replayed");
    await spoil(w);
    const { token } = await w.head();
    await w.log().truncateFrom((await w.entries())[2].moment, token, { repair: true });
  });
  assert(clean.includes('"settled"'));
  assertEquals(spoiled, clean);
});

// ---- the cron job ----

Deno.test("cron: production timeline only, never in maintenance, each environment by itself", async () => {
  using w = await ready();
  w.chain.add([give(0, 30)]);
  let maintenance = false;
  const asked: string[] = [];
  const deps = {
    ...w.deps,
    maintenance: { on: () => Promise.resolve(maintenance) } as never,
    changesRounds: {
      production: () => (asked.push("production"), Promise.resolve(w.chain.round())),
      test: () => (
        asked.push("test"), Promise.reject(new Error("https://sepolia.example/key is down"))
      ),
    },
  };
  for (const timeline of [undefined, "preview", "git-branch/main"]) {
    await logVoteChanges(deps, timeline, "production");
  }
  maintenance = true;
  await logVoteChanges(deps, "production", "production");
  assertEquals(asked, []);
  maintenance = false;
  await logVoteChanges(deps, "production", "test");
  assertEquals(asked, ["test"]);
  assert(/^vote changes \(test\): .*is down$/.test(w.logged.at(-1)!), w.logged.at(-1));
  assert(!w.logged.at(-1)!.includes("sepolia.example"));
  await logVoteChanges(deps, "production", "production");
  assertEquals(asked, ["test", "production"]);
  await assertWhole(w);
  // No round, or another environment's: nothing to do.
  const before = await w.stored();
  await logVoteChanges({ ...deps, changesRounds: undefined }, "production", "production");
  const wrong = { ...deps.changesRounds, test: deps.changesRounds.production };
  await logVoteChanges({ ...deps, changesRounds: wrong }, "production", "test");
  assertEquals(await w.stored(), before);
});

Deno.test("cron: a vote that is over isn't read from the chain, and the next one is logged", async () => {
  using w = await world();
  story(w.chain);
  w.chain.finalize();
  w.chain.add();
  let asked = 0;
  let round = w.chain.round();
  const deps = {
    ...w.deps,
    maintenance: { on: () => Promise.resolve(false) } as never,
    changesRounds: {
      production: () => (asked++, Promise.resolve(round)),
      test: () => Promise.resolve(undefined),
    },
  };
  const setRound = (manifest: typeof round.manifest) =>
    w.db.meta.set(voteSettingKey("production"), { round: { manifest, at: 0, by: "" } });
  const job = () => logVoteChanges(deps, "production", "production");
  await setRound(round.manifest);
  // While it isn't done, every run asks for the round.
  for (let i = 1; i <= 6; i++) {
    await job();
    w.chain.add();
    round = w.chain.round();
  }
  await assertWhole(w);
  asked = 0;
  await job();
  await job();
  assertEquals(asked, 0);
  // The round corrected, or another one set.
  await setRound({ ...round.manifest, configRevision: "99" });
  await job();
  assertEquals(asked, 1);
  await setRound({ ...round.manifest, contract: `0x${"9".repeat(40)}` });
  await job();
  assertEquals(asked, 2);
});

Deno.test("cron: the job's memo shares no read with the site's", async () => {
  const chain = new FakeChain(RULES);
  const m = chain.to(60).manifest();
  const { n, ts, hash } = chain.head;
  const block = { number: toHex(n), timestamp: toHex(ts), hash, transactions: [] };
  const hang = custom({ request: () => new Promise(() => {}) });
  const node = custom({ request: () => Promise.resolve(block) });
  // A read of the job's that never ends.
  const job = stateSourceMemo();
  createStateSource(m, "", hang, job).finalized!();
  const site = createStateSource(m, "", node, stateSourceMemo());
  assertEquals((await site.finalized!()).block, n);
  const own = new Map();
  blockTime(1, hash, () => new Promise(() => {}), own);
  assertEquals(await blockTime(1, hash, () => Promise.resolve(ts)), ts);
  assertEquals(own.size, 1);
});

// ---- everything at once ----

function random(seed: number) {
  let s = seed;
  const next = () => {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    chance: (p: number) => next() < p,
    below: (n: number) => Math.floor(next() * n),
  };
}

for (const [seed, drift] of [[1, true], [2, false], [3, true]] as const) {
  Deno.test(`random: hundreds of runs while everything happens leave the full replay's log (seed ${seed})`, async () => {
    const r = random(seed);
    const raw = await open();
    // What was final once stays, or the head counts it: after each run, and between writes.
    const seen = finalReader();
    const looked = async () => {
      tally("looks");
      await seen.look(changeLog(raw, chain.manifest()), `seed ${seed}, block ${chain.head.n}`);
    };
    const gate = gated(raw, looked);
    const chain = new FakeChain({ first: [at(120), at(240) + 1, at(360) + 5], window: 480, drift });
    using w = await world({ kv: gate.kv, chain });
    const did: Record<string, number> = {};
    /** A node that hides some blocks' logs at the head. */
    const hides = seed !== 3;
    const tally = (what: string) => did[what] = (did[what] ?? 0) + 1;
    const BALLOTS = [
      "01ff02ff",
      "0102ff02",
      "0102ffff",
      "ffffffff",
      "01ffff02",
      "01ff0203",
      "010103",
    ];
    const happens = (): Ev[] => {
      if (chain.blocks.length < 6 || !r.chance(0.45)) return [];
      const { state } = chain.head;
      const out: Ev[] = [];
      for (let i = r.chance(0.2) ? 2 : 1; i > 0; i--) {
        const project = r.below(M);
        const token = String(1 + r.below(9));
        const gone = state.burned.has(token) ||
          out.some((e) => (e.k === "burn" || e.k === "mint") && e.token === token);
        const kind = r.below(20);
        if (kind < 8) {
          if (!gone) out.push(vote(token, `0x${BALLOTS[r.below(BALLOTS.length)]}`));
        } else if (kind < 11) out.push(give(project, 2 + r.below(25), 1 + r.below(3)));
        else if (kind < 13) {
          out.push({ k: "ethIn", project, wei: ETHER / 200n, silent: r.chance(0.3) });
        } else if (kind === 13) {
          const spent = out.some((e) => e.k === "ethOut");
          if (!spent && state.wei[project] >= ETHER / 200n) {
            out.push({ k: "ethOut", project, wei: ETHER / 200n });
          }
        } else if (kind < 16) {
          const id = pledgeChainId(String(project * 10 + r.below(2)));
          out.push({ k: "pledge", id, project, usd: usd(r.below(40)) });
        } else if (kind === 16) {
          out.push({ k: "pool", usd: usd(400 + r.below(5) * 50) });
        } else if (kind === 17) {
          out.push({ k: "withdraw", project, on: !state.withdrawn[project] });
        } else if (kind === 18) {
          // A burn now and then, and a mint: back to its wallet, or to another.
          const [burned] = state.burned;
          if (burned && r.chance(0.6) && !out.some((e) => "token" in e && e.token === burned)) {
            const to = r.chance(0.3) ? { to: donor(7) } : {};
            out.push({ k: "mint", token: burned, ...to });
          } else if (!gone && state.burned.size < 4 && state.nonces.has(token)) {
            out.push({ k: "burn", token });
          }
        } else if (r.chance(0.3)) out.push({ k: "goal", project, usd: usd(140 + r.below(4) * 10) });
        else out.push({ k: "safeLog", project });
      }
      out.forEach((e) => tally(e.k));
      return out;
    };
    const grow = () => {
      const skip = r.chance(0.1) ? 1 + r.below(3) : 0;
      if (skip) tally("missed slots");
      const b = chain.add(happens(), skip);
      if (hides && b.events.length && r.chance(0.25)) {
        chain.hidden.add(b.hash);
        tally("hidden");
      }
    };
    const reorg = () => {
      const depth = r.below(Math.min(12, chain.head.n - chain.final)) + 1;
      if (chain.head.n - depth < chain.final) return;
      chain.drop(depth);
      tally("reorg");
      // Sometimes shorter than what it replaces.
      for (let i = r.below(depth + 2); i > 0; i--) grow();
    };
    const move = () => {
      if (r.chance(0.12)) reorg();
      for (let i = r.below(3); i > 0; i--) grow();
      if (r.chance(0.3)) {
        const from = chain.final;
        chain.finalize(Math.max(0, chain.head.n - 2 - r.below(20)));
        if (chain.final > from) tally("finality");
      }
    };
    const unlock = () => w.kv.delete(["lock", "vote_changes:production"]);
    const budget = () => r.chance(0.15) ? 0 : undefined;
    const before = { settled: 0 };
    while (chain.head.ts < at(480)) {
      move();
      // What happens during the run.
      const bad = r.below(10);
      if (bad === 0) chain.failIn = 1 + r.below(30);
      if (bad === 1) gate.failAt(1 + r.below(8), r.chance(0.5) ? "before" : "after");
      if (bad === 3) chain.noReceipts = true;
      if (bad === 4) {
        const when = chain.calls + 1 + r.below(30);
        chain.onCall = (_n, call) => {
          if (call !== when) return;
          move();
          tally("moved during a run");
        };
      }
      const start = chain.calls;
      if (bad === 5 || bad === 6) {
        const { hold, release } = holdAt(chain, 1 + r.below(25));
        const slow = w.run(budget());
        const ended = await Promise.race([hold.then(() => false), slow.then(() => true)]);
        if (!ended) {
          await unlock();
          if (r.chance(0.6)) move();
          tally(`overlap: ${await w.run(budget())}`);
        }
        release();
        tally(`overlapped: ${await slow}`);
        chain.onCall = undefined;
      } else {
        const result = await w.run(budget());
        tally(result);
        if (bad === 0 && chain.failIn <= 0) {
          tally("read failed");
          // A failed read always stops the run.
          assertEquals(result, "stopped");
        }
        if (bad === 1 && gate.failed()) tally("write failed");
      }
      assert(chain.calls >= start);
      await looked();
      chain.failIn = Infinity;
      gate.failAt(Infinity);
      chain.noReceipts = false;
      chain.onCall = undefined;
      await unlock();

      // At any time: in order, chained, and nothing not final below the checkpoint's reach.
      const { moment } = await w.head();
      const { entries, head } = await w.log().page(0, 500);
      assertEquals(entries.at(-1)?.moment ?? 0, moment);
      for (const [i, e] of entries.entries()) {
        assert(!i || e.moment > entries[i - 1].moment);
        assert(!e.final || !i || entries[i - 1].final);
        if (e.final) assert(e.moment <= chain.blocks[chain.final].ts + 1);
        if (e.final) assertEquals(chain.blocks[e.block.block].hash, e.block.hash);
      }
      const c = await w.checkpoint();
      if (c) {
        assert(c.block.block <= chain.final);
        assertEquals(chain.blocks[c.block.block].hash, c.block.hash);
        // Past S-Tier's first tally it is a full replay's, whatever happened.
        if (r.chance(0.2)) {
          const full = await fullReplay(chain);
          assert(sameCheckpoint(c, checkpointAt(full, c.block)), `at ${c.block.block}`);
          tally("checkpoint checked");
          // And every change up to it is in the log.
          const want = await wanted(chain, full);
          const upTo = (es: Entry[]) =>
            es.filter((e) => e.moment <= c.block.timestamp + 1).map(({ final: _, ...e }) => e);
          assertEquals(upTo(entries), upTo(want.entries));
          before.settled = Math.max(before.settled, c.fold.settled.length);
        }
      }
      assert(head);
    }
    for (let i = 0; i < 5; i++) {
      chain.add();
      chain.finalize();
      // Entries a hidden log was missing from are taken out once, then written again.
      if (await w.run() === "stopped") assert(i < 4, w.logged.at(-1));
      await looked();
    }
    const again = w.logged.filter((s) => s.includes("written again")).length;
    if (hides) did["written again"] = again;
    else assertEquals(again, 0);
    // No rules changed what was final, and no final entry was ever wrong.
    assertEquals(seen.rewrites, 0);
    did.held = seen.held;
    const { entries, checkpoint, full } = await assertWhole(w);
    assertEquals(checkpoint!.fold.settled.length, 3);
    assert(full.closed);
    tally("entries");
    did.entries = entries.length;
    did["with amounts"] = entries.filter((e) => e.amounts.length).length;
    did["with moves"] = entries.filter((e) => e.moved.length).length;
    if (Deno.env.get("VOTE_JOB_COUNTS")) console.log(`seed ${seed}:`, JSON.stringify(did));
    const least: Record<string, number> = {
      replayed: 60,
      quiet: 20,
      stopped: 15,
      reorg: 15,
      finality: 30,
      burn: 1,
      mint: 1,
      "read failed": 5,
      "write failed": 5,
      "checkpoint checked": 15,
      hidden: hides ? 5 : 0,
      "written again": hides ? 1 : 0,
      entries: drift ? 45 : 30,
      "with amounts": drift ? 30 : 10,
      looks: 1000,
      held: drift ? 45 : 30,
    };
    for (const [what, n] of Object.entries(least)) {
      assert((did[what] ?? 0) >= n, `${what}: ${did[what]}`);
    }
    assertEquals(before.settled > 0, true);
  });
}
