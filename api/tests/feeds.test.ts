/** Agent-readable feeds: approved only, the allowlist, headers, filters, and the .md facts. */
import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { createApp } from "../app.ts";
import { createStaticSite } from "../site.ts";
import { ADMIN, harness, PLAIN, SAFE_ADDR, testConnection } from "./app-helpers.ts";
import { minimalSubmission, revisionBody } from "./fixtures.ts";
import { K } from "../db/keys.ts";
import type { Initiative } from "../db/types.ts";
import { FEED_JSON_SCHEMA } from "../services/feed-schema.ts";
import { parseInitiativeFile } from "../services/content.ts";
import { NO_ROUND, type VoteManifest } from "../../shared/vote/manifest.ts";
import { storeFinalAwards } from "../services/vote-final-awards.ts";
import type { VoteRound } from "../services/vote-chain.ts";

const HOST = "https://initiatives.thedao.fund";

async function setup() {
  const h = await harness({ env: { CSP_ENFORCE: "false", WEB_ORIGIN: HOST } });
  const root = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${root}/index.html`,
    `<html><head><title>Board</title></head><body><div id="root">HOME</div></body></html>`,
  );
  await Deno.writeTextFile(
    `${root}/__spa-fallback.html`,
    "<html><head></head><body>SPA FALLBACK</body></html>",
  );
  const site = await createStaticSite({ root, siteUrl: HOST }, false);
  const app = createApp(h.deps, undefined, site);
  const draft = revisionBody(minimalSubmission(100_000, "grant"));
  const live = await h.db.initiatives.insert({
    ...draft,
    title: "Formal proofs for the compiler",
    summary: "Machine-checked proofs that the compiler preserves meaning.",
    type: "grant",
    recipientTeam: "Proof Team",
    goalUsd: 100_000,
    status: "approved",
    safeAddress: SAFE_ADDR,
    contact: "secret-contact@example.com",
    funders: "Secret funder lead | why | none | no | $1",
    categories: ["formal-verification", "compilers"],
    proposer: PLAIN,
  });
  await h.db.pledges.add(live.id, {
    company: "Example Foundation",
    amountUsd: 25_000,
    status: "pledged",
    note: "",
    url: "",
    logoCid: "",
  });
  await h.db.pledges.add(live.id, {
    company: "Withdrawn Co",
    amountUsd: 5_000,
    status: "withdrawn",
    note: "",
    url: "",
    logoCid: "",
  });
  const rfp = await h.db.initiatives.insert({
    ...revisionBody(minimalSubmission(50_000)),
    title: "Open wallet conformance tests",
    goalUsd: 50_000,
    status: "approved",
    categories: ["wallets-signing"],
  });
  const pending = await h.db.initiatives.insert({
    title: "Hidden pending initiative",
    status: "pending",
    categories: ["opsec"],
  });
  const req = (path: string, init?: RequestInit) =>
    app.request(HOST + path, init, testConnection());
  return {
    h,
    app,
    live,
    rfp,
    pending,
    req,
    async close() {
      h.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

Deno.test("feeds: approved only, allowlisted fields, open CORS, cache and ETag", async () => {
  const t = await setup();
  try {
    for (
      const [path, type] of [
        ["/llms.txt", "text/plain"],
        ["/llms-full.txt", "text/plain"],
        ["/api/initiatives.json", "application/json"],
        ["/api/initiatives.schema.json", "application/schema+json"],
      ]
    ) {
      const res = await t.req(path, { headers: { Origin: "https://agent.example" } });
      assertEquals(res.status, 200, path);
      assertStringIncludes(res.headers.get("Content-Type")!, type);
      assertEquals(res.headers.get("Access-Control-Allow-Origin"), "*", path);
      assertFalse(res.headers.get("Access-Control-Allow-Credentials") === "true", path);
      assertEquals(res.headers.get("Cache-Control"), "public, max-age=300", path);
      const etag = res.headers.get("ETag")!;
      assert(etag, path);
      const body = await res.text();
      for (const secret of ["secret-contact", "Secret funder", "Hidden pending", "Withdrawn Co"]) {
        assertFalse(body.includes(secret), `${path} leaks ${secret}`);
      }
      assertEquals((await t.req(path, { headers: { "If-None-Match": etag } })).status, 304);
    }
    const index = await (await t.req("/llms.txt")).text();
    assert(index.startsWith("# TheDAO Security Fund Initiatives\n\n> 2 approved"));
    assertStringIncludes(
      index,
      `- [Formal proofs for the compiler](${HOST}/initiative/${t.live.slug}.md): Grant, Formal Verification`,
    );
    assertStringIncludes(index, `(${HOST}/submit.md)`);
    const full = await (await t.req("/llms-full.txt")).text();
    assertStringIncludes(full, "## Formal proofs for the compiler");
    assertStringIncludes(full, "- Categories: Formal Verification, Compilers & Languages");
    assertStringIncludes(full, `- Donate: Safe ${SAFE_ADDR} on Ethereum mainnet (chain 1)`);
    assertStringIncludes(full, "- Pledged by: Example Foundation ($25,000)");
    assertStringIncludes(full, "### Milestones");
    // a spoofed host never lands in a cached body
    const spoofed = await (await t.app.request("https://attacker.test/llms.txt")).text();
    assertFalse(spoofed.includes("attacker.test"));
    assertStringIncludes(spoofed, `${HOST}/llms-full.txt`);
  } finally {
    await t.close();
  }
});

Deno.test("initiatives.json: shape, totals, filters by type, category and status", async () => {
  const t = await setup();
  try {
    type J = {
      schemaVersion: number;
      count: number;
      totals: { goalUsd: number; rfps: number; grants: number; raises: number };
      initiatives: Record<string, unknown>[];
    };
    const all = await (await t.req("/api/initiatives.json")).json() as J;
    assertEquals(all.schemaVersion, 4);
    assertEquals(all.count, 2);
    assertEquals(all.totals, { ...all.totals, goalUsd: 150_000, rfps: 1, grants: 1, raises: 0 });
    const one = all.initiatives.find((x) => x.slug === t.live.slug)!;
    // exactly the schema's properties, a raise's own aside: nothing private rides along
    const schema = FEED_JSON_SCHEMA.$defs.initiative;
    const raiseOnly: readonly string[] = schema.allOf[0].then.required;
    assertEquals(
      Object.keys(one).sort(),
      Object.keys(schema.properties).filter((k) => !raiseOnly.includes(k)).sort(),
    );
    assertEquals(one.categories, [
      { slug: "formal-verification", label: "Formal Verification" },
      { slug: "compilers", label: "Compilers & Languages" },
    ]);
    assertEquals((one.donate as { safeAddress: string }).safeAddress, SAFE_ADDR);
    const q = async (s: string) =>
      ((await (await t.req("/api/initiatives.json?" + s)).json()) as J).initiatives.map((x) =>
        x.slug
      );
    assertEquals(await q("type=rfp"), [t.rfp.slug]);
    assertEquals(await q("cat=wallets-signing,opsec"), [t.rfp.slug]);
    assertEquals(await q("status=funded"), []);
    assertEquals((await q("status=open")).length, 2);
  } finally {
    await t.close();
  }
});

Deno.test("feeds: an initiative on the real round's ballot is On the ballot, unless fully funded", async () => {
  const t = await setup();
  try {
    t.h.deps.vote = {
      manifest: {
        ...NO_ROUND,
        kind: "real",
        chainId: 1,
        badge: "0x3B49f45EC8796F64feBB1Ae0f5661791845ce35C",
        slugs: [t.rfp.slug],
        projects: [{ goalUsd: "1", rfp: true, groups: [] }],
      },
    } as unknown as VoteRound;
    await t.h.deps.db.meta.set("vote_settings", { show: true, floorPct: 25, capUsd: 200_000 });
    const res = await t.req("/api/initiatives.json?status=ballot");
    const got = (await res.json() as { initiatives: { slug: string }[] }).initiatives;
    assertEquals(got.map((x) => x.slug), [t.rfp.slug]);
    // Open matches On the ballot too, like the board's Open filter.
    const open = await (await t.req("/api/initiatives.json?status=open")).json() as {
      initiatives: { slug: string }[];
    };
    assertEquals(open.initiatives.map((x) => x.slug).sort(), [t.live.slug, t.rfp.slug].sort());
    const md = await (await t.req(`/initiative/${t.rfp.slug}.md`)).text();
    assertStringIncludes(md, "funding_status: ballot");
    assertStringIncludes(await (await t.req("/llms-full.txt")).text(), "- Status: On the ballot");
  } finally {
    await t.close();
  }
});

Deno.test("feeds: one that TheDAO's closed vote funded is Fully funded, with the vote's share", async () => {
  const t = await setup();
  try {
    const manifest = {
      ...NO_ROUND,
      kind: "real",
      chainId: 1,
      badge: "0x3B49f45EC8796F64feBB1Ae0f5661791845ce35C",
      slugs: [t.rfp.slug],
      projects: [{ goalUsd: "1", rfp: true, groups: [] }],
    } as unknown as VoteManifest;
    t.h.deps.vote = { manifest } as unknown as VoteRound;
    await t.h.deps.db.meta.set("vote_settings", { show: true, floorPct: 25, capUsd: 200_000 });
    const goal = (await t.h.db.initiatives.get(t.rfp.id))!.goalUsd;
    await storeFinalAwards(t.h.deps.db.kv, manifest, {
      [t.rfp.slug]: { tier: "A", micro: String(BigInt(goal) * 1_000_000n) },
    });
    const res = await t.req("/api/initiatives.json?status=funded");
    const got = (await res.json() as {
      initiatives: { slug: string; fromVote: unknown; pctFunded: number }[];
    }).initiatives.find((x) => x.slug === t.rfp.slug);
    assertEquals(got?.fromVote, { tier: "A", usd: goal });
    assertEquals(got?.pctFunded, 100);
    const md = await (await t.req(`/initiative/${t.rfp.slug}.md`)).text();
    assertStringIncludes(md, "funding_status: funded");
    assertStringIncludes(md, "vote_tier: A");
    const full = await (await t.req("/llms-full.txt")).text();
    assertStringIncludes(full, "- From TheDAO: ");
    assertStringIncludes(full, "(A-Tier)");
  } finally {
    await t.close();
  }
});

Deno.test("markdown file: feed facts in front matter, still syncs back, approved rows only", async () => {
  const t = await setup();
  try {
    const res = await t.req(`/initiative/${t.live.slug}.md`);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("Access-Control-Allow-Origin"), "*");
    const md = await res.text();
    assertStringIncludes(md, `url: ${HOST}/initiative/${t.live.slug}`);
    assertStringIncludes(md, "categories: formal-verification, compilers");
    assertStringIncludes(md, `safe: ${SAFE_ADDR}`);
    assertFalse(md.includes("secret-contact"));
    assertEquals(parseInitiativeFile(md).goalUsd, 100_000);
    assertEquals((await t.req(`/initiative/${t.pending.slug}.md`)).status, 404);
    // the page's link works while it is pending (#73); the file does not
    assertEquals((await t.req(`/api/initiatives/${t.pending.slug}`)).status, 200);
  } finally {
    await t.close();
  }
});

Deno.test("feed cache: built once and shared through KV, its numbers from the board, dropped by a write", async () => {
  const t = await setup();
  try {
    const feed = async (app = t.app) =>
      (await (await app.request(HOST + "/api/initiatives.json", undefined, testConnection()))
        .json()) as { count: number; initiatives: { slug: string; title: string }[] };
    const count = async (app = t.app) => (await feed(app)).count;
    const stored = async () => {
      let n = 0;
      for await (const _ of t.h.kv.list({ prefix: ["snapshot", "feed"] })) n++;
      return n;
    };
    assertEquals(await count(), 2);
    assertEquals(await stored(), 2, "a head and one gzipped chunk");
    // Another isolate (same KV, empty memory) serves the stored text, not a build: a row
    // changed behind the cache keeps its old text there.
    const other = createApp(t.h.deps);
    const row = (await t.h.kv.get<Initiative>(K.initiative(t.live.id))).value!;
    await t.h.kv.set(K.initiative(t.live.id), { ...row, title: "Retitled behind the cache" });
    const title = async (app = t.app) =>
      (await feed(app)).initiatives.find((x) => x.slug === t.live.slug)?.title;
    assertEquals(await title(other), row.title);
    // A card the stored text lacks (approved behind the cache) builds it again.
    await t.h.db.initiatives.insert({
      ...revisionBody(minimalSubmission(10_000)),
      title: "Added behind the cache",
      goalUsd: 10_000,
      status: "approved",
      categories: ["opsec"],
    });
    t.h.clock.now += 6; // past the board's own 5 s copy
    assertEquals(await count(other), 3);
    assertEquals(await title(other), "Retitled behind the cache");
    // A write through the API drops this isolate's memory and the shared copy.
    const admin = await t.h.mint(ADMIN, true);
    const res = await t.req(`/api/admin/initiatives/${t.live.id}/pledges`, {
      method: "POST",
      headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" },
      body: JSON.stringify({ company: "Acme", amount: 5 }),
    });
    assertEquals(res.status, 201);
    // Only the head goes (no list of the chunks); they expire on their own.
    assertEquals(await t.h.db.snapshots.get("feed", new URL(HOST).origin), null);
    assertEquals(await count(), 3);
    // Another isolate sees the drop at once, not after its own window: a text changed
    // since (an admin's edit, a takedown) never outlives a write there.
    await t.h.kv.set(K.initiative(t.live.id), { ...row, title: "Edited by an admin" });
    const edit = await t.req(`/api/admin/initiatives/${t.live.id}/pledges`, {
      method: "POST",
      headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" },
      body: JSON.stringify({ company: "Acme Two", amount: 5 }),
    });
    assertEquals(edit.status, 201);
    assertEquals(await title(other), "Edited by an admin");
  } finally {
    await t.close();
  }
});

Deno.test("feed cache: the stored text takes the board's numbers of now; a comment keeps it", async () => {
  const t = await setup();
  try {
    type Item = { slug: string; title: string; raisedUsd: number; pctFunded: number };
    const item = async () =>
      ((await (await t.req("/api/initiatives.json")).json()) as { initiatives: Item[] })
        .initiatives.find((x) => x.slug === t.live.slug)!;
    const before = await item();
    // Behind the cache: the text stays as stored, the numbers move with the board.
    const row = (await t.h.kv.get<Initiative>(K.initiative(t.live.id))).value!;
    await t.h.kv.set(K.initiative(t.live.id), { ...row, title: "Retitled behind the cache" });
    await t.h.db.pledges.add(t.live.id, {
      company: "Late Labs",
      amountUsd: 10_000,
      status: "pledged",
      note: "",
      url: "",
      logoCid: "",
    });
    t.h.clock.now += 6; // past the board's own 5 s copy
    const after = await item();
    assertEquals(after.title, before.title);
    assert(after.raisedUsd > before.raisedUsd, `${before.raisedUsd} -> ${after.raisedUsd}`);
    assert(after.pctFunded > before.pctFunded);
    // A comment shows on neither the board nor the feeds: the stored copy stays.
    const posted = await t.req(`/api/initiatives/${t.live.slug}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initiativeId: t.live.id, body: "A question", name: "Reader" }),
    });
    assert(posted.ok, String(posted.status));
    assert(await t.h.db.snapshots.get("feed", new URL(HOST).origin));
  } finally {
    await t.close();
  }
});

