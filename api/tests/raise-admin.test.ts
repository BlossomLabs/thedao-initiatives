/** What only an admin does to a raise: its settings, confirming the minimum, closing it, its
 * preview password and its address. */
import { assert, assertEquals, assertMatch } from "@std/assert";
import { ADMIN, deploySafe, type Harness, harness, j, PLAIN } from "./app-helpers.ts";
import { EXAMPLE_FILE, insertRaise, RAISE } from "./raise-fixture.ts";
import { checkContent, syncContent } from "../services/content.ts";
import { renderRaiseMd } from "../../shared/raise-body.ts";
import { possibleDoubles } from "../services/raise-money.ts";
import { datasetGeneration } from "../db/dataset.ts";
import { K } from "../db/keys.ts";
import { TOKENS } from "../config.ts";
import { CHAIN_REFRESH_SECS, createChain } from "../chain/mod.ts";
import { RpcError } from "../chain/rpc.ts";
import type { Raise } from "../../shared/raise.ts";
import type { Initiative, Pledge } from "../db/types.ts";
import type { Verification } from "../chain/verify.ts";

/** The raise's Safe once it has one; not the one its file proposes. */
const OWN_SAFE = "0x" + "7".repeat(40);
const DAY = 86_400;

async function setup(raise: Partial<Raise> = {}, over: Partial<Initiative> = {}) {
  const h = await harness({ env: { RATE_LIMIT_MODE: "off" } });
  const admin = await h.mint(ADMIN, true);
  const row = await insertRaise(h, {
    status: "approved",
    approvedAt: h.clock.now,
    safeAddress: OWN_SAFE,
    ...over,
    raise: { ...RAISE, ...raise },
  });
  /** Freshly signed in, wherever the clock stands, unless with another token. */
  const send = async (method: string, path: string, json: unknown, token?: string) =>
    await h.req(`/api/admin/initiatives/${row.id}/${path}`, {
      method,
      token: token ?? await h.mint(ADMIN, true),
      json,
    });
  let [recorded, txs] = [0, 0];
  return {
    h,
    admin,
    id: row.id,
    send,
    /** The edit page's save, on the route every initiative has. */
    save: async (json: unknown, token?: string) =>
      await h.req(`/api/initiatives/${row.slug}/revisions`, {
        method: "POST",
        token: token ?? await h.mint(ADMIN, true),
        json,
      }),
    stored: async () => (await h.db.initiatives.get(row.id))!,
    raise: async () => (await h.db.initiatives.get(row.id))!.raise!,
    /** What its Safe has, in USDC. */
    balance: (usd: number) => {
      h.script.tokenBalances[`USDC:${OWN_SAFE}`] = BigInt(Math.round(usd * 1e6));
    },
    /** The same, with what is new a recorded donation. */
    async holds(usd: number) {
      if (usd > recorded) {
        await donated(h, row.id, String(++txs).padStart(2, "0"), usd - recorded);
        recorded = usd;
      }
      this.balance(usd);
    },
    pledge: (amountUsd: number, status: Pledge["status"] = "pledged", company = "Harbour Bank") =>
      h.db.pledges.add(row.id, { company, amountUsd, status, note: "", url: "", logoCid: "" }),
    statuses: async () =>
      (await h.db.pledges.list(row.id, true)).map((p) => `${p.amountUsd} ${p.status}`),
    patch: (json: unknown) => send("PATCH", "raise", json),
    confirm: (totalUsd: unknown, seen?: unknown) =>
      send("POST", "raise/confirm-minimum", { totalUsd, seen }),
    close: (totalUsd: unknown, reached: unknown, seen?: unknown) =>
      send("POST", "raise/close", { totalUsd, reached, seen }),
  };
}

/** The status, and the total a 409 gives back. */
const answer = async (res: Response) => {
  const body = await j(res);
  return body.totalUsd === undefined ? [res.status] : [res.status, body.totalUsd];
};

const donated = (h: Harness, id: string, tx: string, amountUsd: number) =>
  h.db.donations.record(
    id,
    "0x" + tx.repeat(64 / tx.length),
    {
      ok: true,
      found: true,
      pending: false,
      tokenSymbol: "USDC",
      tokenAddress: "0x1",
      amountRaw: String(Math.round(amountUsd * 1e6)),
      amountUsd,
      donor: PLAIN,
      detail: "",
    } as unknown as Verification,
  );

Deno.test("raise settings: the closing time moves until the raise is final", async () => {
  const t = await setup();
  try {
    const { now } = t.h.clock;
    const later = now + 9 * DAY;
    const res = await t.patch({ closesAt: later });
    assertEquals(res.status, 200, await res.clone().text());
    assertEquals(await t.raise(), { ...RAISE, closesAt: later });

    for (const closesAt of [now, now - 1, later + 0.5, "2028-03-20", null, 1e300, 9e12]) {
      assertEquals((await t.patch({ closesAt })).status, 400, String(closesAt));
    }
    assertEquals((await t.patch({})).status, 400, "nothing to change");
    // Its closing time has passed, but nobody closed it yet.
    t.h.clock.now = later + 1;
    assertEquals((await t.patch({ closesAt: later + DAY })).status, 200);

    const final = { at: now, totalUsd: 5, reached: false };
    await t.h.db.initiatives.update(t.id, { raise: { ...RAISE, final } });
    assertEquals((await t.patch({ closesAt: later + 2 * DAY })).status, 409);
    assertEquals(await t.raise(), { ...RAISE, final });
  } finally {
    t.h.close();
  }
});

