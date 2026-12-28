/** What a request costs in KV before its route does anything: nothing for a file or a page,
 * no shared copies dropped by a refused write, and a session's activity written now and then. */
import { assertEquals } from "@std/assert";
import { harness, PLAIN, testConnection } from "./app-helpers.ts";
import { createApp } from "../app.ts";
import { createStaticSite } from "../site.ts";
import type { KvUse } from "../db/metered.ts";
import { TOUCH_EVERY_SECS } from "../db/sessions.ts";

async function setup() {
  const use: KvUse & { keys: string[]; read: string[] } = {
    reads: 0,
    readUnits: 0,
    writes: 0,
    writeUnits: 0,
    keys: [],
    read: [],
  };
  const h = await harness({
    env: { CSP_ENFORCE: "false" },
    kvMeter: (u, keys) => {
      use.reads += u.reads ?? 0;
      use.readUnits += u.readUnits ?? 0;
      use.writes += u.writes ?? 0;
      use.writeUnits += u.writeUnits ?? 0;
      if (u.writes) use.keys.push(...keys.map((k) => k.map(String).join("/")));
      else if (u.reads) use.read.push(...keys.map((k) => k.map(String).join("/")));
    },
  });
  const root = await Deno.makeTempDir();
  await Deno.mkdir(`${root}/assets`);
  await Deno.writeTextFile(`${root}/index.html`, "<html>HOME</html>");
  await Deno.writeTextFile(`${root}/__spa-fallback.html`, "<html>SPA</html>");
  await Deno.writeTextFile(`${root}/assets/app.js`, "console.log(1)");
  const site = await createStaticSite({
    root,
    siteUrl: "https://example.test",
    rewriteOrigins: [],
    selfHostSuffixes: [],
  }, false);
  const app = createApp(h.deps, undefined, site);
  const req = (path: string, init?: RequestInit) =>
    app.request("http://localhost:5173" + path, init, testConnection("203.0.113.42"));
  const reset = () =>
    Object.assign(use, { reads: 0, readUnits: 0, writes: 0, writeUnits: 0, keys: [], read: [] });
  return {
    h,
    use,
    req,
    reset,
    close: async () => {
      h.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

Deno.test("per request: a static file and a page read no KV", async () => {
  const { use, req, reset, close } = await setup();
  for (const path of ["/assets/app.js", "/", "/vote"]) {
    reset();
    const res = await req(path);
    await res.arrayBuffer();
    assertEquals(res.status, 200, path);
    assertEquals(use.reads, 0, path);
    assertEquals(use.writes, 0, path);
  }
  await close();
});

Deno.test("per request: an initiative page's search-engine header is read once a minute", async () => {
  const { h, use, req, reset, close } = await setup();
  const r = await h.db.initiatives.insert({ title: "Shown", summary: "s", status: "approved" });
  const page = async () => {
    const res = await req(`/initiative/${r.slug}`);
    await res.arrayBuffer();
    return res.headers.get("X-Robots-Tag");
  };
  assertEquals(await page(), null);
  reset();
  assertEquals(await page(), null);
  assertEquals(use.reads, 0);
  await close();
});

Deno.test("per request: an unknown root path is looked up once a minute, a site name never", async () => {
  const { h, use, req, reset, close } = await setup();
  const read = async (path: string) => {
    reset();
    h.script.calls.length = 0;
    const res = await req(path);
    await res.arrayBuffer();
    assertEquals([res.status, h.script.calls.length], [200, 0], path);
    return use.reads;
  };
  assertEquals(await read("/wp-admin") <= 2, true);
  // Again, in other capitals and under /initiative/: the same answer, no read.
  for (const path of ["/wp-admin", "/WP-Admin/", "/initiative/wp-admin"]) {
    assertEquals(await read(path), 0, path);
  }
  for (const path of ["/Vote", "/submit", "/status", "/wp-login.php", "/.env"]) {
    assertEquals(await read(path), 0, path);
  }
  await close();
});

Deno.test("per request: a refused write keeps the shared board and feed copies", async () => {
  const { use, req, reset, close } = await setup();
  reset();
  const res = await req("/api/initiatives/nope/pledges", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:5173" },
    body: "{}",
  });
  await res.arrayBuffer();
  assertEquals(res.status >= 400 && res.status < 500, true, String(res.status));
  assertEquals(use.keys.filter((k) => k.includes("snapshot")), []);
  await close();
});

Deno.test("per request: a session's activity is written at most every few minutes", async () => {
  const { h, use, req, reset, close } = await setup();
  const token = await h.mint(PLAIN);
  const me = async () => {
    const res = await req("/api/auth/me", {
      headers: { authorization: `Bearer ${token}`, origin: "http://localhost:5173" },
    });
    await res.arrayBuffer();
    assertEquals(res.status, 200);
  };
  await me();
  reset();
  h.clock.now += 10;
  await me();
  assertEquals(use.keys.filter((k) => k.startsWith("session")), []);
  h.clock.now += TOUCH_EVERY_SECS;
  reset();
  await me();
  // (An atomic write lists its checked keys too.)
  assertEquals(use.keys.some((k) => k.startsWith("session/")), true);
  await close();
});

Deno.test("per request: public reads polled by open pages read no session, signed in or not", async () => {
  const { h, use, req, reset, close } = await setup();
  const token = await h.mint(PLAIN);
  const auth = { authorization: `Bearer ${token}`, origin: "http://localhost:5173" };
  const sessionReads = () => use.read.filter((k) => k.startsWith("session"));
  for (
    const path of [
      "/api/board/settings",
      "/api/vote/round",
      "/api/vote/manifest",
      "/api/board",
      `/api/withdrawals/${PLAIN}`,
    ]
  ) {
    reset();
    const res = await req(path, { headers: auth });
    await res.arrayBuffer();
    assertEquals(sessionReads(), [], path);
  }
  // Anything else still knows who asks.
  reset();
  const me = await req("/api/auth/me", { headers: auth });
  await me.arrayBuffer();
  assertEquals(me.status, 200);
  assertEquals(sessionReads().length > 0, true);
  await close();
});