Deno.test("feed cache: a build a write overtook is not stored", async () => {
  const t = await setup();
  try {
    const origin = new URL(HOST).origin;
    // A write lands (and drops the copy) while a build is reading the rows.
    const list = t.h.db.initiatives.list;
    let wrote = false;
    t.h.db.initiatives.list = async (...a: Parameters<typeof list>) => {
      const rows = await list(...a);
      if (!wrote) {
        wrote = true;
        await t.h.db.snapshots.drop("feed", origin);
      }
      return rows;
    };
    assertEquals(
      (await (await t.req("/api/initiatives.json")).json() as { count: number }).count,
      2,
    );
    assertEquals(await t.h.db.snapshots.get("feed", origin), null);
    t.h.db.initiatives.list = list;
  } finally {
    await t.close();
  }
});

Deno.test("feed build: pledges come from the card summaries, not a read per initiative", async () => {
  const t = await setup();
  try {
    await t.h.db.pledges.add(t.live.id, {
      company: "Received Labs",
      amountUsd: 40_000,
      status: "received",
      note: "",
      url: "",
      logoCid: "",
    });
    await t.h.db.pledges.add(t.live.id, {
      company: "",
      amountUsd: 1_000,
      status: "pledged",
      note: "",
      url: "",
      logoCid: "",
    });
    // The board builds the card summaries after the new pledges; the feed then reads them.
    await t.req("/api/board");
    let direct = 0;
    const list = t.h.db.pledges.list;
    t.h.db.pledges.list = (...a: Parameters<typeof list>) => {
      direct++;
      return list(...a);
    };
    const all = await (await t.req("/api/initiatives.json")).json() as {
      initiatives: { slug: string; pledges: unknown }[];
    };
    assertEquals(direct, 0);
    // named, pledged or received, largest first; no withdrawn or unnamed ones
    assertEquals(all.initiatives.find((x) => x.slug === t.live.slug)!.pledges, [
      { company: "Received Labs", amountUsd: 40_000, status: "received" },
      { company: "Example Foundation", amountUsd: 25_000, status: "pledged" },
    ]);
  } finally {
    await t.close();
  }
});