Deno.test("raise settings: the marks change only while pending, and the goal with them", async () => {
  const t = await setup({}, { status: "pending", approvedAt: null });
  try {
    const marks = [{ usd: 750_000, label: "  Minimum " }, { usd: 4_000_000.5, label: "Maximum" }];
    const res = await t.patch({ marks });
    assertEquals(res.status, 200, await res.clone().text());
    const row = await t.stored();
    assertEquals(row.goalUsd, 4_000_000.5);
    assertEquals(row.raise!.marks, [
      { usd: 750_000, label: "Minimum" },
      { usd: 4_000_000.5, label: "Maximum" },
    ]);
    assertEquals((await t.h.db.initiatives.cards("pending"))[0].goalUsd, 4_000_000.5);

    const bad: unknown[] = [
      [],
      [{ usd: 5, label: "Only one" }],
      [{ usd: 5, label: "a" }, { usd: 5, label: "b" }],
      [{ usd: 5, label: " " }, { usd: 6, label: "b" }],
      [{ usd: "5", label: "a" }, { usd: 6, label: "b" }],
      [{ usd: 5, label: 1 }, { usd: 6, label: "b" }],
      [{ usd: 5, label: "a" }, { usd: 200_000_000, label: "past what a goal can be" }],
      // The same amount once rounded to cents.
      [{ usd: 5.001, label: "a" }, { usd: 5.002, label: "b" }],
      [{ usd: 5, label: "a", reached: true }, { usd: 6, label: "b" }],
      [null, null],
      "marks",
      null,
    ];
    for (const marks of bad) {
      assertEquals((await t.patch({ marks })).status, 400, JSON.stringify(marks));
    }
    // One bad part refuses the whole change.
    assertEquals((await t.patch({ closesAt: 5, marks })).status, 400);
    assertEquals(await t.stored(), row);

    await t.h.db.initiatives.update(t.id, { status: "approved" });
    assertEquals((await t.patch({ marks })).status, 409);
    assertEquals((await t.patch({ closesAt: t.h.clock.now + DAY, marks })).status, 409);
    assertEquals((await t.raise()).closesAt, RAISE.closesAt);
  } finally {
    t.h.close();
  }
});

Deno.test("raise settings: only a raise has them, and no other route changes its goal", async () => {
  const t = await setup();
  try {
    const { h, admin } = t;
    const grant = await h.db.initiatives.insert({ title: "Lamp study", type: "grant" });
    for (
      const [method, path, json] of [
        ["PATCH", "raise", { closesAt: h.clock.now + DAY }],
        ["POST", "raise/confirm-minimum", { totalUsd: 1 }],
        ["POST", "raise/close", { totalUsd: 1, reached: true }],
        ["PUT", "preview-password", { password: "a lamp for every harbour" }],
      ] as const
    ) {
      const res = await h.req(`/api/admin/initiatives/${grant.id}/${path}`, {
        method,
        token: admin,
        json,
      });
      assertEquals(res.status, 400, path);
    }
    assertEquals(await h.db.initiatives.get(grant.id), grant);

    const row = await t.stored();
    for (
      const [method, path, json] of [
        ["PATCH", `/api/initiatives/${row.slug}`, { goal: "5" }],
        ["PATCH", `/api/initiatives/${row.slug}`, { type: "grant" }],
        ["POST", `/api/initiatives/${row.slug}/revisions`, { goal: "5" }],
        ["POST", `/api/initiatives/${row.slug}/revisions`, { goal: "5", categories: ["defi"] }],
        ["PATCH", `/api/admin/initiatives/${row.id}`, { goalUsd: 5 }],
        ["PATCH", `/api/admin/initiatives/${row.id}`, { goal: "5" }],
        ["PATCH", `/api/admin/initiatives/${row.id}/raise`, { goalUsd: 5 }],
        ["PATCH", `/api/admin/initiatives/${row.id}/raise`, { type: "grant" }],
      ] as const
    ) {
      const res = await h.req(path, { method, token: admin, json });
      assertEquals(res.status, 400, `${path} ${JSON.stringify(json)}`);
    }
    assertEquals(await t.stored(), row);
  } finally {
    t.h.close();
  }
});

Deno.test("confirm the minimum: only at or above it, by the chain now, and once", async () => {
  const t = await setup();
  try {
    await t.pledge(900_000);
    await t.holds(99_999.99);
    assertEquals(await answer(await t.confirm(1_000_000)), [409, 999_999.99]);
    assertEquals(await t.raise(), RAISE);
    for (const bad of [undefined, "1000000", -1, null]) {
      assertEquals((await t.confirm(bad)).status, 400, String(bad));
    }

    // The saved balance is still fresh: the chain is asked anyway.
    await t.holds(2_200_000);
    assertEquals(await answer(await t.confirm(999_999.99)), [409, 3_100_000], "seen under it");
    // Another total than the one seen, but still past the minimum.
    const res = await t.confirm(1_000_000);
    assertEquals(res.status, 200, await res.clone().text());
    const { now } = t.h.clock;
    const confirmed = { ...RAISE, minimumReachedAt: now, topMark: 1 };
    assertEquals(await t.raise(), confirmed);
    assertEquals((await t.h.db.initiatives.cards("approved"))[0].raise, confirmed);

    // Again, later, and with less: nothing changes.
    t.h.clock.now += DAY;
    await t.holds(0);
    assertEquals((await t.confirm(1_000_000)).status, 200);
    assertEquals(await t.raise(), confirmed);
    assertEquals(await t.statuses(), ["900000 pledged"]);
  } finally {
    t.h.close();
  }
});

Deno.test("confirm the minimum: not while pending, archived or closed for good", async () => {
  const t = await setup();
  try {
    await t.holds(2_000_000);
    for (const status of ["pending", "rejected", "archived"] as const) {
      await t.h.db.initiatives.update(t.id, { status });
      assertEquals((await t.confirm(2_000_000)).status, 409, status);
      t.h.clock.now = RAISE.closesAt;
      assertEquals((await t.close(2_000_000, true)).status, 409, status);
      t.h.clock.now = 1_800_000_000;
    }
    const final = { at: 1, totalUsd: 5, reached: false };
    await t.h.db.initiatives.update(t.id, { status: "approved", raise: { ...RAISE, final } });
    assertEquals((await t.confirm(2_000_000)).status, 409);
    assertEquals(await t.raise(), { ...RAISE, final });
  } finally {
    t.h.close();
  }
});

Deno.test("a balance that can't be read confirms and closes nothing", async () => {
  const t = await setup();
  try {
    await t.holds(2_000_000);
    // A saved balance is there, from a moment ago.
    await t.h.deps.funding.balances(OWN_SAFE, true);
    // First the balance alone fails, then the check of the token too: it would be left out.
    for (const now of [t.h.clock.now, RAISE.closesAt]) {
      t.h.clock.now = now;
      t.h.script.brokenTokens.add("USDC");
      assertEquals((await t.confirm(2_000_000)).status, 503);
      assertEquals((await t.close(2_000_000, true)).status, 503);
      assertEquals((await t.close(0, false)).status, 503);
    }
    assertEquals(await t.raise(), RAISE);
  } finally {
    t.h.close();
  }
});

