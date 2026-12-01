/** The log of the ballot's changes in KV: entries and a head that always agree, whatever
 * write fails and whoever else writes, and the route that pages through it. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Hex } from "viem";
import type { Tier } from "../../shared/vote/ballot.ts";
import type { Picture } from "../../shared/vote/checkpoint.ts";
import { diff } from "../../shared/vote/last-change.ts";
import { NO_ROUND, type VoteManifest } from "../../shared/vote/manifest.ts";
import { datasetKey } from "../db/dataset.ts";
import {
  changeLog,
  type Checked,
  type Entry,
  HeadMoved,
  LogBusy,
  StrayEntries,
} from "../services/vote-change-log.ts";
import type { LoggedCause } from "../services/vote-changes.ts";
import type { VoteRound } from "../services/vote-chain.ts";
import { harness, j } from "./app-helpers.ts";
import { voteRequestPath } from "./vote-path.ts";

const manifest = (extra: Partial<VoteManifest> = {}): VoteManifest => ({
  ...NO_ROUND,
  contract: "0xAbCdEf0000000000000000000000000000000001",
  slugs: ["foo", "bar", "baz", "qux"],
  ...extra,
});
const m = manifest();
const prefix = ["vote_log", "test", 11155111, m.contract.toLowerCase()];
const open = () => Deno.openKv(":memory:");
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const EMPTY: Picture = new Map();
const pic = (...of: [number, Tier, bigint][]): Picture =>
  new Map(of.map(([p, tier, award]) => [p, { tier, award }]));
const checked: Checked = { block: 900, hash: hash(900), time: 9000, eth: "123", key: "k" };

type Step = { entry: Entry; picture: Picture };
/** The entry that takes the ballot from one picture to another. */
function step(moment: number, from: Picture, to: Picture, extra: Partial<Entry> = {}): Step {
  return {
    entry: {
      moment,
      at: moment - 1,
      block: { block: moment * 10, hash: hash(moment) },
      causes: [{ kind: "ballot", tokenId: "7", first: true }],
      ...diff(from, to),
      final: false,
      ...extra,
    },
    picture: to,
  };
}
/** Steps at these moments, each with a picture of its own. */
function run(moments: number[], from: Picture = EMPTY, salt = 0): Step[] {
  let before = from;
  return moments.map((t, i) => {
    // Enters, moves tier, changes award and leaves the ballot in turn.
    const to = pic(
      [0, i % 3 === 1 ? "A" : "S", BigInt(t + salt)],
      ...(i % 2 ? [] : [[2, "B", 10n ** 15n + BigInt(salt)] as [number, Tier, bigint]]),
    );
    const s = step(t, before, to);
    before = to;
    return s;
  });
}
/** The log's writers, each from the head as it is right then. */
function writer(kv: Deno.Kv) {
  const log = changeLog(kv, m);
  const token = async () => (await log.head()).token;
  return {
    append: async (s: Step) => await log.append(s.entry, s.picture, await token()),
    truncateFrom: async (moment: number) => await log.truncateFrom(moment, await token()),
    finalize: async (upTo: number) => await log.finalize(upTo, await token()),
    setChecked: async (c: Checked | null) => await log.setChecked(c, await token()),
  };
}
async function fill(kv: Deno.Kv, steps: Step[]) {
  for (const s of steps) await writer(kv).append(s);
}
const headOf = async (kv: Deno.Kv) => {
  const { token: _, ...head } = await changeLog(kv, m).head();
  return head;
};
const unfinalOf = async (kv: Deno.Kv) => (await changeLog(kv, m).unfinal()).entries;
async function dump(kv: Deno.Kv) {
  const out: [Deno.KvKey, unknown][] = [];
  for await (const e of kv.list({ prefix: ["vote_log"] })) out.push([e.key, e.value]);
  return out;
}
const moments = (es: Entry[]) => es.map((e) => e.moment);

