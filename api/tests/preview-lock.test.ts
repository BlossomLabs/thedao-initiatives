/** A pending raise and its feedback: behind one password until an admin approves it. */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  ADMIN,
  type Harness,
  harness,
  type HarnessOptions,
  j,
  ORIGIN,
  PLAIN,
  proposerToken,
  testConnection,
} from "./app-helpers.ts";
import { EXAMPLE_FILE, insertRaise } from "./raise-fixture.ts";
import { minimalSubmission, revisionBody } from "./fixtures.ts";
import { isPrivate, previewLock } from "../lib/preview-lock.ts";
import type { Initiative } from "../db/types.ts";
import { exportBackup } from "../services/backup.ts";
import { syncContent } from "../services/content.ts";
import { K } from "../db/keys.ts";
import { pickText } from "../db/initiatives.ts";
import { SAFE } from "./helpers.ts";

const PASSWORD = "a lamp for every harbour";
const PAGE = "/api/initiatives/example-raise";
const PROPOSER = "0x5555555555555555555555555555555555555555";
const AI = { env: { AI_SEARCH_API_KEY: "k" } };

type Entry = { id: string; body: string; feedback?: true; replies?: Entry[] };

async function setup(opts: HarnessOptions = {}, over: Partial<Initiative> = {}) {
  const h = await harness(opts);
  const logs: string[] = [];
  h.deps.log = (line) => logs.push(line);
  const raise = await insertRaise(h, { status: "pending", ...over });
  const lock = previewLock(h.deps);
  return { h, raise, lock, logs };
}

const unlock = (h: Harness, password: unknown, path = PAGE) =>
  h.req(`${path}/unlock`, { method: "POST", json: { password } });

/** The `Cookie` header a browser would send after the right password. */
async function cookieOf(h: Harness, password = PASSWORD, path = PAGE): Promise<string> {
  const res = await unlock(h, password, path);
  assertEquals(res.status, 204, await res.clone().text());
  return res.headers.get("Set-Cookie")!.split(";")[0];
}

/** Private: 401 with its code, not stored, and nothing about the row in the answer. */
async function assertPrivate(res: Response, raise: Initiative, what: string) {
  const text = await res.text();
  assertEquals(res.status, 401, `${what}: ${text}`);
  assertEquals(JSON.parse(text), { error: "This proposal is private.", code: "private" }, what);
  assertEquals(res.headers.get("Cache-Control"), "no-store", what);
  const all = text + JSON.stringify([...res.headers]);
  for (const secret of [raise.title, raise.id, raise.summary]) {
    assert(!all.includes(secret), `${what} says ${secret}`);
  }
}

async function comment(h: Harness, cookie: string, body = "Mind the fog.") {
  const res = await h.req(`${PAGE}/comments`, {
    method: "POST",
    headers: { cookie },
    json: { body, name: "Ada" },
  });
  assertEquals(res.status, 200, await res.clone().text());
  return await res.json() as { status: string; id: string; claimToken: string; entry: Entry };
}

const approve = (h: Harness, r: Initiative) => h.db.initiatives.unarchive(r.id);

Deno.test("without the password no route says anything about a pending raise", async () => {
  const { h, raise, lock, logs } = await setup();
  try {
    await lock.set(raise.id, PASSWORD);
    const { id } = await comment(h, await cookieOf(h));
    const plain = await h.mint(PLAIN);
    const post = (json: unknown) => ({ method: "POST", json });
    const calls: [string, Parameters<Harness["req"]>[1]?][] = [
      [PAGE],
      [`${PAGE}?refresh=1`],
      [`${PAGE}/revisions/1`],
      [`${PAGE}/revisions/99`],
      [`${PAGE}/comments`],
      [`${PAGE}/comments/experts`],
      [`${PAGE}/comments`, post({ body: "Hello", name: "Bo" })],
      [`${PAGE}/comments`, post({ body: "Hello", name: "Bo", initiativeId: "other" })],
      [`/api/reviews/initiatives/${raise.id}/reviews`],
      [`/api/comments/${id}/reply`, post({ body: "Hello", name: "Bo" })],
      [`/api/comments/${id}/vote`, post({ dir: "up" })],
      [`/api/comments/${id}/report`, post({})],
    ];
    for (const [path, init] of calls) {
      const what = `${init?.method ?? "GET"} ${path}`;
      await assertPrivate(await h.req(path, init), raise, what);
      await assertPrivate(await h.req(path, { ...init, token: plain }), raise, `${what} signed in`);
    }
    // Writes that need a session anyway.
    for (
      const [path, init] of [
        [PAGE, { method: "PATCH", json: { goal: "1" } }],
        [`${PAGE}/revisions`, post({ categories: ["opsec"] })],
      ] as const
    ) {
      await assertPrivate(await h.req(path, { ...init, token: plain }), raise, path);
    }
    assertEquals((await h.req("/initiative/example-raise.md")).status, 404);
    // Nothing was added by any of them.
    assertEquals((await h.db.comments.forInitiative(raise.id)).length, 1);
    assertEquals((await h.db.comments.get(id))!.reports, 0);

    const out = logs.join("\n");
    for (const secret of [PASSWORD, raise.title, "Mind the fog."]) assert(!out.includes(secret));
  } finally {
    h.close();
  }
});