Deno.test("close: not before its time unless full, and only at the total seen", async () => {
  const t = await setup();
  try {
    await t.holds(1_100_000.75);
    await t.pledge(50_000);
    assertEquals((await t.close(1_150_000, true)).status, 409, "still open");
    t.h.clock.now = RAISE.closesAt - 1;
    assertEquals((await t.close(1_150_000, true)).status, 409, "a second to go");
    t.h.clock.now = RAISE.closesAt;
    for (const seen of [1_149_999.99, 1_151_000, 0]) {
      assertEquals(await answer(await t.close(seen, true)), [409, 1_150_000.75], String(seen));
    }
    assertEquals((await t.close(1_150_000, false)).status, 409, "it did reach its minimum");
    for (
      const [total, reached] of [["1150000", true], [1_150_000, "yes"], [1_150_000, undefined]]
    ) {
      assertEquals((await t.close(total, reached)).status, 400);
    }
    assertEquals(await t.raise(), RAISE);

    const res = await t.close(1_150_000, true);
    assertEquals(res.status, 200, await res.clone().text());
    const { now } = t.h.clock;
    assertEquals(await t.raise(), {
      ...RAISE,
      // Closing as reached confirms a minimum nobody had confirmed.
      minimumReachedAt: now,
      topMark: 0,
      final: { at: now, totalUsd: 1_150_000.75, reached: true },
    });
    assertEquals(await t.statuses(), ["50000 pledged"], "its pledges come due");
    assertEquals((await t.close(1_150_000, true)).status, 409, "once");
  } finally {
    t.h.close();
  }
});

Deno.test("close: a full raise can be closed early", async () => {
  const t = await setup({ minimumReachedAt: 5, topMark: 2 });
  try {
    await t.holds(9_000_000);
    assertEquals((await t.close(9_000_000, true)).status, 200);
    const raise = await t.raise();
    assertEquals([raise.minimumReachedAt, raise.topMark], [5, 3]);
    assertEquals(raise.final, { at: t.h.clock.now, totalUsd: 9_000_000, reached: true });
  } finally {
    t.h.close();
  }
});

Deno.test("close: under the minimum, open pledges are withdrawn and received ones stay", async () => {
  const t = await setup();
  try {
    await t.holds(200_000);
    await t.pledge(300_000);
    await t.pledge(100_000, "received");
    await t.pledge(90_000, "withdrawn");
    await t.pledge(20_000);
    t.h.clock.now = RAISE.closesAt + 5;
    assertEquals((await t.close(520_000, true)).status, 409, "it did not reach its minimum");
    assertEquals((await t.close(520_000, false)).status, 200);
    assertEquals(await t.statuses(), [
      "300000 withdrawn",
      "100000 received",
      "90000 withdrawn",
      "20000 withdrawn",
    ]);
    assertEquals(await t.raise(), {
      ...RAISE,
      final: { at: t.h.clock.now, totalUsd: 520_000, reached: false },
    });
    // The page and the board's copy count none of them any more.
    const page = await j(await t.h.req("/api/initiatives/example-raise")) as {
      raise: { state: string };
      summary: { total: number };
    };
    assertEquals([page.raise.state, page.summary.total], ["missed", 200_000]);
    assertEquals((await t.h.db.cards.summary(t.id)).pledges.map((p) => p.status), ["received"]);
  } finally {
    t.h.close();
  }
});

Deno.test("close: a minimum confirmed earlier stays reached, whatever the total does", async () => {
  const t = await setup({ minimumReachedAt: 5, topMark: 0 });
  try {
    await t.holds(400_000);
    await t.pledge(550_000);
    t.h.clock.now = RAISE.closesAt;
    assertEquals((await t.close(950_000, false)).status, 409);
    assertEquals((await t.close(950_000, true)).status, 200);
    assertEquals(await t.statuses(), ["550000 pledged"]);
    assertEquals((await t.raise()).final!.reached, true);
  } finally {
    t.h.close();
  }
});

Deno.test("close: a pledge added while it is being worked out is a new total", async () => {
  const t = await setup();
  try {
    await t.holds(200_000);
    await t.pledge(300_000);
    t.h.clock.now = RAISE.closesAt;
    const { funding } = t.h.deps;
    const real = funding.summaryNow;
    let late = true;
    funding.summaryNow = async (r) => {
      const summary = await real(r);
      if (late) await t.pledge(25_000);
      late = false;
      return summary;
    };
    assertEquals(await answer(await t.close(500_000, false)), [409, 525_000]);
    assertEquals(await t.statuses(), ["300000 pledged", "25000 pledged"]);
    assertEquals((await t.raise()).final, null);

    // The same for its settings: the closing time moved meanwhile.
    funding.summaryNow = async (r) => {
      const summary = await real(r);
      await t.h.db.initiatives.update(t.id, {
        raise: { ...RAISE, closesAt: RAISE.closesAt + DAY },
      });
      return summary;
    };
    assertEquals((await t.close(525_000, false)).status, 409);
    assertEquals((await t.raise()).final, null);
  } finally {
    t.h.close();
  }
});

Deno.test("close: more pledges than one commit takes are withdrawn together, or not at all", async () => {
  const t = await setup();
  const { kv } = t.h.db;
  const real = kv.atomic;
  try {
    const COUNT = 1_250;
    for (let i = 0; i < COUNT; i++) {
      await t.pledge(100, i % 50 === 0 ? "received" : "pledged", `Keeper ${i} ${"é".repeat(60)}`);
    }
    const open = COUNT - 25;
    const count = async () => {
      const all = await t.h.db.pledges.list(t.id, true);
      return [
        all.length,
        all.filter((p) => p.status === "pledged").length,
        all.filter((p) => p.status === "withdrawn").length,
      ];
    };
    t.h.clock.now = RAISE.closesAt;

    // The third batch of withdrawn pledges fails: nothing of it is seen.
    let batches = 0;
    kv.atomic = () => {
      const op = real();
      const set = op.set.bind(op);
      let counted = false;
      op.set = ((key: Deno.KvKey, value: unknown, options?: { expireIn?: number }) => {
        if (!counted && key[0] === "pledge" && (value as Pledge).status === "withdrawn") {
          counted = true;
          if (++batches === 3) throw new Error("connection lost");
        }
        return set(key, value, options);
      }) as typeof op.set;
      return op;
    };
    assertEquals((await t.close(open * 100, false)).status, 500);
    assertEquals(batches, 3);
    assertEquals(await count(), [COUNT, open, 0]);
    assertEquals((await t.raise()).final, null);

    kv.atomic = real;
    const res = await t.close(open * 100, false);
    assertEquals(res.status, 200, await res.clone().text());
    assertEquals(await count(), [COUNT, 0, open]);
    assertEquals((await t.raise()).final, {
      at: t.h.clock.now,
      totalUsd: open * 100,
      reached: false,
    });
    assertEquals((await t.h.db.cards.summary(t.id)).pledges.length, 25);
  } finally {
    kv.atomic = real;
    t.h.close();
  }
});

