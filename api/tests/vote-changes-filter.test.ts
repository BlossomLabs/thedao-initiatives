/** Which change log entries /api/vote/changes shows: quiet money entries with `all` only,
 * one initiative's with `slug`, and pages that a filter thins out. */
import { assertEquals } from "@std/assert";
import type { Hex } from "viem";
import { type Entry, isQuiet, shown, shownPage } from "../services/vote-change-log.ts";

const block = { block: 1, hash: "0x01" as Hex };
const entry = (moment: number, e: Partial<Entry> = {}): Entry => ({
  moment,
  at: moment - 1,
  block,
  causes: [{ kind: "ballot", tokenId: "1", first: false }],
  moved: [{ project: 0, from: null, to: "S" }],
  amounts: [],
  final: true,
  ...e,
});
const pledge = (moment: number, project: number) =>
  entry(moment, {
    moved: [],
    causes: [{ kind: "pledge", project, usd: 25_000_000_000n, from: 10_000_000_000n, name: "EF" }],
  });
const priceOnly = (moment: number) =>
  entry(moment, {
    moved: [],
    causes: [{
      kind: "price",
      prices: [],
      asks: [{ project: 2, from: 1n, to: 2n }],
      settling: false,
    }],
  });

Deno.test("changes filter: a quiet money entry is shown with all only; a quiet price never", () => {
  assertEquals(isQuiet(pledge(5, 1)), true);
  assertEquals(isQuiet(entry(5)), false);
  assertEquals(isQuiet(entry(5, { moved: [], amounts: [3] })), false);
  assertEquals(
    isQuiet(entry(5, { moved: [], causes: [{ kind: "settled", tier: "S" }] })),
    false,
  );
  assertEquals(shown(pledge(5, 1), {}), false);
  assertEquals(shown(pledge(5, 1), { all: true }), true);
  assertEquals(shown(priceOnly(5), { all: true }), false);
  assertEquals(shown(entry(5), {}), true);
});

Deno.test("changes filter: slug keeps the entries that name the initiative, in a move, an award or a cause", () => {
  assertEquals(shown(entry(5), { project: 0 }), true);
  assertEquals(shown(entry(5), { project: 1 }), false);
  assertEquals(shown(entry(5, { amounts: [1] }), { project: 1 }), true);
  assertEquals(shown(pledge(5, 1), { all: true, project: 1 }), true);
  assertEquals(shown(pledge(5, 1), { project: 1 }), false);
  assertEquals(shown(pledge(5, 1), { all: true, project: 0 }), false);
  const price = entry(5, {
    causes: [{
      kind: "price",
      prices: [],
      asks: [{ project: 2, from: 1n, to: 2n }],
      settling: true,
    }],
  });
  assertEquals(shown(price, { project: 2 }), true);
});

/** A log of these entries, read as changeLog's page reads it. */
const fakeLog = (all: Entry[]) => {
  const head = { moment: all.at(-1)?.moment ?? 0, picture: new Map(), checked: null, rewrites: 0 };
  const reads: number[] = [];
  return {
    reads,
    page: (after: number, limit: number) => {
      reads.push(limit);
      const entries = all.filter((e) => e.moment > after).slice(0, limit);
      const last = entries.at(-1)?.moment;
      return Promise.resolve({
        entries,
        next: last !== undefined && last < head.moment ? last : null,
        head: { ...head, token: "t" },
      });
    },
  };
};

Deno.test("changes filter: a page fills up to its size across reads, and says where to go on", async () => {
  const all = Array.from({ length: 1200 }, (_, i) => i % 2 ? pledge(i + 1, 1) : entry(i + 1));
  const log = fakeLog(all);
  const a = await shownPage(log, 0, 300, {});
  assertEquals(a.entries.length, 300);
  assertEquals(a.entries.every((e) => !isQuiet(e)), true);
  assertEquals(a.next, a.entries.at(-1)!.moment);
  const b = await shownPage(log, a.next!, 500, {});
  assertEquals(b.entries.length, 300);
  assertEquals(b.next, null);
  // Without a slug, a page reads as many as it returns while none is skipped.
  const c = fakeLog(all);
  const every = await shownPage(c, 0, 100, { all: true });
  assertEquals([every.entries.length, every.next, c.reads], [100, 100, [100]]);
});

Deno.test("changes filter: past its read budget a page stops short with where it got to", async () => {
  const all = Array.from({ length: 2000 }, (_, i) => pledge(i + 1, 1));
  const log = fakeLog(all);
  const page = await shownPage(log, 0, 10, { project: 0 }, 700);
  assertEquals([page.entries.length, page.next, log.reads], [0, 700, [500, 200]]);
  // The default budget: 1000 entries read in all, whatever is asked.
  const most = await shownPage(fakeLog(all), 0, 500, { project: 0 });
  assertEquals([most.entries.length, most.next], [0, 1000]);
  const end = await shownPage(fakeLog(all), 1000, 10, { project: 0 });
  assertEquals([end.entries.length, end.next], [0, null]);
});
