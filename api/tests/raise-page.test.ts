/** What a raise's page gets from the API, and the goals it keeps once reached. */
import { assert, assertEquals } from "@std/assert";
import { ADMIN, type Harness, harness, j, proposerToken } from "./app-helpers.ts";
import { insertRaise, RAISE } from "./raise-fixture.ts";
import { SAFE } from "./helpers.ts";
import { previewLock } from "../lib/preview-lock.ts";
import { refreshBoard } from "../services/board-job.ts";
import { K } from "../db/keys.ts";
import type { Initiative } from "../db/types.ts";
import type { Raise } from "../../shared/raise.ts";

const PAGE = "/api/initiatives/example-raise";
const PASSWORD = "a lamp for every harbour";
/** The raise's Safe once it has one; not the one its file proposes. */
const OWN_SAFE = "0x" + "7".repeat(40);
const PROPOSER = "0x5555555555555555555555555555555555555555";

type Page = {
  raise: (Raise & { state: string }) | null;
  initiative: { raiseBody?: { intro: string } };
  funded: boolean;
  donationsEnabled: boolean;
};

const approved = (h: Harness, raise: Partial<Raise> = {}) =>
  insertRaise(h, {
    status: "approved",
    approvedAt: h.clock.now,
    safeAddress: OWN_SAFE,
    raise: { ...RAISE, ...raise },
  });
const holds = (h: Harness, usd: number) =>
  h.script.tokenBalances[`USDC:${OWN_SAFE}`] = BigInt(usd) * 1_000_000n;
const page = async (h: Harness, query = "") => await j(await h.req(PAGE + query)) as Page;

Deno.test("a raise's page: its marks, its state and its text; never funded", async () => {
  const h = await harness();
  try {
    await approved(h, { minimumReachedAt: 1, topMark: 0 });
    holds(h, 1_100_000);
    let p = await page(h, "?refresh=1");
    assertEquals(p.raise!.state, "reached");
    assertEquals(p.raise!.marks, RAISE.marks);
    assertEquals(p.raise!.notes, RAISE.notes);
    assert(p.initiative.raiseBody!.intro.startsWith("Every harbour"));
    assertEquals([p.funded, p.donationsEnabled], [false, true]);
    // The draft's banner names what was still open: it goes with the approval.
    assertEquals(p.raise!.draft, "");

    holds(h, 9_000_000);
    h.clock.now += 200;
    p = await page(h, "?refresh=1");
    assertEquals([p.raise!.state, p.funded, p.donationsEnabled], ["full", false, false]);
  } finally {
    h.close();
  }
});

Deno.test("a raise past its closing time takes no donations", async () => {
  const h = await harness();
  try {
    await approved(h);
    await page(h, "?refresh=1");
    h.clock.now = RAISE.closesAt;
    const p = await page(h, "?refresh=1");
    assertEquals([p.raise!.state, p.donationsEnabled], ["closing", false]);
  } finally {
    h.close();
  }
});

Deno.test("other types have no raise on their page", async () => {
  const h = await harness();
  try {
    await h.db.initiatives.insert({ title: "Lamp study", summary: "s", status: "approved" });
    const p = await j(await h.req("/api/initiatives/lamp-study")) as Page;
    assertEquals(p.raise, null);
    assert(!("raiseBody" in p.initiative));
  } finally {
    h.close();
  }
});