/** Run `between` once, right after the `nth` read of `key` and before its reader goes on.
 * The function it gives back says whether there was one. */
function afterRead(kv: Deno.Kv, key: Deno.KvKey, between: () => Promise<unknown>, nth = 1) {
  const real = kv.get;
  let done = false;
  kv.get = (async (k: Deno.KvKey, o?: { consistency?: Deno.KvConsistencyLevel }) => {
    const entry = await real(k, o);
    if (!done && JSON.stringify(k) === JSON.stringify(key) && --nth === 0) {
      done = true;
      await between();
    }
    return entry;
  }) as typeof kv.get;
  return () => {
    kv.get = real;
    return done;
  };
}

Deno.test("close: up to 500 pledges go in one commit; a copy that went stale is not published", async () => {
  const t = await setup();
  const { kv } = t.h.db;
  const realList = kv.list;
  try {
    for (let i = 0; i < 520; i++) await t.pledge(100, "pledged", `Keeper ${i}`);
    t.h.clock.now = RAISE.closesAt;
    const before = await datasetGeneration(kv);
    const during = (at: Deno.KvKey, write: () => Promise<unknown>) => {
      let done = false;
      kv.list = ((selector: { prefix: Deno.KvKey }, o?: Deno.KvListOptions) => {
        const it = realList<unknown>(selector, o);
        if (done || JSON.stringify(selector.prefix) !== JSON.stringify(at)) return it;
        if (at.length && !new Error().stack!.includes("changeRaise")) return it;
        done = true;
        return (async function* () {
          for await (const e of it) yield e;
          await write();
        })();
      }) as typeof kv.list;
    };
    // A pledge lands after the count and before the copy: the copy says so, and is dropped.
    during(K.pledges(t.id), () => t.pledge(1_000));
    assertEquals(await answer(await t.close(52_000, false)), [409, 53_000]);
    assertEquals(await datasetGeneration(kv), before);
    // Something else is saved while it is copied.
    during([], () => t.h.db.meta.set("lamp", 1));
    const res = await t.close(53_000, false);
    assertEquals(res.status, 409);
    assertMatch(String((await j(res)).error), /saved while the raise was closing, so nothing/);
    assertEquals(await datasetGeneration(kv), before);
    assertEquals((await t.raise()).final, null);
    kv.list = realList;

    for (const p of (await t.h.db.pledges.list(t.id)).slice(0, 21)) {
      await t.h.db.pledges.remove(t.id, p.id);
    }
    const left = (await t.h.db.pledges.list(t.id)).reduce((n, p) => n + p.amountUsd, 0);
    assertEquals((await t.close(left, false)).status, 200);
    assertEquals(await datasetGeneration(kv), before, "one commit, no copy");
    assertEquals(new Set((await t.statuses()).map((x) => x.split(" ")[1])), new Set(["withdrawn"]));
  } finally {
    kv.list = realList;
    t.h.close();
  }
});

Deno.test("a token check that failed once is made again, not waited out", async () => {
  const t = await setup();
  try {
    await t.holds(2_000_000);
    t.h.script.brokenTokens.add("USDC");
    await t.h.deps.chain.state();
    assertEquals((await t.confirm(2_000_000)).status, 503, "still failing");
    t.h.script.brokenTokens.clear();
    assertEquals((await t.confirm(2_000_000)).status, 200);
  } finally {
    t.h.close();
  }
});

Deno.test("a token saved as failed that answers now doesn't stop confirming", async () => {
  const t = await setup();
  try {
    const { chain } = t.h.deps;
    await t.holds(2_000_000);
    const saved = await chain.state();
    const failed = { ...saved.tokens.USDC, ok: false, detail: "verification failed" };
    t.h.clock.now += 60;
    chain.seed({
      ...saved,
      checkedAt: t.h.clock.now,
      tokens: { ...saved.tokens, USDC: { ...failed, readAt: t.h.clock.now } },
    });
    assertEquals((await chain.state()).tokens.USDC.ok, false);
    assertEquals((await t.confirm(2_000_000)).status, 200);
  } finally {
    t.h.close();
  }
});

Deno.test("a token's kept result confirms and closes nothing, though its balance can be read", async () => {
  const t = await setup();
  try {
    const { h } = t;
    await t.holds(2_000_000);
    const real = h.deps.chain.rpc;
    let down = false;
    // In place: the funding service holds this same object.
    Object.assign(
      h.deps.chain,
      createChain({
        now: () => h.clock.now,
        rpc: (method, params) => {
          const { to, data } = (params[0] ?? {}) as { to?: string; data?: string };
          return down && to?.toLowerCase() === TOKENS.USDC[0].toLowerCase() &&
              !data?.startsWith("0x70a08231") // balanceOf
            ? Promise.reject(new RpcError("down"))
            : real(method, params);
        },
      }),
    );
    await h.deps.chain.state();
    down = true;
    assertEquals((await t.confirm(2_000_000)).status, 503, "checked a moment ago, but not now");
    h.clock.now += CHAIN_REFRESH_SECS;
    assert((await h.deps.chain.state()).tokens.USDC.ok, "kept");
    assertEquals((await t.confirm(2_000_000)).status, 503);
    h.clock.now = RAISE.closesAt;
    await h.deps.chain.state();
    assertEquals((await t.close(2_000_000, true)).status, 503);
    assertEquals(await t.raise(), RAISE);
    down = false;
    assertEquals((await t.close(2_000_000, true)).status, 200);
  } finally {
    t.h.close();
  }
});

Deno.test("ETH counts at its price now, not at one from minutes ago", async () => {
  const t = await setup();
  try {
    t.h.script.ethBalances[OWN_SAFE] = 600n * 10n ** 18n;
    await t.h.deps.funding.balances(OWN_SAFE, true);
    t.h.script.ethUsd = 1_500;
    assertEquals(await answer(await t.confirm(1_200_000)), [409, 900_000]);
    t.h.script.brokenFeeds.add("ETH");
    assertEquals((await t.confirm(1_200_000)).status, 503);
  } finally {
    t.h.close();
  }
});