Deno.test("no list, feed or form names a pending raise", async () => {
  const { h, raise, lock } = await setup();
  try {
    await lock.set(raise.id, PASSWORD);
    const cookie = await cookieOf(h);
    await comment(h, cookie);
    const token = await proposerToken(h);
    for (
      const path of [
        "/api/board",
        "/api/initiatives.json",
        "/llms.txt",
        "/llms-full.txt",
        "/api/initiatives/affiliations",
        "/api/initiatives/mine",
        "/api/reviews/ratings",
        "/api/watchlist",
      ]
    ) {
      const text = await (await h.req(path, { token, headers: { cookie } })).text();
      for (const secret of [raise.title, raise.id, raise.slug]) {
        assert(!text.includes(secret), `${path} says ${secret}`);
      }
    }
    const refused: [string, string, unknown, number][] = [
      ["PUT", `/api/watchlist/${raise.id}`, {}, 404],
      ["POST", "/api/donate/accept", {
        slug: raise.slug,
        initiativeId: raise.id,
        chainId: 1,
        agreed: true,
        method: "wallet",
      }, 404],
      ["POST", "/api/donate/confirm", { slug: raise.slug, txHash: "0x" + "a".repeat(64) }, 404],
    ];
    for (const [method, path, json, status] of refused) {
      const res = await h.req(path, { method, json, token });
      const text = await res.text();
      assertEquals(res.status, status, `${path}: ${text}`);
      assert(!text.includes(raise.title) && !text.includes(raise.id));
    }
  } finally {
    h.close();
  }
});

Deno.test("a submission that looks like a raise's empty sections is not told its title", async () => {
  const { h, raise } = await setup();
  try {
    const send = async () => {
      const res = await h.req("/api/initiatives", {
        method: "POST",
        token: await proposerToken(h),
        json: {
          ...minimalSubmission(100_000),
          sections: {},
          milestones: [{ name: "", amount: 100_000, criteria: [] }],
        },
      });
      const text = await res.text();
      assertEquals(res.status, 400, text);
      assert(!text.includes(raise.title), text);
    };
    await send();
    await h.db.initiatives.update(raise.id, { status: "rejected" });
    await send();
  } finally {
    h.close();
  }
});

Deno.test("with no password set, nobody but the team gets in, and the answer is the same", async () => {
  const { h, raise, lock } = await setup();
  try {
    assertEquals(await lock.status(raise.id), { set: false, setAt: null });
    const none = await unlock(h, PASSWORD);
    const admin = await h.mint(ADMIN, true);
    const page = await h.req(PAGE, { token: admin });
    assertEquals(page.status, 200);
    assertEquals(page.headers.get("Cache-Control"), "no-store");
    assertEquals(((await j(page)).initiative as Initiative).title, raise.title);

    await lock.set(raise.id, PASSWORD);
    assertEquals(await lock.status(raise.id), { set: true, setAt: h.clock.now });
    const wrong = await unlock(h, "not the password");
    assertEquals([none.status, wrong.status], [401, 401]);
    assertEquals(await none.text(), await wrong.text());
    for (const res of [none, wrong]) {
      assertEquals(res.headers.get("Set-Cookie"), null);
      assertEquals(res.headers.get("Cache-Control"), "no-store");
    }
  } finally {
    h.close();
  }
});