Deno.test("the proposed Safe is in no answer, and a pending raise's text in no public one", async () => {
  const h = await harness();
  try {
    const r = await insertRaise(h, { proposer: PROPOSER });
    await previewLock(h.deps).set(r.id, PASSWORD);
    const unlocked = await h.req(`${PAGE}/unlock`, {
      method: "POST",
      json: { password: PASSWORD },
    });
    const cookie = unlocked.headers.get("Set-Cookie")!.split(";")[0];
    const readers = [
      { headers: { cookie } },
      { token: await proposerToken(h, PROPOSER) },
      { token: await h.mint(ADMIN, true) },
    ];
    for (const reader of readers) {
      for (const path of [PAGE, `${PAGE}/revisions/1`]) {
        const res = await h.req(path, reader);
        const text = await res.text();
        assertEquals(res.status, 200, text);
        assert(text.includes("Every harbour"), path);
        assert(!/proposedSafe/i.test(text), path);
        assert(!text.toLowerCase().includes(SAFE.toLowerCase()), path);
        assertEquals(res.headers.get("Cache-Control"), "no-store");
      }
    }
    const p = await j(await h.req(PAGE, readers[0])) as Page;
    assertEquals(p.raise!.draft, RAISE.draft);
    // Its marks, notes and text are not part of a revision's settings.
    const rev = await j(await h.req(`${PAGE}/revisions/1`, readers[0])) as {
      revision: Record<string, unknown>;
    };
    assert(!("raise" in rev.revision));

    for (const path of [PAGE, `${PAGE}/revisions/1`]) {
      const res = await h.req(path);
      assertEquals(res.status, 401);
      assert(!/harbour|raiseBody|marks/i.test(await res.text()), path);
    }
    for (
      const path of [
        "/api/board",
        "/api/initiatives.json",
        "/llms.txt",
        "/llms-full.txt",
        "/api/initiatives/affiliations",
        "/api/board/vote-briefs",
      ]
    ) {
      const text = await (await h.req(path)).text();
      assert(!/example-raise|harbour|raiseBody|proposedSafe|closesAt/i.test(text), path);
    }
  } finally {
    h.close();
  }
});

Deno.test("an approved raise's board card: no raise fields on its initiative, and no proposed Safe", async () => {
  const h = await harness();
  try {
    await approved(h);
    const text = await (await h.req("/api/board")).text();
    assert(text.includes("example-raise"));
    assert(!/raiseBody|proposedSafe/.test(text) && !text.includes(SAFE));
  } finally {
    h.close();
  }
});

Deno.test("the board's job keeps the highest goal: up only, confirmed only, not once final", async () => {
  const h = await harness();
  try {
    const { id } = await approved(h);
    const run = async (usd: number) => {
      holds(h, usd);
      h.clock.now += 200;
      await refreshBoard(h.deps, "production");
      return (await h.db.initiatives.get(id))!.raise!.topMark;
    };
    const set = (raise: Partial<Raise>) =>
      h.db.initiatives.update(id, { raise: { ...RAISE, ...raise } });

    assertEquals(await run(1_100_000), -1, "not confirmed");
    await set({ minimumReachedAt: h.clock.now, topMark: 0 });
    assertEquals(await run(3_000_000), 1);
    assertEquals(await run(2_900_000), 1, "a dip takes nothing back");
    const p = await page(h);
    assertEquals(p.raise!.topMark, 1);

    // The same goal again: the row is not written.
    const before = (await h.db.kv.get<Initiative>(K.initiative(id))).versionstamp;
    await run(3_100_000);
    await run(2_800_000);
    assertEquals((await h.db.kv.get(K.initiative(id))).versionstamp, before);

    // Two goals at once.
    assertEquals(await run(9_000_000), 3);
    await set({
      minimumReachedAt: 1,
      topMark: 1,
      final: { at: h.clock.now, totalUsd: 3_100_000, reached: true },
    });
    assertEquals(await run(9_000_000), 1, "final");
    // What the board's index reads says the same.
    await set({ minimumReachedAt: 1, topMark: 0 });
    await run(3_100_000);
    assertEquals((await h.db.initiatives.cards("approved"))[0].raise!.topMark, 1);
  } finally {
    h.close();
  }
});

Deno.test("a raise whose goal can't be written doesn't stop the others", async () => {
  const h = await harness();
  try {
    const first = await approved(h);
    const second = await h.db.initiatives.insert({
      title: "Second raise",
      summary: "s",
      type: "raise",
      status: "approved",
      raise: RAISE,
    });
    const tried: string[] = [];
    h.deps.db.initiatives.raiseTopMark = (id) => {
      tried.push(id);
      return Promise.reject(new Error("update conflict"));
    };
    const lines: string[] = [];
    h.deps.log = (line) => void lines.push(line);
    await refreshBoard(h.deps, "production");
    assertEquals(tried.toSorted(), [first.id, second.id].toSorted());
    assertEquals(lines.filter((l) => l.includes("update conflict")).length, 2);
  } finally {
    h.close();
  }
});