Deno.test("money that may count twice: refused until the admin has seen exactly that", async () => {
  const t = await setup();
  try {
    const { h, admin, id } = t;
    type Doubt = { id: string; kind: string; symbol?: string; amount?: number; amountUsd: number };
    const refused = async (res: Response) => {
      assertEquals(res.status, 409, await res.clone().text());
      return (await j(res)).possibleDoubles as Doubt[];
    };
    // A pledge is paid, and its transfer is not recorded yet.
    await t.pledge(600_000);
    t.balance(600_000);
    const doubts = await refused(await t.confirm(1_200_000));
    assertEquals(doubts.map(({ id: _, ...x }) => x), [{
      kind: "unexplained",
      symbol: "USDC",
      amount: 600_000,
      amountUsd: 600_000,
      companies: [],
    }] as unknown as Doubt[]);
    const seen = doubts.map((d) => d.id);
    const calls = h.script.calls.length;
    const todo = (await j(await h.req("/api/admin/todo", { token: admin }))).raises as TodoRaise[];
    assertEquals(todo[0].possibleDoubles as unknown, doubts);
    assertEquals(h.script.calls.length, calls);
    const page = await j(await h.req(`/api/admin/initiatives/${id}`, { token: admin }));
    assertEquals(page.possibleDoubles as unknown, doubts);

    for (const bad of ["x", [1], {}]) assertEquals((await t.confirm(1_200_000, bad)).status, 400);
    assertEquals((await refused(await t.confirm(1_200_000, ["other"]))).length, 1);
    // More came in than was seen, and a payment is still being checked.
    t.balance(610_000);
    await h.db.donations.record(id, "0x" + "e".repeat(64), {
      ok: false,
      found: true,
      pending: true,
      tokenSymbol: "USDC",
      tokenAddress: "0x1",
      amountRaw: "0",
      amountUsd: 0,
      donor: "",
      detail: "",
    } as unknown as Verification);
    // A hash nobody has seen on-chain says nothing.
    await h.db.donations.record(id, "0x" + "f".repeat(64), {
      ok: false,
      found: false,
      pending: true,
      tokenSymbol: "",
      tokenAddress: "",
      amountRaw: "0",
      amountUsd: 0,
      donor: "",
      detail: "",
    } as unknown as Verification);
    const more = await refused(await t.confirm(1_200_000, seen));
    assertEquals(more.map((d) => [d.kind, d.amountUsd]), [["pending", 0], [
      "unexplained",
      610_000,
    ]]);
    assertEquals(await t.raise(), RAISE);
    assertEquals((await t.confirm(1_210_000, more.map((d) => d.id).reverse())).status, 200);

    h.clock.now = RAISE.closesAt;
    assertEquals((await refused(await t.close(1_210_000, true))).length, 2);
    assertEquals((await t.close(1_210_000, true, more.map((d) => d.id))).status, 200);
  } finally {
    t.h.close();
  }
});

Deno.test("money that may count twice: a list seen before the doubt was gone is not the current one", async () => {
  const t = await setup();
  try {
    await t.holds(1_100_000);
    const res = await t.confirm(1_100_000, ["unexplained:USDC:600000"]);
    assertEquals(res.status, 409);
    const { error, totalUsd, possibleDoubles } = await j(res);
    assertEquals([totalUsd, possibleDoubles], [1_100_000, []]);
    assertMatch(String(error), /^The total changed/);
    t.h.clock.now = RAISE.closesAt;
    assertEquals((await t.close(1_100_000, true, ["other"])).status, 409);
    assertEquals(await t.raise(), RAISE);
    assertEquals((await t.close(1_100_000, true, [])).status, 200);
  } finally {
    t.h.close();
  }
});

Deno.test("money that may count twice: compared per token, so a price or a swap is no payment", async () => {
  const t = await setup();
  try {
    const { h, id } = t;
    const eth = 10n ** 18n;
    const usdc = TOKENS.USDC[0];
    const record = (tx: string, v: unknown) =>
      h.db.donations.record(id, "0x" + tx.repeat(64), v as Verification);
    const base = { found: true, pending: false, donor: PLAIN, detail: "" };
    await record("a", {
      ...base,
      ok: true,
      tokenSymbol: "ETH",
      tokenAddress: "native",
      amountRaw: String(600n * eth),
      amountUsd: 1_200_000,
    });
    h.script.ethBalances[OWN_SAFE] = 600n * eth;
    h.script.ethUsd = 3_000;
    const doubts = async () => {
      const now = await h.deps.funding.summaryNow(await t.stored());
      return possibleDoubles([], await h.db.donations.list(id, false), now!.holdings)
        .map((d) => [d.symbol, d.amount]);
    };
    assertEquals(await doubts(), [], "the price rose");
    // The Safe sells 100 ETH for USDC.
    await record("b", {
      ...base,
      ok: false,
      tokenSymbol: "USDC",
      tokenAddress: usdc,
      amountRaw: "300000000000",
      amountUsd: 300_000,
      swap: { soldToken: "native", soldRaw: String(100n * eth), block: 5 },
    });
    h.script.ethBalances[OWN_SAFE] = 500n * eth;
    t.balance(300_000);
    assertEquals(await doubts(), [], "its own swap");
    // Someone sends 50 ETH and no row says so; the sold ETH doesn't hide it.
    h.script.ethBalances[OWN_SAFE] = 550n * eth;
    t.balance(300_000.5);
    assertEquals(await doubts(), [["ETH", 50]], "and under a dollar is no pledge");
  } finally {
    t.h.close();
  }
});

Deno.test("a raise closed for good: no pledge is added or reopened, by an old form or a race", async () => {
  const t = await setup();
  try {
    const { h, id } = t;
    const p = await t.pledge(300_000);
    const old = { company: "Harbour Bank", amount: 300_000, status: "pledged", note: "Late words" };
    const save = (json: unknown) => t.send("PATCH", `pledges/${p.id}`, json);
    const now = async () => (await h.db.pledges.get(id, p.id))!;
    h.clock.now = RAISE.closesAt;
    // The edit has read its row when the raise closes.
    const undo = afterRead(h.db.kv, K.pledge(id, p.id), async () => {
      assertEquals((await t.close(300_000, false)).status, 200);
    });
    const raced = await h.db.pledges.update(id, p.id, { note: "Words" });
    assert(undo());
    assertEquals([raced!.status, (await now()).status, (await now()).note], [
      "withdrawn",
      "withdrawn",
      "Words",
    ]);
    const res = await save(old);
    assertEquals(res.status, 409);
    assertMatch(String((await j(res)).error), /closed/);
    assertEquals([(await now()).status, (await now()).note], ["withdrawn", "Words"], "all or none");
    assertEquals((await t.send("POST", "pledges", old)).status, 409);
    assertEquals((await save({ note: "Thanks anyway" })).status, 200);
    assertEquals(await t.statuses(), ["300000 withdrawn"]);
  } finally {
    t.h.close();
  }
});