/** A KV that awaits `on` around every write. */
function gated(kv: Deno.Kv, on: (when: "before" | "after") => unknown): Deno.Kv {
  return new Proxy(kv, {
    get(t, prop) {
      if (prop === "set" || prop === "delete") throw new Error("a write outside an atomic");
      if (prop === "atomic") {
        return () => {
          const op = t.atomic();
          const commit = op.commit.bind(op);
          op.commit = async () => {
            await on("before");
            const r = await commit();
            await on("after");
            return r;
          };
          return op;
        };
      }
      const v = Reflect.get(t, prop, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}
/** A KV whose nth write throws: before it lands, or after it did (its answer is lost). */
function failing(kv: Deno.Kv, n: number, when: "before" | "after"): Deno.Kv {
  let writes = 0;
  return gated(kv, (at) => {
    if (at === when && ++writes === n) throw new Error("kv write failed");
  });
}
/** A KV that stops before its nth write: `reached` says so, `release` lets it go on. */
function held(kv: Deno.Kv, n: number) {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let writes = 0;
  return {
    reached: reached.promise,
    release: gate.resolve,
    kv: gated(kv, (at) => {
      if (at !== "before" || ++writes !== n) return;
      reached.resolve();
      return gate.promise;
    }),
  };
}

/** A KV that runs `on` before its nth list, and after each batch-size of entries read. */
function listing(
  kv: Deno.Kv,
  on: (n: number, read: number) => Promise<unknown> | undefined,
): Deno.Kv {
  let lists = 0;
  return new Proxy(kv, {
    get(t, prop) {
      if (prop === "list") {
        return async function* (...a: Parameters<Deno.Kv["list"]>) {
          const n = ++lists;
          let read = 0;
          await on(n, read);
          for await (const e of t.list(...a)) {
            yield e;
            await on(n, ++read);
          }
        };
      }
      const v = Reflect.get(t, prop, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

/** Runs `write` with its nth write failing, for every n, until none fails. */
async function failEachWrite(
  setup: (kv: Deno.Kv) => Promise<void>,
  write: (kv: Deno.Kv) => Promise<unknown>,
  after: (kv: Deno.Kv, why: string) => Promise<void>,
): Promise<number> {
  for (const when of ["before", "after"] as const) {
    for (let n = 1;; n++) {
      const kv = await open();
      await setup(kv);
      const failed = await write(failing(kv, n, when)).then(() => false, (e) => {
        assertEquals(e.message, "kv write failed");
        return true;
      });
      await after(kv, `write ${n} failed ${when} it landed`);
      kv.close();
      if (!failed) {
        if (when === "after") return n - 1;
        break;
      }
    }
  }
  throw new Error("unreachable");
}

/** What a reader can see agrees: entries up to the head, and the head's picture is theirs. */
async function assertWhole(kv: Deno.Kv, steps: Step[], why: string) {
  const log = changeLog(kv, m);
  const { moment, picture } = await log.head();
  const want = steps.filter((s) => s.entry.moment <= moment);
  const { entries, next, head } = await log.page(0, 500);
  assertEquals(moments(entries), want.map((s) => s.entry.moment), why);
  assertEquals(next, null, why);
  assertEquals(head.moment, moment, why);
  assertEquals(moment, want.at(-1)?.entry.moment ?? 0, why);
  assertEquals([...picture], [...(want.at(-1)?.picture ?? EMPTY)], why);
  const open = await unfinalOf(kv);
  assertEquals(open, entries.filter((e) => !e.final), why);
  const finals = entries.findLastIndex((e) => e.final);
  assert(entries.every((e, i) => e.final === (i <= finals)), why);
}

Deno.test("changeLog: an empty log", async () => {
  const kv = await open();
  const log = changeLog(kv, m);
  const head = { moment: 0, picture: EMPTY, checked: null, rewrites: 0, token: null };
  assertEquals(await log.head(), head);
  assertEquals(await log.unfinal(), { entries: [], token: null });
  assertEquals(await log.page(0, 100), { entries: [], next: null, head });
  await log.finalize(1000, null);
  assertEquals(await log.truncateFrom(1, null), null);
  assertEquals(await log.tidy(), null);
  assertEquals(await dump(kv), []);
  kv.close();
});

Deno.test("changeLog: entries read back as written, under the round's own keys", async () => {
  const kv = await open();
  const log = changeLog(kv, m);
  const causes: LoggedCause[] = [
    { kind: "donation", project: 1, usd: 5n, donor: null, tx: hash(1) },
    { kind: "pledge", project: 0, usd: 2n, from: 1n, name: "Łódź 😀" },
    { kind: "swap", project: 0, change: -3n, token: "DAI", amount: 10n ** 30n, tx: hash(2) },
  ];
  const a = step(10, EMPTY, pic([1, "S", 5n], [3, "B", 7n]), { causes });
  const b = step(20, a.picture, pic([1, "A", 5n], [3, "B", 8n]));
  // A whole Change may be passed: its picture is not the entry's.
  await writer(kv).append({ ...a, entry: { ...a.entry, picture: a.picture } as Entry });
  await writer(kv).append(b);
  assertEquals((await log.page(0, 100)).entries, [a.entry, b.entry]);
  assertEquals(await unfinalOf(kv), [a.entry, b.entry]);
  assertEquals(await headOf(kv), { moment: 20, picture: b.picture, checked: null, rewrites: 0 });
  const keys = (await dump(kv)).map(([k]) => k);
  assertEquals(keys, [
    [...prefix, "changes", 10],
    [...prefix, "changes", 20],
    [...prefix, "changes_head"],
  ]);
  assert(keys.every((k) => !datasetKey(k)));
  // Another round of the same chain, and the other environment, see none of it.
  for (
    const other of [
      { contract: `0x${"12".repeat(20)}` as Hex },
      { kind: "real" as const, chainId: 1 as const },
    ]
  ) assertEquals((await changeLog(kv, manifest(other)).head()).moment, 0);
  kv.close();
});

Deno.test("changeLog: an entry of 90 moves fits, and a head of 120 projects", async () => {
  const kv = await open();
  const all = (tier: Tier) =>
    pic(...Array.from({ length: 120 }, (_, i) => [i, tier, 10n ** 14n] as [number, Tier, bigint]));
  const a = step(1, EMPTY, all("S"));
  const picture = new Map([...all("A")].map(([p, x]) => [p, p < 90 ? x : { ...x, tier: "S" }]));
  const b = step(2, a.picture, picture as Picture);
  assertEquals(b.entry.moved.length, 90);
  await fill(kv, [a, b]);
  assertEquals(await headOf(kv), { moment: 2, picture: b.picture, checked: null, rewrites: 0 });
  await writer(kv).truncateFrom(2);
  assertEquals([...(await headOf(kv)).picture], [...a.picture]);
  kv.close();
});

Deno.test("changeLog: a value over 60,000 bytes is refused before anything is written", async () => {
  const kv = await open();
  const log = writer(kv);
  const first = step(1, EMPTY, pic([0, "S", 1n]));
  await log.append(first);
  const before = await dump(kv);
  // 20,000 characters, 80,000 bytes.
  const name = "😀".repeat(20_000);
  const causes: LoggedCause[] = [{ kind: "pledge", project: 0, usd: 2n, from: 1n, name }];
  const big = step(2, first.picture, pic([0, "S", 2n]), { causes });
  await assertRejects(() => log.append(big), Error, "60000");
  await assertRejects(() => log.setChecked({ ...checked, key: name }), Error, "60000");
  assertEquals(await dump(kv), before);
  kv.close();
});

Deno.test("changeLog: paging by after and limit; next is null at the end", async () => {
  const kv = await open();
  await fill(kv, run([10, 20, 30, 40, 50]));
  const log = changeLog(kv, m);
  const page = async (after: number, limit: number) => {
    const { entries, next } = await log.page(after, limit);
    return [moments(entries), next];
  };
  assertEquals(await page(0, 2), [[10, 20], 20]);
  assertEquals(await page(20, 2), [[30, 40], 40]);
  assertEquals(await page(40, 2), [[50], null]);
  assertEquals(await page(40, 1), [[50], null]);
  assertEquals(await page(15, 500), [[20, 30, 40, 50], null]);
  assertEquals(await page(0, 5), [[10, 20, 30, 40, 50], null]);
  assertEquals(await page(50, 5), [[], null]);
  assertEquals(await page(Number.MAX_SAFE_INTEGER, 5), [[], null]);
  kv.close();
});

Deno.test("changeLog: append is refused when the head moved", async () => {
  const kv = await open();
  const [a, b] = run([10, 20]);
  await fill(kv, [a, b]);
  const before = await dump(kv);
  const log = writer(kv);
  const refused = (s: Step) => assertRejects(() => log.append(s), Error);
  // Not after the head.
  await refused(a);
  await refused(b);
  await refused(step(15, b.picture, pic([0, "B", 1n])));
  await refused(step(20, b.picture, pic([0, "B", 1n])));
  // After it, from a picture that isn't the head's.
  await refused(step(30, a.picture, pic([0, "B", 1n])));
  // The same, though the moves happen to end at the same picture.
  const c = step(30, EMPTY, b.picture);
  await refused(c);
  // A move or an award left out.
  const d = step(30, b.picture, pic([0, "B", 1n], [1, "S", 2n]));
  await refused({ ...d, entry: { ...d.entry, moved: d.entry.moved.slice(1) } });
  const e = step(30, b.picture, pic([0, b.picture.get(0)!.tier, 99n]));
  assertEquals(e.entry.amounts, [0]);
  await refused({ ...e, entry: { ...e.entry, amounts: [] } });
  assertEquals(await dump(kv), before);

  // Another writer between the head read and the write.
  const slow = held(kv, 1);
  const mine = step(30, b.picture, pic([0, "B", 1n]));
  const late = writer(slow.kv).append(mine);
  const rejected = assertRejects(() => late, HeadMoved);
  await slow.reached;
  const theirs = step(40, b.picture, pic([1, "S", 1n]));
  await log.append(theirs);
  slow.release();
  await rejected;
  await assertWhole(kv, [a, b, theirs], "the other writer's");
  kv.close();
});

Deno.test("changeLog: a settlement that moves nothing is an entry too", async () => {
  const kv = await open();
  const log = changeLog(kv, m);
  const [a] = run([10]);
  const b = step(20, a.picture, a.picture, { causes: [{ kind: "settled", tier: "S" }] });
  await fill(kv, [a, b]);
  assertEquals((await log.page(10, 1)).entries, [b.entry]);
  kv.close();
});

Deno.test("changeLog: setChecked is kept by append, dropped by truncateFrom, and can be cleared", async () => {
  const kv = await open();
  const log = writer(kv);
  await log.setChecked(checked);
  const [a, b, c] = run([10, 20, 30]);
  await fill(kv, [a, b]);
  assertEquals(await headOf(kv), { moment: 20, picture: b.picture, checked, rewrites: 0 });
  await log.setChecked(null);
  assertEquals((await headOf(kv)).checked, null);
  await log.setChecked(checked);
  await log.truncateFrom(20);
  assertEquals(await headOf(kv), { moment: 10, picture: a.picture, checked: null, rewrites: 0 });
  // Past the head there is nothing to take out.
  await log.setChecked(checked);
  const was = await changeLog(kv, m).head();
  assertEquals(await log.truncateFrom(11), was.token);
  assertEquals(await changeLog(kv, m).head(), was);
  await log.setChecked(null);
  // The head moved meanwhile.
  const slow = held(kv, 1);
  const late = writer(slow.kv).setChecked(checked);
  const rejected = assertRejects(() => late, HeadMoved);
  await slow.reached;
  await fill(kv, [b, c]);
  slow.release();
  await rejected;
  assertEquals((await headOf(kv)).checked, null);
  kv.close();
});

Deno.test("changeLog: truncateFrom then append gives the log that was never wrong", async () => {
  const [kv, clean] = [await open(), await open()];
  const right = run([10, 20, 30, 40, 50]);
  // Wrong from 30 on, with moments of its own and some in common.
  const wrong = run([30, 33, 40, 60], right[1].picture, 5);
  await fill(kv, [...right.slice(0, 2), ...wrong]);
  await writer(kv).truncateFrom(30);
  await assertWhole(kv, right.slice(0, 2), "cut");
  await fill(kv, right.slice(2));
  await fill(clean, right);
  assertEquals(await dump(kv), await dump(clean));
  // A moment between two entries, then one past the head.
  await writer(kv).truncateFrom(45);
  await assertWhole(kv, right.slice(0, 4), "45");
  await writer(kv).truncateFrom(45);
  await assertWhole(kv, right.slice(0, 4), "45 again");
  kv.close();
  clean.close();
});

Deno.test("changeLog: the picture rebuilt is in ascending order, whatever entered first", async () => {
  const kv = await open();
  const a = step(10, EMPTY, pic([3, "S", 1n]));
  const b = step(20, a.picture, pic([0, "S", 2n], [3, "A", 1n]));
  const c = step(30, b.picture, EMPTY);
  await fill(kv, [a, b, c]);
  await writer(kv).truncateFrom(30);
  await assertWhole(kv, [a, b], "two");
  kv.close();
});

Deno.test("changeLog: truncate to empty", async () => {
  const kv = await open();
  const steps = run([10, 20, 30]);
  await fill(kv, steps);
  await writer(kv).truncateFrom(10);
  assertEquals((await dump(kv)).length, 1);
  assertEquals(await headOf(kv), { moment: 0, picture: EMPTY, checked: null, rewrites: 0 });
  await fill(kv, steps);
  await assertWhole(kv, steps, "filled again");
  kv.close();
});

Deno.test("changeLog: finalize marks a prefix; unfinal stops at the first final entry", async () => {
  const kv = await open();
  const log = changeLog(kv, m);
  const steps = run(Array.from({ length: 25 }, (_, i) => (i + 1) * 10));
  await fill(kv, steps);
  await writer(kv).finalize(99);
  assertEquals((await unfinalOf(kv)).length, 25);
  await writer(kv).finalize(1250);
  assertEquals(moments(await unfinalOf(kv)), steps.slice(12).map((s) => s.entry.moment));
  await writer(kv).finalize(1200);
  assertEquals((await unfinalOf(kv)).length, 13);
  await assertWhole(kv, steps, "half");
  // The first entry is not read for it.
  const oldest = [...prefix, "changes", 10];
  const { value } = await kv.get(oldest);
  await kv.set(oldest, "unreadable");
  assertEquals((await unfinalOf(kv)).length, 13);
  await kv.set(oldest, value);
  await writer(kv).finalize(99_999);
  assertEquals(await unfinalOf(kv), []);
  assertEquals(
    (await log.page(0, 500)).entries,
    steps.map((s) => ({ ...s.entry, final: true })),
  );
  kv.close();
});

Deno.test("changeLog: an entry appended final keeps final entries a prefix", async () => {
  const kv = await open();
  const log = writer(kv);
  const [a, b, c, d] = run([10, 20, 30, 40]);
  const final = (s: Step) => log.append({ ...s, entry: { ...s.entry, final: true } });
  await final(a);
  await final(b);
  await log.append(c);
  await assertRejects(() => final(d), Error, "final");
  assertEquals(moments(await unfinalOf(kv)), [30]);
  await log.finalize(300);
  await final(d);
  assertEquals(await unfinalOf(kv), []);
  kv.close();
});

Deno.test("changeLog: whichever write fails, append leaves the log whole and can go on", async () => {
  const steps = run([10, 20, 30]);
  const writes = await failEachWrite(
    (kv) => fill(kv, steps.slice(0, 2)),
    (kv) => writer(kv).append(steps[2]),
    async (kv, why) => {
      await assertWhole(kv, steps, why);
      if ((await changeLog(kv, m).head()).moment < 30) await fill(kv, steps.slice(2));
      assertEquals((await changeLog(kv, m).head()).moment, 30, why);
      await assertWhole(kv, steps, why);
    },
  );
  assertEquals(writes, 1);
});

Deno.test("changeLog: whichever write fails, truncateFrom leaves the log whole and can go on", async () => {
  const right = run([10, 20, 30, 40]);
  const wrong = run(Array.from({ length: 250 }, (_, i) => 30 + i), right[1].picture, 5);
  const was = [...right.slice(0, 2), ...wrong];
  const clean = await open();
  await fill(clean, right);
  const want = await dump(clean);
  clean.close();
  // Seeded once; each failing write starts from a copy.
  const seed = await open();
  await fill(seed, was);
  const seeded = await dump(seed);
  seed.close();
  const setup = async (kv: Deno.Kv) => {
    for (const [key, value] of seeded) await kv.set(key, value);
  };
  const cut = await open();
  await setup(cut);
  await assertRejects(() => writer(failing(cut, 2, "before")).truncateFrom(30));
  const cutShort = await dump(cut);
  cut.close();
  // The truncation cut short, and a tidy of one cut short already.
  for (const what of ["truncateFrom", "tidy"] as const) {
    const writes = await failEachWrite(
      async (kv) => {
        for (const [key, value] of what === "tidy" ? cutShort : seeded) await kv.set(key, value);
      },
      (kv) => what === "tidy" ? changeLog(kv, m).tidy() : writer(kv).truncateFrom(30),
      async (kv, why) => {
        const log = changeLog(kv, m);
        const { moment } = await log.head();
        assert(moment === 279 || moment === 20, why);
        await assertWhole(kv, was, why);
        // The next run: what is left past the head is deleted first, never brought back.
        const token = await log.tidy();
        assertEquals(token, (await log.head()).token, why);
        if (moment === 279) await log.truncateFrom(30, token);
        await assertWhole(kv, was, why);
        await fill(kv, right.slice(2));
        assertEquals(await dump(kv), want, why);
      },
    );
    // The head, the entries in batches, the mark.
    assertEquals(writes, what === "tidy" ? 4 : 5);
  }
});

Deno.test("changeLog: whichever write fails, finalize leaves a prefix and can go on", async () => {
  const steps = run(Array.from({ length: 25 }, (_, i) => (i + 1) * 10));
  const writes = await failEachWrite(
    (kv) => fill(kv, steps),
    (kv) => writer(kv).finalize(2300),
    async (kv, why) => {
      await assertWhole(kv, steps, why);
      await writer(kv).finalize(2300);
      assertEquals(moments(await unfinalOf(kv)), [240, 250], why);
      await assertWhole(kv, steps, why);
    },
  );
  assert(writes >= 2, `${writes}`);
});

Deno.test("changeLog: of two writers on one head, one entry lands", async () => {
  const kv = await open();
  const [a] = run([10]);
  await fill(kv, [a]);
  const b = step(20, a.picture, pic([0, "B", 1n]));
  const c = step(20, a.picture, pic([0, "B", 2n]));
  const done = await Promise.allSettled(
    [b, c].map((s) => writer(kv).append(s)),
  );
  assertEquals(done.map((d) => d.status).sort(), ["fulfilled", "rejected"]);
  await assertWhole(kv, [a, done[0].status === "fulfilled" ? b : c], "one of them");
  kv.close();
});

Deno.test("changeLog: a truncation held up deletes nothing another writer wrote since", async () => {
  const right = run([10, 20, 30, 40]);
  const wrong = run([30, 40, 50], right[1].picture, 5);
  // Held before the head's write, the deletion, or clearing the mark.
  for (const n of [1, 2, 3]) {
    const kv = await open();
    await fill(kv, [...right.slice(0, 2), ...wrong]);
    const slow = held(kv, n);
    const late = writer(slow.kv).truncateFrom(30);
    const rejected = assertRejects(() => late, HeadMoved);
    await slow.reached;
    if (n === 1) await writer(kv).truncateFrom(30);
    else await changeLog(kv, m).tidy();
    await fill(kv, right.slice(2));
    const want = await dump(kv);
    slow.release();
    await rejected;
    assertEquals(await dump(kv), want, `${n}`);
    await assertWhole(kv, right, `${n}`);
    kv.close();
  }
});

Deno.test("changeLog: a finalization held up marks nothing another writer wrote since", async () => {
  const right = run([10, 20]);
  const kv = await open();
  await fill(kv, [right[0], ...run([20], right[0].picture, 5)]);
  const slow = held(kv, 1);
  const late = writer(slow.kv).finalize(200);
  const rejected = assertRejects(() => late, HeadMoved);
  await slow.reached;
  await writer(kv).truncateFrom(20);
  await fill(kv, right.slice(1));
  const want = await dump(kv);
  slow.release();
  await rejected;
  assertEquals(await dump(kv), want);
  kv.close();
});

Deno.test("changeLog: an append held up is refused after a truncation", async () => {
  const [a, b, c] = run([10, 20, 30]);
  const kv = await open();
  await fill(kv, [a, b]);
  const slow = held(kv, 1);
  const late = writer(slow.kv).append(c);
  const rejected = assertRejects(() => late, HeadMoved);
  await slow.reached;
  await writer(kv).truncateFrom(20);
  slow.release();
  await rejected;
  await assertWhole(kv, [a], "cut");
  kv.close();
});

/** Amount-only changes of the same project: equal moves and amounts, other ballots. */
function awards(moments: number[], before: Picture, salt: bigint): Step[] {
  return moments.map((t) => {
    const s = step(t, before, pic([0, "S", BigInt(t) + salt]));
    before = s.picture;
    return s;
  });
}

Deno.test("changeLog: a writer goes on from the token each of its writes returns", async () => {
  const kv = await open();
  const log = changeLog(kv, m);
  const [a, b, c] = awards([10, 20, 30], EMPTY, 0n);
  let token = (await log.head()).token;
  for (const s of [a, b]) {
    token = await log.append(s.entry, s.picture, token);
    assertEquals(token, (await log.head()).token);
  }
  token = await log.setChecked(checked, token);
  assertEquals(await log.unfinal(), { entries: [a.entry, b.entry], token });
  await log.finalize(100, token);
  token = await log.truncateFrom(20, token);
  assertEquals(await log.tidy(), token);
  token = await log.append(c.entry, step(30, a.picture, c.picture).picture, token);
  assertEquals((await log.head()).token, token);
  assertEquals(moments((await log.page(0, 10)).entries), [10, 30]);
  kv.close();
});

Deno.test("changeLog: a writer whose head was truncated since is refused, whatever it writes", async () => {
  const [a, b, c] = awards([10, 20, 30], EMPTY, 0n);
  const [fixed] = awards([20], a.picture, 5n);
  type Log = ReturnType<typeof changeLog>;
  const writes: [string, (log: Log, token: string | null) => Promise<unknown>][] = [
    ["append", (log, t) => log.append(c.entry, c.picture, t)],
    ["setChecked", (log, t) => log.setChecked(checked, t)],
    ["truncateFrom", (log, t) => log.truncateFrom(20, t)],
    ["truncateFrom past the head", (log, t) => log.truncateFrom(99, t)],
    ["finalize", (log, t) => log.finalize(999, t)],
  ];
  // Cut back, and cut back then refilled to the same moment, whose amounts read the same.
  for (const refill of [[], [fixed]]) {
    for (const [what, write] of writes) {
      const kv = await open();
      const log = changeLog(kv, m);
      await fill(kv, [a]);
      const token = await log.append(b.entry, b.picture, (await log.head()).token);
      await writer(kv).truncateFrom(20);
      await fill(kv, refill);
      const want = await dump(kv);
      await assertRejects(() => write(log, token), HeadMoved, undefined, what);
      assertEquals(await dump(kv), want, what);
      if (!refill.length) await fill(kv, [fixed]);
      await assertWhole(kv, [a, fixed], what);
      kv.close();
    }
  }
});

Deno.test("changeLog: before anything was written, a token is null, and refused once something is", async () => {
  const kv = await open();
  const [a, b] = awards([10, 20], EMPTY, 0n);
  await fill(kv, [a]);
  const log = changeLog(kv, m);
  await assertRejects(() => log.append(b.entry, b.picture, null), HeadMoved);
  await assertRejects(() => log.setChecked(checked, null), HeadMoved);
  await assertRejects(() => log.truncateFrom(10, null), HeadMoved);
  await assertRejects(() => log.finalize(100, null), HeadMoved);
  await assertWhole(kv, [a], "kept");
  kv.close();
});

Deno.test("changeLog: until tidied, a log whose truncation was cut short takes no write", async () => {
  const kv = await open();
  const [a, b, c] = awards([10, 20, 30], EMPTY, 0n);
  await fill(kv, [a, b]);
  await assertRejects(() => writer(failing(kv, 2, "before")).truncateFrom(20));
  const want = await dump(kv);
  assertEquals(want.length, 3);
  const log = changeLog(kv, m);
  const { token } = await log.head();
  for (
    const write of [
      () => log.append(c.entry, c.picture, token),
      () => log.setChecked(checked, token),
      () => log.truncateFrom(10, token),
      () => log.truncateFrom(99, token),
      () => log.finalize(999, token),
    ]
  ) await assertRejects(write, StrayEntries);
  assertEquals(await dump(kv), want);
  await assertWhole(kv, [a], "strays");
  // Tidying moves the head.
  const tidied = await log.tidy();
  await assertRejects(() => log.setChecked(checked, token), HeadMoved);
  await log.setChecked(checked, tidied);
  assertEquals((await dump(kv)).length, 2);
  kv.close();
});

Deno.test("changeLog: a tidy held up deletes nothing another writer wrote since", async () => {
  const [a, b, c] = awards([10, 20, 30], EMPTY, 0n);
  const [fixed] = awards([20], a.picture, 5n);
  for (const n of [1, 2]) {
    const kv = await open();
    await fill(kv, [a, b, c]);
    await assertRejects(() => writer(failing(kv, 2, "before")).truncateFrom(20));
    const slow = held(kv, n);
    const rejected = assertRejects(() => changeLog(slow.kv, m).tidy(), HeadMoved);
    await slow.reached;
    await changeLog(kv, m).tidy();
    await fill(kv, [fixed]);
    slow.release();
    await rejected;
    await assertWhole(kv, [a, fixed], `${n}`);
    kv.close();
  }
});

Deno.test("changeLog: every batch keeps to the token, not only the first", async () => {
  const steps = run(Array.from({ length: 250 }, (_, i) => i + 1));
  const fixed = run(Array.from({ length: 200 }, (_, i) => i + 11), steps[9].picture, 5);
  // Another writer comes right after the nth write landed: a batch of the marks, or of the
  // deletion (after the head's write).
  for (const [what, n] of [["finalize", 1], ["truncateFrom", 2]] as const) {
    const kv = await open();
    await fill(kv, steps);
    const { token } = await changeLog(kv, m).head();
    let writes = 0;
    const slow = gated(kv, async (when) => {
      if (when !== "after" || ++writes !== n) return;
      if (what === "finalize") await writer(kv).truncateFrom(11);
      else await changeLog(kv, m).tidy();
      await fill(kv, fixed);
    });
    const log = changeLog(slow, m);
    await assertRejects(
      () => what === "finalize" ? log.finalize(99_999, token) : log.truncateFrom(11, token),
      HeadMoved,
    );
    // The next batch was refused, and was the last.
    assertEquals(writes, n + 1, what);
    await assertWhole(kv, [...steps.slice(0, 10), ...fixed], what);
    assertEquals((await unfinalOf(kv)).length, what === "finalize" ? 200 : 210);
    kv.close();
  }
});

Deno.test("changeLog: a page or unfinal read across a truncation shows one history", async () => {
  const [a, b] = run([10, 20]);
  const [fixed] = run([15], a.picture, 5);
  // Refilled, or cut short with the old entries still there.
  for (const refilled of [true, false]) {
    for (const reader of ["page", "unfinal"] as const) {
      const kv = await open();
      await fill(kv, [a, b]);
      await writer(kv).setChecked(checked);
      const log = changeLog(
        listing(kv, (n, read) => {
          if (n !== 1 || read) return;
          return refilled
            ? writer(kv).truncateFrom(20).then(() => fill(kv, [fixed]))
            : writer(failing(kv, 2, "before")).truncateFrom(20).catch(() => {});
        }),
        m,
      );
      const want = refilled ? [a, fixed] : [a];
      if (reader === "page") {
        const { entries, next, head } = await log.page(0, 100);
        assertEquals(entries, want.map((s) => s.entry));
        assertEquals([head.moment, head.checked, next], [want.at(-1)!.entry.moment, null, null]);
      } else {
        assertEquals(await log.unfinal(), {
          entries: want.map((s) => s.entry),
          token: (await log.head()).token,
        });
      }
      kv.close();
    }
  }
});

Deno.test("changeLog: unfinal read across a truncation between its batches shows one history", async () => {
  const kv = await open();
  const first = run(Array.from({ length: 250 }, (_, i) => i + 1));
  const fixed = run(Array.from({ length: 240 }, (_, i) => i + 11), first[9].picture, 5);
  await fill(kv, first);
  const log = changeLog(
    listing(kv, (n, read) => {
      if (n !== 1 || read !== 100) return;
      return writer(kv).truncateFrom(11).then(() => fill(kv, fixed));
    }),
    m,
  );
  const { entries } = await log.unfinal();
  assertEquals(entries, [...first.slice(0, 10), ...fixed].map((s) => s.entry));
  kv.close();
});

Deno.test("changeLog: a reader whose head keeps moving tries 4 times more, then gives up", async () => {
  const kv = await open();
  const steps = run([10, 20]);
  await fill(kv, steps);
  const moving = (times: number) => {
    const seen = { lists: 0 };
    const log = changeLog(
      listing(kv, (n, read) => {
        if (read) return;
        seen.lists = n;
        if (n <= times) return writer(kv).setChecked({ ...checked, block: n });
      }),
      m,
    );
    return { log, seen };
  };
  for (const read of ["page", "unfinal"] as const) {
    const ask = (log: ReturnType<typeof changeLog>) =>
      read === "page" ? log.page(0, 10) : log.unfinal();
    const four = moving(4);
    assertEquals((await ask(four.log)).entries, steps.map((s) => s.entry));
    assertEquals(four.seen.lists, 5);
    const five = moving(5);
    await assertRejects(() => ask(five.log), LogBusy);
    assertEquals(five.seen.lists, 5);
  }
  kv.close();
});

// ---- the route ----

type Harness = Awaited<ReturnType<typeof harness>>;
const serve = (h: Harness, of: VoteManifest) => {
  h.deps.vote = { manifest: of } as VoteRound;
};
const get = (h: Harness, query = "") => h.req(voteRequestPath(h.deps, "/api/vote/changes") + query);

Deno.test("GET changes: an empty log, with the cache header of every live read", async () => {
  const h = await harness();
  try {
    serve(h, m);
    const res = await get(h);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("Cache-Control"), "no-store");
    const head = { moment: 0, checkedAt: null, block: null, rewrites: 0 };
    assertEquals(await j(res), { changes: [], next: null, head });
    // The round object has no chain to read: nothing is replayed.
    assertEquals(h.script.calls, []);
  } finally {
    h.close();
  }
});

Deno.test("GET changes: pages by after and limit, 100 by default, with the head", async () => {
  const h = await harness();
  try {
    serve(h, m);
    await fill(h.kv, run(Array.from({ length: 105 }, (_, i) => i + 1)));
    await writer(h.kv).setChecked(checked);
    type Body = { changes: { moment: number }[]; next: number | null; head: unknown };
    const page = async (query: string) => {
      const b = await j(await get(h, query)) as Body;
      assertEquals(b.head, {
        moment: 105,
        checkedAt: 9000,
        block: { number: 900, hash: hash(900) },
        rewrites: 0,
      });
      return [b.changes[0]?.moment, b.changes.length, b.next];
    };
    assertEquals(await page(""), [1, 100, 100]);
    assertEquals(await page("?after=100"), [101, 5, null]);
    assertEquals(await page("?after=3&limit=2"), [4, 2, 5]);
    assertEquals(await page("?limit=500"), [1, 105, null]);
    assertEquals(await page("?limit=1&after=0"), [1, 1, 1]);
    assertEquals(await page("?after=9007199254740991"), [undefined, 0, null]);
  } finally {
    h.close();
  }
});

Deno.test("GET changes: slugs and decimal strings; no bigint, index or token id in a body", async () => {
  const h = await harness();
  try {
    serve(h, m);
    const donor: Hex = `0x${"cd".repeat(20)}`;
    const causes: LoggedCause[] = [
      { kind: "ballot", tokenId: "77", first: true },
      { kind: "ballot", tokenId: "78", first: false },
      { kind: "revoked", tokenId: "79" },
      { kind: "donation", project: 0, usd: 10n ** 18n, donor, tx: hash(1) },
      { kind: "donation", project: 0, usd: 6n, donor: null, tx: null },
      { kind: "pledge", project: 1, usd: 2n, from: 1n, name: "Acme" },
      { kind: "pledge", project: 1, usd: 0n, from: 1n, name: null },
      { kind: "goal", project: 1, from: 1n, to: 2n },
      { kind: "account", project: 2 },
      { kind: "moneyOut", project: 2, usd: 3n },
      { kind: "swap", project: 0, change: -4n, token: "DAI", amount: 5n, tx: hash(2) },
      { kind: "swap", project: 0, change: 4n, token: null, amount: null, tx: hash(2) },
      { kind: "wrap", project: 0, wei: 8n, tx: hash(3) },
      { kind: "ask", project: 0, from: 1n, to: 0n },
      { kind: "pool", from: 1n, to: 2n },
      { kind: "withdrawn", project: 1, withdrawn: true },
      { kind: "settled", tier: "S" },
    ];
    const a = step(10, EMPTY, pic([0, "S", 1n], [1, "B", 1n]));
    const b = step(20, a.picture, pic([0, "S", 2n], [1, "A", 1n], [2, "B", 1n]), { causes });
    await fill(h.kv, [a, b]);
    await writer(h.kv).finalize(100);
    const { changes } = await j(await get(h)) as { changes: unknown[] };
    assertEquals(changes, [
      {
        moment: 10,
        at: 9,
        block: { number: 100, hash: hash(10) },
        causes: [{ kind: "ballot", first: true }],
        moved: [{ slug: "foo", from: null, to: "S" }, { slug: "bar", from: null, to: "B" }],
        amounts: [],
        final: true,
      },
      {
        moment: 20,
        at: 19,
        block: { number: 200, hash: hash(20) },
        causes: [
          { kind: "ballot", first: true },
          { kind: "ballot", first: false },
          { kind: "revoked" },
          { kind: "donation", slug: "foo", usd: "1000000000000000000", donor, tx: hash(1) },
          { kind: "donation", slug: "foo", usd: "6", donor: null, tx: null },
          { kind: "pledge", slug: "bar", usd: "2", from: "1", name: "Acme" },
          { kind: "pledge", slug: "bar", usd: "0", from: "1", name: null },
          { kind: "goal", slug: "bar", from: "1", to: "2" },
          { kind: "account", slug: "baz" },
          { kind: "moneyOut", slug: "baz", usd: "3" },
          {
            ...{ kind: "swap", slug: "foo", change: "-4", token: "DAI", amount: "5" },
            ...{ decimals: 18, tx: hash(2) },
          },
          {
            ...{ kind: "swap", slug: "foo", change: "4", token: null, amount: null },
            ...{ decimals: null, tx: hash(2) },
          },
          { kind: "wrap", slug: "foo", wei: "8", tx: hash(3) },
          { kind: "pool", from: "1", to: "2" },
          { kind: "withdrawn", slug: "bar", withdrawn: true },
          { kind: "settled", tier: "S" },
        ],
        moved: [{ slug: "bar", from: "B", to: "A" }, { slug: "baz", from: null, to: "B" }],
        amounts: ["foo"],
        final: false,
      },
    ]);
  } finally {
    h.close();
  }
});

Deno.test("a ballot back is stored, read back, and served without its badge", async () => {
  const h = await harness();
  try {
    serve(h, m);
    const causes: LoggedCause[] = [{ kind: "revoked", tokenId: "8" }, {
      kind: "back",
      tokenId: "7",
    }];
    const a = step(10, EMPTY, pic([0, "S", 1n]), { causes });
    await fill(h.kv, [a]);
    const { entries } = await changeLog(h.kv, m).page(0, 10);
    assertEquals(entries.map((e) => e.causes), [causes]);
    const { changes } = await j(await get(h)) as { changes: { causes: unknown[] }[] };
    assertEquals(changes.map((c) => c.causes), [[{ kind: "revoked" }, { kind: "back" }]]);
  } finally {
    h.close();
  }
});

Deno.test("GET changes: a project the manifest doesn't have is left out", async () => {
  const h = await harness();
  try {
    serve(h, manifest({ slugs: ["foo"] }));
    const causes: LoggedCause[] = [
      { kind: "account", project: 1 },
      { kind: "goal", project: 0, from: 1n, to: 2n },
      { kind: "withdrawn", project: 9, withdrawn: true },
    ];
    const a = step(10, EMPTY, pic([0, "S", 1n], [1, "B", 1n]));
    const b = step(20, a.picture, pic([0, "S", 2n], [1, "B", 2n], [2, "B", 1n]), { causes });
    await fill(h.kv, [a, b]);
    const { changes } = await j(await get(h)) as { changes: Record<string, unknown>[] };
    assertEquals(changes[0].moved, [{ slug: "foo", from: null, to: "S" }]);
    assertEquals(changes[1].causes, [{ kind: "goal", slug: "foo", from: "1", to: "2" }]);
    assertEquals(changes[1].moved, []);
    assertEquals(changes[1].amounts, ["foo"]);
  } finally {
    h.close();
  }
});

Deno.test("GET changes: after or limit negative, fractional, over 500 or text: 400", async () => {
  const h = await harness();
  try {
    let asked = 0;
    h.deps.testVoteRound = () => (asked++, Promise.resolve({ manifest: m } as VoteRound));
    const bad = [
      "after=-1",
      "after=1.5",
      "after=abc",
      "after=",
      "after=1e3",
      "after=0x10",
      "after=%201",
      "after=9007199254740993",
      "after=Infinity",
      "limit=-1",
      "limit=0",
      "limit=1.5",
      "limit=501",
      "limit=ten",
      "limit=",
      "limit=100&after=x",
    ];
    for (const query of bad) {
      const res = await h.req(`/api/vote-test/changes?${query}`);
      assertEquals(res.status, 400, query);
      assertEquals((await j(res)).code, "bad_query", query);
    }
    assertEquals(asked, 0);
    assertEquals((await h.req("/api/vote-test/changes?limit=500&after=0")).status, 200);
    assertEquals(asked, 1);
  } finally {
    h.close();
  }
});

Deno.test("GET changes: no round: 503 off", async () => {
  const h = await harness();
  try {
    h.deps.voteRound = () => Promise.resolve(undefined);
    const res = await h.req("/api/vote/changes");
    assertEquals([res.status, (await j(res)).code], [503, "off"]);
  } finally {
    h.close();
  }
});

Deno.test("GET changes: the test vote's gate: each environment serves its own log only", async () => {
  const h = await harness();
  try {
    const real = manifest({ kind: "real", chainId: 1, badge: `0x${"34".repeat(20)}` });
    h.deps.voteRound = () => Promise.resolve({ manifest: real } as VoteRound);
    h.deps.testVoteRound = () => Promise.resolve({ manifest: m } as VoteRound);
    await fill(h.kv, run([10]));
    const count = async (path: string) =>
      ((await j(await h.req(path))).changes as unknown[]).length;
    assertEquals(await count("/api/vote/changes"), 0);
    assertEquals(await count("/api/vote-test/changes"), 1);
    // A misconfigured resolver can't show the test round's log as the vote's.
    h.deps.voteRound = () => Promise.resolve({ manifest: m } as VoteRound);
    assertEquals((await h.req("/api/vote/changes")).status, 503);
    h.deps.testVoteRound = () => Promise.resolve(undefined);
    assertEquals((await h.req("/api/vote-test/changes")).status, 503);
  } finally {
    h.close();
  }
});

Deno.test("GET changes: another active round starts empty; going back finds the old log", async () => {
  const h = await harness();
  try {
    serve(h, m);
    await fill(h.kv, run([10, 20]));
    const count = async () => ((await j(await get(h))).changes as unknown[]).length;
    assertEquals(await count(), 2);
    serve(h, manifest({ contract: `0x${"12".repeat(20)}` }));
    assertEquals(await count(), 0);
    serve(h, m);
    assertEquals(await count(), 2);
  } finally {
    h.close();
  }
});

Deno.test("GET changes: a log that keeps moving: 503", async () => {
  const h = await harness();
  const { kv } = h.db;
  try {
    serve(h, m);
    await fill(kv, run([10]));
    h.db.kv = listing(kv, (_, read) => read ? undefined : writer(kv).setChecked(checked));
    const res = await get(h);
    assertEquals([res.status, (await j(res)).code], [503, "busy"]);
  } finally {
    h.db.kv = kv;
    h.close();
  }
});

Deno.test("GET changes: never an entry past the head it returns; after a truncation nothing checked", async () => {
  const h = await harness();
  const { kv } = h.db;
  try {
    serve(h, m);
    const [a, b] = run([10, 20]);
    await fill(kv, [a, b]);
    await writer(kv).setChecked(checked);
    type Body = {
      changes: { moment: number }[];
      head: { moment: number; checkedAt: number | null };
    };
    const ask = async () => {
      const b = await j(await get(h)) as Body;
      return [b.changes.map((x) => x.moment), b.head.moment, b.head.checkedAt];
    };
    // One more lands after the head was read.
    const [late] = run([30], b.picture, 5);
    h.db.kv = listing(kv, (n, read) => n === 1 && !read ? fill(kv, [late]) : undefined);
    assertEquals(await ask(), [[10, 20, 30], 30, 9000]);
    h.db.kv = kv;
    await writer(kv).truncateFrom(20);
    // The page is read again after 5 seconds.
    h.clock.now += 5;
    assertEquals(await ask(), [[10], 10, null]);
  } finally {
    h.db.kv = kv;
    h.close();
  }
});
