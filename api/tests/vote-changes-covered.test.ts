/** The covered flag in the change log: written, kept, compared and served. */
import { assert, assertEquals, assertFalse } from "@std/assert";
import { confirms } from "../services/vote-changes-checks.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { createDb } from "../db/mod.ts";
import { changeJson, changeLog, type Entry } from "../services/vote-change-log.ts";
import { runVoteChanges } from "../services/vote-changes-job.ts";
import { dropCheckpoint } from "../services/vote-checkpoint.ts";
import { at, FakeChain, type Rules, usd } from "./vote-fake-chain.ts";

const RULES: Rules = { first: [at(100), at(133) + 1, at(165) + 5], window: 120, drift: false };

Deno.test("covered: the job writes it, a replay confirms it, and the JSON says it", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const chain = new FakeChain(RULES);
    const now = () => chain.head.ts + 3;
    const said: string[] = [];
    const deps = { db: createDb(kv, now), now, log: (s: string) => void said.push(s) };
    const ballot = "0x01ff02ff";
    chain.to(9).add([{ k: "ballot", token: "1", ballot }]);
    chain.to(11).add([{ k: "ballot", token: "2", ballot }]);
    chain.to(60).finalize(40);
    await runVoteChanges(deps, chain.round());
    chain.add([{ k: "donate", project: 0, usd: usd(1_000_000) }]);
    const runs = [await runVoteChanges(deps, chain.round())];
    // Final and compared: the checkpoint passes it.
    chain.to(80).finalize(75);
    for (let i = 0; i < 4; i++) {
      runs.push(await runVoteChanges(deps, chain.round()));
      chain.add();
    }
    // A run with no checkpoint compares the whole log with a replay from the beginning.
    await dropCheckpoint(kv, chain.manifest());
    chain.finalize(79);
    runs.push(await runVoteChanges(deps, chain.round()));
    const log = changeLog(kv, chain.manifest());
    const { entries, head } = await log.page(0, 500);
    const gone = entries.filter((e) => e.moved.some((x) => x.project === 0 && x.to === null));
    assertEquals(gone.map((e) => [e.covered, e.final]), [[[0], true]]);
    assertEquals([head.rewrites, runs.includes("stopped"), said], [0, false, []]);
    const json = changeJson(gone[0], chain.manifest());
    assertEquals(json.moved.find((x) => x.to === null && x.slug === chain.manifest().slugs[0]), {
      ...{ slug: chain.manifest().slugs[0], from: "S", to: null, covered: true },
    });
    assert(entries.filter((e) => e !== gone[0]).every((e) => !("covered" in e)));
  } finally {
    kv.close();
  }
});

Deno.test("covered: an entry without it says nothing of it, and none reads as undefined", () => {
  const m = { slugs: ["foo", "bar"] } as unknown as VoteManifest;
  const e: Entry = {
    ...{ moment: 11, at: 10, block: { block: 1, hash: "0x01" }, causes: [], amounts: [] },
    moved: [{ project: 0, from: "A", to: null }, { project: 1, from: null, to: "B" }],
    final: true,
  };
  assertEquals(changeJson(e, m).moved, [
    { slug: "foo", from: "A", to: null },
    { slug: "bar", from: null, to: "B" },
  ]);
  assertEquals(changeJson({ ...e, covered: [0] }, m).moved, [
    { slug: "foo", from: "A", to: null, covered: true },
    { slug: "bar", from: null, to: "B" },
  ]);
});

Deno.test("covered: an entry that says otherwise than the replay is not confirmed", () => {
  const picture = new Map();
  const c = {
    ...{ moment: 11, at: 10, block: 1, causes: [], amounts: [], picture },
    moved: [{ project: 0, from: "A" as const, to: null }],
  };
  const e: Entry = { ...c, block: { block: 1, hash: "0x01" }, final: true };
  assert(confirms(c, e));
  assert(confirms({ ...c, covered: [0] }, { ...e, covered: [0] }));
  assertFalse(confirms({ ...c, covered: [0] }, e));
  assertFalse(confirms(c, { ...e, covered: [0] }));
});