Deno.test("a raise closed as reached: its pledges can still be paid and their words edited", async () => {
  const t = await setup({
    minimumReachedAt: 5,
    topMark: 0,
    final: { at: 6, totalUsd: 1_100_000, reached: true },
  });
  try {
    const { h, id } = t;
    // As the row was before the raise closed.
    const raise = await t.raise();
    await h.db.initiatives.update(id, { raise: { ...raise, final: null } });
    const p = await t.pledge(300_000);
    const gone = await t.pledge(5_000, "withdrawn");
    await h.db.initiatives.update(id, { raise });
    const save = async (pid: string, json: unknown) =>
      (await t.send("PATCH", `pledges/${pid}`, json)).status;
    const form = { company: "Harbour Bank", amount: 300_000, note: "New words" };
    assertEquals(await save(p.id, { ...form, status: "pledged" }), 200);
    assertEquals(await save(p.id, { ...form, status: "received" }), 200);
    assertEquals(await save(gone.id, { status: "pledged" }), 409);
    assertEquals(await t.statuses(), ["300000 received", "5000 withdrawn"]);
  } finally {
    t.h.close();
  }
});

Deno.test("a content sync leaves a raise closed, whenever in the sync it closes", async () => {
  const text = EXAMPLE_FILE.replace("draft: Two harbour masters are", "draft: One is");
  let nth = 0;
  for (let raced = true; raced;) {
    nth++;
    const h = await harness({ env: { RATE_LIMIT_MODE: "off" } });
    try {
      const sync = (text: string) => syncContent(h.db, [{ name: "example-raise.md", text }]);
      await sync(EXAMPLE_FILE);
      const { id } = (await h.db.initiatives.bySourceSlug("example-raise"))!;
      await h.db.initiatives.update(id, { status: "approved", safeAddress: OWN_SAFE });
      h.clock.now = RAISE.closesAt;
      const token = await h.mint(ADMIN, true);
      const undo = afterRead(h.db.kv, K.initiative(id), async () => {
        const res = await h.req(`/api/admin/initiatives/${id}/raise/close`, {
          method: "POST",
          token,
          json: { totalUsd: 0, reached: false },
        });
        assertEquals(res.status, 200, await res.text());
      }, nth);
      assertEquals((await sync(text)).errors, []);
      raced = undo();
      if (!raced) break;
      const raise = (await h.db.initiatives.get(id))!.raise!;
      assertEquals(raise.final?.reached, false, `closed after read ${nth}`);
      assertEquals(raise.draft, "One is still on holiday.");
    } finally {
      h.close();
    }
  }
  assert(nth > 3, `${nth - 1} reads`);
});

type TodoRaise = {
  id: string;
  kind: string;
  totalUsd: number;
  pledgedUsd: number;
  donatedUsd: number;
  possibleDoubles: { amountUsd: number; companies: string[] }[];
};

Deno.test("todo: a raise to confirm or to close, with what may count twice; KV only", async () => {
  const t = await setup();
  try {
    const { h, admin } = t;
    const todo = async () => {
      const calls = h.script.calls.length;
      const res = await h.req("/api/admin/todo", { token: admin });
      assertEquals(h.script.calls.length, calls, "never the chain");
      return (await j(res)).raises as TodoRaise[];
    };
    const kinds = async () => (await todo()).map((x) => x.kind);
    assertEquals(await todo(), []);

    await t.pledge(900_000, "pledged", "Harbour Bank");
    await t.pledge(50_000, "received", "Paid Pier");
    await t.pledge(50_000, "withdrawn", "Gone Gull");
    // Within 1%, just past it, and like a pledge that is not open.
    await donated(h, t.id, "a", 891_000);
    await donated(h, t.id, "b", 890_999.99);
    await donated(h, t.id, "c", 50_000);
    assertEquals(await todo(), [{
      id: t.id,
      slug: "example-raise",
      title: "Example raise",
      kind: "confirm",
      totalUsd: 2_731_999.99,
      pledgedUsd: 900_000,
      donatedUsd: 1_831_999.99,
      possibleDoubles: [{
        id: `donation:0x${"a".repeat(64)}:0x1:89100000:Harbour Bank`,
        kind: "donation",
        txHash: "0x" + "a".repeat(64),
        amountUsd: 891_000,
        companies: ["Harbour Bank"],
      }],
      minimumUsd: 1_000_000,
      minimumConfirmed: false,
      state: "open",
    }] as unknown as TodoRaise[]);

    // The admin page says the same.
    const page = await j(await h.req(`/api/admin/initiatives/${t.id}`, { token: admin }));
    assertEquals((page.possibleDoubles as unknown[]).length, 1);
    assertEquals((page.raise as { state: string }).state, "open");
    assertEquals(page.previewPassword, null);

    const set = (raise: Partial<Raise>) =>
      h.db.initiatives.update(t.id, { raise: { ...RAISE, ...raise } });
    await set({ minimumReachedAt: 5, topMark: 0 });
    assertEquals(await kinds(), []);
    // The page read the balance; from here on the stored one counts.
    t.balance(8_100_000);
    await h.deps.funding.refreshMany([OWN_SAFE], { soonSecs: Infinity });
    assertEquals(await kinds(), ["close"], "full");
    await set({});
    assertEquals(await kinds(), ["confirm"], "full, its minimum not confirmed");
    h.clock.now = RAISE.closesAt;
    const later = await h.mint(ADMIN, true);
    const after = async () =>
      ((await j(await h.req("/api/admin/todo", { token: later }))).raises as TodoRaise[])
        .map((x) => x.kind);
    assertEquals(await after(), ["close"]);
    await set({ final: { at: 5, totalUsd: 5, reached: false } });
    assertEquals(await after(), []);
    await set({});
    await h.db.initiatives.update(t.id, { status: "archived" });
    assertEquals(await after(), []);
  } finally {
    t.h.close();
  }
});