Deno.test("a password is 8 to 200 characters", async () => {
  const { h, raise, lock } = await setup();
  try {
    for (
      const bad of ["", "7 chars", "x".repeat(201), "   short    ", "|", `${PASSWORD} | short`]
    ) {
      let error = "";
      await lock.set(raise.id, bad).catch((e) => error = e.message);
      assertStringIncludes(error, "8 to 200 characters");
    }
    assertEquals((await lock.status(raise.id)).set, false);
    await lock.set(raise.id, "x".repeat(200));
    // Longer than any password: wrong, not cut to fit.
    assertEquals((await unlock(h, "x".repeat(201))).status, 401);
    assertEquals((await unlock(h, "x".repeat(200))).status, 204);
    // Far too long is refused before any work on the text, and counts as a try.
    const { normalize } = String.prototype;
    let worked = false;
    String.prototype.normalize = function (form?: string) {
      if (this.length > 800) worked = true;
      return normalize.call(this, form);
    };
    try {
      const long = await unlock(h, "x".repeat(100_000));
      const wrong = await unlock(h, "not the password");
      assertEquals([long.status, await long.text()], [401, await wrong.text()]);
      let error = "";
      await lock.set(raise.id, "x".repeat(100_000)).catch((e) => error = e.message);
      assertStringIncludes(error, "8 to 200 characters");
    } finally {
      String.prototype.normalize = normalize;
    }
    assertEquals(worked, false);
    assertEquals((await unlock(h, ["x"])).status, 400);
  } finally {
    h.close();
  }
});

Deno.test("several passwords, a | between them: each one works", async () => {
  const { h, raise, lock } = await setup();
  try {
    const opens = async (password: string) => (await unlock(h, password)).status;
    // The spaces around each, an empty one and a repeated one don't count.
    await lock.set(raise.id, `${PASSWORD} | dock/lmp|| ${PASSWORD} |`);
    assertEquals([await opens(PASSWORD), await opens("dock/lmp")], [204, 204]);
    assertEquals([await opens(`${PASSWORD} | dock/lmp`), await opens("")], [401, 401]);
    const cookie = await cookieOf(h, "dock/lmp");
    assertEquals((await h.req(PAGE, { headers: { cookie } })).status, 200);

    // Saved again with one less: that one is out, with its readers.
    await lock.set(raise.id, PASSWORD);
    assertEquals([await opens(PASSWORD), await opens("dock/lmp")], [204, 401]);
    assertEquals((await h.req(PAGE, { headers: { cookie } })).status, 401);

    const many = (n: number) => Array.from({ length: n }, (_, i) => `password ${i}`).join("|");
    let error = "";
    await lock.set(raise.id, many(21)).catch((e) => error = e.message);
    assertEquals(error, "At most 20 passwords.");
    await lock.set(raise.id, many(20));
    assertEquals([await opens("password 0"), await opens("password 19")], [204, 204]);
  } finally {
    h.close();
  }
});

Deno.test("a password saved before there could be several still works", async () => {
  const { h, raise, lock } = await setup();
  try {
    await lock.set(raise.id, PASSWORD);
    const key = K.secret(`preview_password:${raise.id}`);
    const { hashes, ...rest } = (await h.db.kv.get<{ hashes: string[] }>(key)).value!;
    await h.db.kv.set(key, { ...rest, hash: hashes[0] });
    const cookie = await cookieOf(h);
    assertEquals((await h.req(PAGE, { headers: { cookie } })).status, 200);
    assertEquals((await unlock(h, "not the password")).status, 401);
  } finally {
    h.close();
  }
});