Deno.test("approving a raise: refused with a past closing time or bad marks, one or in bulk", async () => {
  const t = await setup({ proposedSafe: "" }, {
    status: "pending",
    approvedAt: null,
    safeAddress: "",
  });
  try {
    const { h, admin, id } = t;
    const status = (action: string) => t.send("POST", "status", { action });
    const set = (raise: Partial<Raise>) =>
      h.db.initiatives.update(id, { raise: { ...RAISE, proposedSafe: "", ...raise } });
    assertMatch(String((await j(await status("approve"))).error), /Safe/);
    await deploySafe(h, admin, id);
    await h.db.initiatives.retag(id, [], { author: ADMIN, source: "admin" });
    assertMatch(String((await j(await status("approve"))).error), /category/);
    await h.db.initiatives.retag(id, ["defi"], { author: ADMIN, source: "admin" });

    const refused = async (why: RegExp) => {
      const one = await status("approve");
      assertEquals(one.status, 409);
      assertMatch(String((await j(one)).error), why);
      const bulk = await j(
        await h.req("/api/admin/initiatives/bulk", {
          method: "POST",
          token: admin,
          json: { ids: [id], action: "approve" },
        }),
      ) as { done: number; failed: { error: string }[] };
      assertEquals(bulk.done, 0);
      assertMatch(bulk.failed[0].error, why);
      assertEquals((await t.stored()).status, "pending");
    };
    await set({ closesAt: h.clock.now });
    await refused(/closing time has passed/);
    await set({ marks: [RAISE.marks[1], RAISE.marks[0]] });
    await refused(/higher than the one before/);

    await set({});
    for (
      const [action, next] of [
        ["reject", "rejected"],
        ["approve", "approved"],
        ["archive", "archived"],
        ["unarchive", "approved"],
      ]
    ) {
      const res = await status(action);
      assertEquals(res.status, 200, await res.clone().text());
      assertEquals((await t.stored()).status, next);
    }
    // One that closed for good goes back on the site with its result.
    await status("archive");
    await set({ closesAt: 5, final: { at: 5, totalUsd: 5, reached: false } });
    assertEquals((await status("unarchive")).status, 200);
  } finally {
    t.h.close();
  }
});

Deno.test("preview password: set and replaced, and never in an answer or a log line", async () => {
  const t = await setup({}, { status: "pending", approvedAt: null });
  try {
    const { h, admin, id } = t;
    const lines: string[] = [];
    h.deps.log = (line) => void lines.push(line);
    const page = () => h.req(`/api/admin/initiatives/${id}`, { token: admin });
    assertEquals((await j(await page())).previewPassword, { set: false, setAt: null });

    const first = "Kn4wXp8tRb2mZc7vQs9d";
    const second = "Hj3fYw6gTq5nLr9kBx2e";
    const put = (password: unknown) => t.send("PUT", "preview-password", { password });
    const res = await put(first);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("Cache-Control"), "no-store");
    const said = [await res.text()];
    const unlock = async (password: string) => {
      const res = await h.req("/api/initiatives/example-raise/unlock", {
        method: "POST",
        json: { password },
      });
      return { status: res.status, cookie: res.headers.get("Set-Cookie")?.split(";")[0] ?? "" };
    };
    const { cookie } = await unlock(first);
    const read = async () =>
      (await h.req("/api/initiatives/example-raise", { headers: { cookie } })).status;
    assertEquals(await read(), 200);

    said.push(await (await put(second)).text());
    assertEquals(await read(), 401, "the old password's readers are out");
    assertEquals((await unlock(first)).status, 401);
    assertEquals((await unlock(second)).status, 204);
    said.push(await (await page()).text());
    assert(said[2].includes(`"previewPassword":{"set":true,"setAt":${h.clock.now}}`));

    for (const bad of ["short", 12345678901234, null, undefined, "x".repeat(900)]) {
      const res = await put(bad);
      assertEquals(res.status, 400, String(bad));
      said.push(await res.text());
    }
    assertEquals((await unlock(second)).status, 204, "a refused one changes nothing");
    for (const secret of [first, second]) {
      assert(!said.join().includes(secret) && !lines.join().includes(secret));
    }
    const events = lines.filter((l) => l.includes('"action":"raise.preview_password"'))
      .map((l) => JSON.parse(l));
    assert(events.some((e) => e.outcome === "success"));
    assert(events.every((e) => !("detail" in e) && e.target.kind === "initiative"));

    await h.db.initiatives.update(id, { status: "approved", approvedAt: 5 });
    assertEquals((await put(first)).status, 409, "an approved raise has none");
  } finally {
    t.h.close();
  }
});

Deno.test("address: any initiative gets its own, and the reason when it can't", async () => {
  const t = await setup();
  try {
    const { h, admin } = t;
    const grant = await h.db.initiatives.insert({ title: "Lamp study", type: "grant" });
    const put = (slug: unknown, id = grant.id) =>
      h.req(`/api/admin/initiatives/${id}/slug`, { method: "PUT", token: admin, json: { slug } });
    const res = await put(" lamps ");
    assertEquals(res.status, 200, await res.clone().text());
    assertEquals(await j(res), { slug: "lamps", rootPath: true });
    assertEquals(
      (await h.db.initiatives.bySlug("lamp-study"))!.id,
      grant.id,
      "the old one leads on",
    );
    for (
      const [slug, status, why] of [
        ["vote", 400, /isn't available/],
        ["Lamps!", 400, /small letters/],
        ["", 400, /small letters/],
        [5, 400, /address/],
        ["example-raise", 409, /Another initiative/],
      ] as const
    ) {
      const res = await put(slug);
      assertEquals(res.status, status, String(slug));
      assertMatch(String((await j(res)).error), why);
    }
    assertEquals((await h.db.initiatives.get(grant.id))!.slug, "lamps");
  } finally {
    t.h.close();
  }
});

Deno.test("raise actions: admins only, freshly signed in, each with its audit line", async () => {
  const t = await setup({}, { status: "pending", approvedAt: null });
  try {
    const { h } = t;
    const before = await t.stored();
    const cases = [
      [
        "PUT",
        "preview-password",
        { password: "a lamp for every harbour" },
        "raise.preview_password",
      ],
      ["PUT", "slug", { slug: "lamps" }, "initiative.address"],
      ["PATCH", "raise", { closesAt: h.clock.now + DAY }, "raise.edit"],
      ["POST", "raise/confirm-minimum", { totalUsd: 1 }, "raise.confirm_minimum"],
      ["POST", "raise/close", { totalUsd: 1, reached: false }, "raise.close"],
    ] as const;
    const plain = await h.mint(PLAIN);
    const lines: string[] = [];
    h.deps.log = (line) => void lines.push(line);
    for (const [method, path, json, action] of cases) {
      assertEquals((await t.send(method, path, json, plain)).status, 403, path);
      assertEquals((await t.send(method, path, json, "")).status, 401, path);
      const extra = await t.send(method, path, { ...json, unexpected: 1 });
      assertEquals((await j(extra)).error, "Unsupported field: unexpected.", path);
      assert(lines.some((l) => l.includes(`"action":"${action}"`)), action);
    }
    h.clock.now += 3600 * 24;
    const stale = await h.mint(ADMIN, true);
    h.clock.now += 3600;
    for (const [method, path, json] of cases) {
      const res = await t.send(method, path, json, stale);
      assertEquals([res.status, (await j(res)).reauthenticate], [403, true], path);
    }
    assertEquals(await t.stored(), before);
  } finally {
    t.h.close();
  }
});

Deno.test("content sync: a corrected Safe reaches a pending raise that has none", async () => {
  const h = await harness();
  try {
    const other = "0x5256d6d94eD14667fa1661a99F5B142B1e051B8e";
    const sync = async (safe: string) => {
      const text = EXAMPLE_FILE.replace(/safe: .*/, `safe: ${safe}`);
      assertEquals((await syncContent(h.db, [{ name: "example-raise.md", text }])).errors, []);
      return (await h.db.initiatives.bySourceSlug("example-raise"))!;
    };
    const { id } = await sync(OWN_SAFE);
    assertEquals((await sync(other)).raise!.proposedSafe, other);
    assertEquals((await sync("")).raise!.proposedSafe, "");
    await sync(other);
    await h.db.initiatives.update(id, { safeAddress: OWN_SAFE });
    assertEquals((await sync(OWN_SAFE)).raise!.proposedSafe, other, "it has a Safe");
    await h.db.initiatives.update(id, { safeAddress: "", status: "rejected" });
    assertEquals((await sync(OWN_SAFE)).raise!.proposedSafe, other, "not pending");
  } finally {
    h.close();
  }
});

Deno.test("text: an admin's edit is a new revision, with the notes, and stays in the file's format", async () => {
  const { h, id, admin, save, stored } = await setup();
  try {
    const before = await stored();
    const md = renderRaiseMd(before.raiseBody!);
    const sent = {
      revision: before.revision,
      title: "Brighter lamps",
      summary: before.summary,
      draft: "",
      notes: { ...before.raise!.notes, goal: "Two lamps\nfirst." },
      body: md.replace("Wicks, glass and a very long ladder.", "Wicks alone."),
    };
    const put = (over: object = {}, token?: string) => save({ ...sent, ...over }, token);

    assertEquals((await put({}, await h.mint(PLAIN, false))).status, 403);
    // The route is every initiative's: a raise still needs an admin who signed in lately.
    h.clock.now += 3600;
    const old = await put({}, admin);
    assertEquals([old.status, (await j(old)).reauthenticate], [403, true]);
    for (
      const [over, says] of [
        [{ title: " " }, "needs a title"],
        [{ body: md.replace("## FAQ", "## Other") }, "unknown heading"],
        [{ draft: "x".repeat(501) }, "Draft banner"],
        [{ notes: { goal: "x" } }, "every note"],
        [{ marks: [] }, "2 to 6 marks"],
        [{ closesAt: 1 }, "in the future"],
        [{ categories: ["nope"] }, "nope"],
        [{ status: "approved" }, "Unsupported field"],
        [{ sections: {} }, "Unsupported field"],
        [{ goal: "5" }, "Unsupported field"],
      ] as const
    ) {
      const res = await put(over);
      assertEquals(res.status, 400, says);
      assert(JSON.stringify(await j(res)).includes(says), says);
    }
    assertEquals(await stored(), before);

    const lines: string[] = [];
    h.deps.log = (line) => void lines.push(line);
    assertEquals((await put()).status, 201);
    assert(lines.some((l) => l.includes('"raise.edit"') && l.includes('"success"')));
    const after = await stored();
    assertEquals([after.title, after.revision], ["Brighter lamps", before.revision + 1]);
    assertEquals(after.raiseBody!.budget[2].intro, "Wicks alone.");
    assertEquals([after.raise!.draft, after.raise!.notes.goal], ["", "Two lamps first."]);
    // Its money, its goals and its categories are not part of the text.
    assertEquals(
      [after.goalUsd, after.raise!.marks, after.safeAddress, after.categories],
      [before.goalUsd, before.raise!.marks, before.safeAddress, before.categories],
    );
    const rev = (await h.db.revisions.get(id, after.revision))!;
    assertEquals([rev.source, rev.author.toLowerCase()], ["admin", ADMIN.toLowerCase()]);

    // Another admin still on the old text can't undo it, and nothing new is no revision.
    assertEquals((await put({ title: "Old lamps" })).status, 409);
    assertEquals((await put({ revision: after.revision })).status, 400);
    assertEquals((await stored()).title, "Brighter lamps");
    // Without a banner, the one it has stays.
    await h.db.initiatives.changeRaise(
      id,
      ({ raise }) => ({ raise: { ...raise, draft: "Kept." } }),
    );
    // The notes alone change without a revision.
    const notes = { ...after.raise!.notes, pledge: "" };
    assertEquals(
      (await put({ revision: after.revision, notes, draft: undefined })).status,
      200,
    );
    assertEquals((await stored()).raise!.draft, "Kept.");
    assertEquals((await stored()).revision, after.revision);
    assertEquals((await stored()).raise!.notes.pledge, "");
    // Until it is approved, the goals go with the same save, as do the closing time and the
    // categories.
    await h.db.initiatives.update(id, { status: "pending" });
    const marks = [{ usd: 10, label: "Minimum" }, { usd: 20, label: "Maximum" }];
    const closesAt = after.raise!.closesAt + 60;
    const all = { revision: after.revision, notes, marks, closesAt, categories: ["defi"] };
    assertEquals((await put(all)).status, 201);
    const set = await stored();
    assertEquals(
      [set.raise!.marks, set.goalUsd, set.raise!.closesAt, set.categories],
      [marks, 20, closesAt, ["defi"]],
    );
    // Approved, the goals are fixed: the save is refused whole.
    await h.db.initiatives.update(id, { status: "approved" });
    const late = await put({ ...all, revision: set.revision, title: "Half saved" });
    assertEquals([late.status, (await stored()).title], [409, set.title]);
    // An upload says it would replace the edit.
    const check = await checkContent(h.db, { name: "example-raise.md", text: EXAMPLE_FILE });
    assertEquals([check.error, check.editedOnSite], [null, true]);
  } finally {
    await h.close();
  }
});

Deno.test("text: only a raise that is pending or approved", async () => {
  const { h, save, stored } = await setup({}, { status: "archived" });
  try {
    const r = await stored();
    const res = await save({
      revision: r.revision,
      title: "Brighter lamps",
      summary: r.summary,
      draft: "",
      notes: r.raise!.notes,
      body: renderRaiseMd(r.raiseBody!),
    });
    assertEquals(res.status, 403);
    assertEquals(await stored(), r);
  } finally {
    await h.close();
  }
});