Deno.test("the cookie opens this raise, here, for 30 days, until the password changes", async () => {
  const { h, raise, lock } = await setup();
  try {
    await lock.set(raise.id, PASSWORD);
    const read = async (cookie: string) => (await h.req(PAGE, { headers: { cookie } })).status;
    const res = await unlock(h, PASSWORD);
    const set = res.headers.get("Set-Cookie")!;
    assert(set.startsWith(`preview_${raise.id}=v1.`), set);
    for (const part of ["Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${30 * 86400}`]) {
      assertStringIncludes(set, part);
    }
    const cookie = set.split(";")[0];
    const page = await h.req(PAGE, { headers: { cookie } });
    assertEquals(page.status, 200);
    assertEquals(page.headers.get("Cache-Control"), "no-store");
    const body = await j(page);
    assertEquals((body.initiative as Initiative).title, raise.title);
    assert(!("contact" in (body.initiative as object)));
    assertEquals(
      (await h.req(`/api/reviews/initiatives/${raise.id}/reviews`, { headers: { cookie } })).status,
      200,
    );

    // Edited: the last character of the signature, or a later expiry.
    const last = cookie.at(-1) === "0" ? "1" : "0";
    assertEquals(await read(cookie.slice(0, -1) + last), 401);
    assertEquals(await read(cookie.replace(/v1\.(\d+)/, (_, n) => `v1.${Number(n) + 60}`)), 401);
    assertEquals(await read(`preview_${raise.id}=`), 401);

    // Another raise's cookie, under this one's name.
    const other = await h.db.initiatives.insert(
      { title: "Second raise", type: "raise", status: "pending", raise: raise.raise },
      "second-raise",
    );
    await lock.set(other.id, PASSWORD);
    const second = await cookieOf(h, PASSWORD, "/api/initiatives/second-raise");
    assertEquals(await read(second), 401);
    assertEquals(await read(second.replace(other.id, raise.id)), 401);

    // Another origin of the same server.
    const elsewhere = await h.app.request(
      `http://preview.test${PAGE}`,
      { headers: { cookie } },
      testConnection(),
    );
    assertEquals(elsewhere.status, 401);

    h.clock.now += 30 * 86400 - 1;
    assertEquals(await read(cookie), 200);
    h.clock.now += 1;
    assertEquals(await read(cookie), 401);

    const fresh = await cookieOf(h);
    assertEquals(await read(fresh), 200);
    // Even the same password again ends all access.
    await lock.set(raise.id, PASSWORD);
    assertEquals(await read(fresh), 401);
  } finally {
    h.close();
  }
});

Deno.test("over https the cookie is Secure and bound to the host", async () => {
  const { h, raise, lock } = await setup();
  try {
    await lock.set(raise.id, PASSWORD);
    const send = (path: string, init: RequestInit) =>
      h.app.request(`https://api.test${path}`, init, testConnection());
    const res = await send(`${PAGE}/unlock`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const set = res.headers.get("Set-Cookie")!;
    assert(set.startsWith(`__Host-preview_${raise.id}=v1.`), set);
    assertStringIncludes(set, "Secure");
    const cookie = set.split(";")[0];
    assertEquals((await send(PAGE, { headers: { cookie } })).status, 200);
    // The plain-http name is not read there.
    assertEquals(
      (await send(PAGE, { headers: { cookie: cookie.replace("__Host-", "") } })).status,
      401,
    );
  } finally {
    h.close();
  }
});

Deno.test("ten wrong tries an hour from one IP; a right one doesn't count", async () => {
  // The limit holds whatever the site's rate limits are set to.
  const { h, raise, lock } = await setup({ env: { RATE_LIMIT_MODE: "off" } });
  try {
    await lock.set(raise.id, PASSWORD);
    const cookie = await cookieOf(h);
    for (let i = 0; i < 9; i++) assertEquals((await unlock(h, "wrong guess")).status, 401);
    assertEquals((await unlock(h, PASSWORD)).status, 204);
    assertEquals((await unlock(h, "wrong guess")).status, 401);
    const over = await unlock(h, PASSWORD);
    assertEquals(over.status, 429);
    assertEquals(over.headers.get("Set-Cookie"), null);
    assert(!(await over.text()).includes(raise.title));
    // Whoever is in stays in.
    assertEquals((await h.req(PAGE, { headers: { cookie } })).status, 200);
    h.clock.now += 3600;
    assertEquals((await unlock(h, PASSWORD)).status, 204);
  } finally {
    h.close();
  }
});

Deno.test("overlong tries count, and a browser that is already in isn't counted or hashed", async () => {
  const { h, raise, lock } = await setup();
  try {
    await lock.set(raise.id, PASSWORD);
    const cookie = await cookieOf(h);
    for (let i = 0; i < 10; i++) assertEquals((await unlock(h, "x".repeat(5000))).status, 401);
    assertEquals((await unlock(h, PASSWORD)).status, 429);
    const again = (cookie: string) =>
      h.req(`${PAGE}/unlock`, {
        method: "POST",
        headers: { cookie },
        json: { password: PASSWORD },
      });
    const derive = crypto.subtle.deriveBits;
    let hashed = 0;
    crypto.subtle.deriveBits = function (...args: Parameters<typeof derive>) {
      hashed++;
      return derive.apply(crypto.subtle, args);
    } as typeof derive;
    try {
      const res = await again(cookie);
      assertEquals([res.status, res.headers.get("Set-Cookie"), hashed], [204, null, 0]);
    } finally {
      crypto.subtle.deriveBits = derive;
    }
    // A cookie of an older password is no way around the limit.
    await lock.set(raise.id, PASSWORD);
    assertEquals((await again(cookie)).status, 429);
  } finally {
    h.close();
  }
});

Deno.test("a signed-out read ignores a session cookie left behind", async () => {
  const { h, raise, lock } = await setup({}, { proposer: PROPOSER });
  try {
    await lock.set(raise.id, PASSWORD);
    const cookie = await cookieOf(h);
    for (const session of [await h.mint(PROPOSER), await h.mint(ADMIN, true)]) {
      const left = `session=${session}`;
      const read = (cookie: string, ignore: boolean, path = PAGE) =>
        h.req(path, { headers: { cookie, ...(ignore ? { "X-Session-Ignore": "1" } : {}) } });
      assertEquals((await read(left, false)).status, 200);
      await assertPrivate(await read(left, true), raise, "page");
      await assertPrivate(await read(left, true, `${PAGE}/comments`), raise, "comments");
      const page = await read(`${left}; ${cookie}`, true);
      assertEquals(page.status, 200);
      assert(!("pendingRevision" in ((await j(page)).initiative as object)));
    }
    // From the site's own origin too: the header passes the preflight.
    const pre = await h.app.request(`http://api.test${PAGE}`, {
      method: "OPTIONS",
      headers: {
        Origin: ORIGIN,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "x-session-ignore",
      },
    }, testConnection());
    assertStringIncludes(pre.headers.get("Access-Control-Allow-Headers") ?? "", "X-Session-Ignore");
  } finally {
    h.close();
  }
});

/** Draft `n`: the row's text with another title. */
const draft = (h: Harness, r: Initiative, n: number) =>
  h.db.initiatives.revise(r.id, { ...pickText(r), title: `Example draft ${n}` }, {
    author: PROPOSER,
    source: "proposer",
  });
const status = async (h: Harness, id: string, action: string) => {
  const res = await h.req(`/api/admin/initiatives/${id}/status`, {
    method: "POST",
    token: await h.mint(ADMIN, true),
    json: { action },
  });
  assertEquals(res.status, 200, await res.clone().text());
};
const DEPLOYED = { safeAddress: SAFE, proposer: PROPOSER };

/** What a reader gets: the history's numbers, and the numbers whose text opens. */
async function history(h: Harness, token?: string, slug = "example-raise") {
  const path = `/api/initiatives/${slug}`;
  const page = await h.req(path, { token });
  assertEquals(page.status, 200, await page.clone().text());
  const listed = ((await j(page)).revisions as { n: number }[]).map((v) => v.n);
  const open: number[] = [];
  for (let n = 1; n <= 6; n++) {
    const res = await h.req(`${path}/revisions/${n}`, { token });
    if (res.status === 200) open.push(n);
    else assertEquals(res.status, 404);
    await res.body?.cancel();
  }
  return { listed, open };
}

Deno.test("approved, its public history starts with the approved text", async () => {
  const { h, raise } = await setup({}, DEPLOYED);
  try {
    await draft(h, raise, 2);
    await draft(h, raise, 3);
    const proposer = await h.mint(PROPOSER);
    const admin = await h.mint(ADMIN, true);
    const from = async (all: number[], open: number[]) => {
      for (const token of [undefined, await h.mint(PLAIN), proposer]) {
        assertEquals(await history(h, token), { listed: open, open });
      }
      assertEquals(await history(h, admin), { listed: all, open: all });
      const page = await (await h.req(PAGE)).text();
      assert(!page.includes("approvedRevision"));
    };
    // Before it: whoever may read it has all of them.
    assertEquals(await history(h, proposer), { listed: [1, 2, 3], open: [1, 2, 3] });
    await status(h, raise.id, "approve");
    await from([1, 2, 3], [3]);
    // An edit after the approval is public, as is the text it replaces.
    await draft(h, raise, 4);
    await from([1, 2, 3, 4], [3, 4]);
    // Neither archiving nor restoring moves the start.
    await status(h, raise.id, "archive");
    await from([1, 2, 3, 4], [3, 4]);
    await status(h, raise.id, "unarchive");
    await from([1, 2, 3, 4], [3, 4]);
    await status(h, raise.id, "approve");
    await from([1, 2, 3, 4], [3, 4]);

    // A held edit is still its proposer's and the admins', and stays off the list.
    await h.db.initiatives.revise(
      raise.id,
      { ...pickText(raise), title: "Example draft 5" },
      { author: PROPOSER, source: "proposer" },
      () => true,
    );
    assertEquals((await history(h)).open, [3, 4]);
    assertEquals((await history(h, proposer)).open, [3, 4, 5]);
  } finally {
    h.close();
  }
});

Deno.test("a bulk approve starts the history there too", async () => {
  const { h, raise } = await setup({}, DEPLOYED);
  try {
    await draft(h, raise, 2);
    const res = await h.req("/api/admin/initiatives/bulk", {
      method: "POST",
      token: await h.mint(ADMIN, true),
      json: { ids: [raise.id], action: "approve" },
    });
    assertEquals(await j(res), { done: 1, failed: [] });
    assertEquals(await history(h), { listed: [2], open: [2] });
  } finally {
    h.close();
  }
});

Deno.test("a raise approved when added, one that doesn't say, and other types", async () => {
  const { h, raise } = await setup({}, { ...DEPLOYED, status: "approved" });
  try {
    assertEquals(raise.approvedRevision, 1);
    await draft(h, raise, 2);
    assertEquals(await history(h), { listed: [1, 2], open: [1, 2] });
    const { approvedRevision: _, ...row } = (await h.db.initiatives.get(raise.id))!;
    await h.kv.set(K.initiative(raise.id), row);
    assertEquals(await history(h), { listed: [2], open: [2] });

    const grant = await h.db.initiatives.insert({
      ...revisionBody(minimalSubmission(100_000)),
      title: "A pending grant",
      type: "grant",
      status: "pending",
      goalUsd: 100_000,
    });
    await draft(h, grant, 2);
    await approve(h, grant);
    assertEquals(await history(h, undefined, grant.slug), { listed: [1, 2], open: [1, 2] });
  } finally {
    h.close();
  }
});

Deno.test("rejected, then archived, without an approval: still private, until it is restored", async () => {
  const { h, raise, lock } = await setup({}, DEPLOYED);
  try {
    await lock.set(raise.id, PASSWORD);
    const cookie = await cookieOf(h);
    await draft(h, raise, 2);
    await status(h, raise.id, "reject");
    assertEquals((await h.req(PAGE, { headers: { cookie } })).status, 404);
    await status(h, raise.id, "archive");
    await assertPrivate(await h.req(PAGE), raise, "page");
    await assertPrivate(await h.req(`${PAGE}/revisions/1`), raise, "revision");
    assertEquals((await h.req("/initiative/example-raise.md")).status, 404);
    assertEquals((await h.req(PAGE, { headers: { cookie } })).status, 200);
    // Restoring is its first approval.
    await status(h, raise.id, "unarchive");
    assertEquals(await history(h), { listed: [2], open: [2] });
  } finally {
    h.close();
  }
});

Deno.test("tries sent at once can't pass the limit together", async () => {
  const { h, raise, lock } = await setup();
  try {
    await lock.set(raise.id, PASSWORD);
    const got = await Promise.all(Array.from({ length: 14 }, () => unlock(h, "wrong guess")));
    const count = (status: number) => got.filter((r) => r.status === status).length;
    assertEquals([count(401), count(429)], [10, 4]);
  } finally {
    h.close();
  }
});

Deno.test("a hundred wrong tries an hour for one raise, from any IP", async () => {
  const { h, raise, lock } = await setup();
  try {
    await lock.set(raise.id, PASSWORD);
    const from = (ip: string, password: string) =>
      h.app.request(`http://api.test${PAGE}/unlock`, {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      }, testConnection(ip));
    // One address over its own limit uses up none of the others'.
    for (let i = 0; i < 12; i++) await from("198.51.100.200", "wrong guess");
    const counted = async () => {
      for await (const e of h.kv.list<number>({ prefix: ["rl"] })) {
        if (String(e.key[1]).includes(raise.id)) return e;
      }
      throw new Error("not counted");
    };
    const all = await counted();
    assertEquals(all.value, 10);
    await h.kv.set(all.key, 98);
    // A right one leaves the count where it was.
    assertEquals((await from("198.51.100.1", PASSWORD)).status, 204);
    assertEquals((await counted()).value, 98);
    for (const ip of ["198.51.100.2", "198.51.100.3"]) {
      assertEquals((await from(ip, "wrong guess")).status, 401);
    }
    assertEquals((await from("198.51.100.99", PASSWORD)).status, 429);
  } finally {
    h.close();
  }
});

Deno.test("the proposer and an admin read without a cookie; a pending grant opens by link", async () => {
  const { h, raise } = await setup({}, { proposer: PROPOSER });
  try {
    for (const token of [await h.mint(PROPOSER), await h.mint(ADMIN, true)]) {
      assertEquals((await h.req(PAGE, { token })).status, 200);
      assertEquals((await h.req(`${PAGE}/comments`, { token })).status, 200);
    }
    const grant = await h.db.initiatives.insert({
      ...revisionBody(minimalSubmission(100_000)),
      title: "A pending grant",
      type: "grant",
      status: "pending",
      goalUsd: 100_000,
    });
    assertEquals((await h.req(`/api/initiatives/${grant.slug}`)).status, 200);
    // Its comments stay closed, and there is nothing to unlock.
    assertEquals((await h.req(`/api/initiatives/${grant.slug}/comments`)).status, 404);
    for (const slug of [grant.slug, "no-such-raise"]) {
      assertEquals((await unlock(h, PASSWORD, `/api/initiatives/${slug}`)).status, 404);
    }
    await h.db.initiatives.update(raise.id, { status: "rejected" });
    assertEquals((await h.req(PAGE)).status, 404);
    assertEquals((await unlock(h, PASSWORD)).status, 404);
  } finally {
    h.close();
  }
});

Deno.test("archiving a raise nobody approved doesn't publish it", async () => {
  const { h, raise, lock } = await setup();
  try {
    await lock.set(raise.id, PASSWORD);
    const cookie = await cookieOf(h);
    const { id } = await comment(h, cookie);
    const archived = await h.db.initiatives.update(raise.id, { status: "archived" });
    assert(isPrivate(archived));
    await assertPrivate(await h.req(PAGE), raise, "page");
    await assertPrivate(await h.req(`${PAGE}/comments`), raise, "comments");
    await assertPrivate(
      await h.req(`/api/comments/${id}/reply`, { method: "POST", json: { body: "a", name: "b" } }),
      raise,
      "reply",
    );
    assertEquals((await h.req("/initiative/example-raise.md")).status, 404);
    assertEquals((await h.req(PAGE, { headers: { cookie } })).status, 200);
  } finally {
    h.close();
  }
});

Deno.test("feedback needs a name and no wallet, and never goes to the AI screen", async () => {
  const { h, raise, lock } = await setup(AI);
  try {
    await lock.set(raise.id, PASSWORD);
    const cookie = await cookieOf(h);
    const posted = await comment(h, cookie);
    assertEquals([posted.status, posted.claimToken], ["published", ""]);
    assertEquals(posted.entry.feedback, true);
    const replied = await j(
      await h.req(`/api/comments/${posted.id}/reply`, {
        method: "POST",
        headers: { cookie },
        json: { body: "Fog noted.", name: "Bo" },
      }),
    ) as { status: string; reply: Entry };
    assertEquals([replied.status, replied.reply.feedback], ["published", true]);
    assertEquals(h.fetchLog, []);
    for (const id of [posted.id, replied.reply.id]) {
      const row = (await h.db.comments.get(id))!;
      assertEquals([row.feedback, row.status], [true, "published"]);
    }
    const list = await j(await h.req(`${PAGE}/comments`, { headers: { cookie } }));
    const [entry] = list.entries as Entry[];
    assertEquals([entry.body, entry.replies!.map((r) => r.body)], ["Mind the fog.", [
      "Fog noted.",
    ]]);
    // The admin's queue says so too.
    await h.db.comments.addReport(posted.id);
    const todo = await j(await h.req("/api/admin/todo", { token: await h.mint(ADMIN, true) }));
    assertEquals((todo.reported as Entry[])[0].feedback, true);
  } finally {
    h.close();
  }
});

Deno.test("once approved, the feedback is the admins' only, also after archive and restore", async () => {
  const { h, raise, lock } = await setup();
  try {
    await lock.set(raise.id, PASSWORD);
    const cookie = await cookieOf(h);
    const { id } = await comment(h, cookie);
    const wallet = PROPOSER;
    await h.req(`/api/comments/${id}/reply`, {
      method: "POST",
      token: await h.mint(wallet),
      headers: { cookie },
      json: { body: "From a wallet." },
    });
    const admin = await h.mint(ADMIN, true);
    const plain = await h.mint(PLAIN);
    const list = async (token?: string) => {
      const res = await h.req(`${PAGE}/comments`, { token, headers: { cookie } });
      assertEquals(res.status, 200);
      return (await j(res)).entries as Entry[];
    };
    const hidden = async (when: string) => {
      assertEquals(await list(), [], when);
      assertEquals(await list(plain), [], when);
      assertEquals((await list(admin)).map((e) => [e.id, e.feedback]), [[id, true]], when);
      // The badge read names no wallet that only gave feedback.
      h.script.badgeHolders.add(wallet.toLowerCase());
      const experts = await h.req(`${PAGE}/comments/experts`, { headers: { cookie } });
      assertEquals((await j(experts)).experts, [], when);
      for (
        const [path, json] of [["reply", { body: "Hi", name: "Bo" }], ["vote", { dir: "up" }], [
          "report",
          {},
        ]] as const
      ) {
        const res = await h.req(`/api/comments/${id}/${path}`, {
          method: "POST",
          json,
          token: plain,
          headers: { cookie },
        });
        assertEquals(res.status, 404, `${when} ${path}`);
      }
    };
    await approve(h, raise);
    // Approval ends the lock, and leaves its record.
    assertEquals((await h.req(PAGE)).status, 200);
    assertEquals((await lock.status(raise.id)).set, true);
    await hidden("approved");
    await h.db.initiatives.update(raise.id, { status: "archived" });
    await hidden("archived");
    await approve(h, raise);
    await hidden("restored");

    // What the public says from now on is not feedback; an admin's reply to feedback is.
    const pub = await j(
      await h.req(`${PAGE}/comments`, {
        method: "POST",
        token: admin,
        json: { body: "Launched." },
      }),
    ) as { entry: Entry };
    assertEquals(pub.entry.feedback, undefined);
    const reply = await j(
      await h.req(`/api/comments/${id}/reply`, {
        method: "POST",
        token: admin,
        json: { body: "k" },
      }),
    ) as { reply: Entry };
    assertEquals(reply.reply.feedback, true);
    assertEquals((await list()).map((e) => e.body), ["Launched."]);
  } finally {
    h.close();
  }
});

Deno.test("approving a raise writes no vote card", async () => {
  const { h, raise } = await setup(AI, {
    safeAddress: "0xD5Cf05f24727C83976652E3586c0e26DD39884e9",
  });
  try {
    const res = await h.req(`/api/admin/initiatives/${raise.id}/status`, {
      method: "POST",
      token: await h.mint(ADMIN, true),
      json: { action: "approve" },
    });
    assertEquals(res.status, 200, await res.clone().text());
    await h.settle();
    assertEquals(h.fetchLog, []);
  } finally {
    h.close();
  }
});

Deno.test("the password record is a secret, out of every backup", async () => {
  const { h, raise, lock } = await setup();
  try {
    await lock.set(raise.id, PASSWORD);
    const found = [];
    for await (const e of h.kv.list({ prefix: ["secret"] })) found.push(e);
    assertEquals(found.length, 1);
    assert(!JSON.stringify(found[0].value).includes(PASSWORD));
    const file = JSON.stringify(await exportBackup(h.db, () => h.clock.now));
    assert(!file.includes('"secret"'));
    for (const v of Object.values(found[0].value as object)) {
      if (typeof v === "string") assert(!file.includes(v));
    }
    assert(file.includes(JSON.stringify(K.initiative(raise.id)[0])));
  } finally {
    h.close();
  }
});

Deno.test("a raise from its content file is closed from the start", async () => {
  const h = await harness();
  try {
    await syncContent(h.db, [{ name: "example-raise.md", text: EXAMPLE_FILE }]);
    assertEquals((await h.req(PAGE)).status, 401);
  } finally {
    h.close();
  }
});
