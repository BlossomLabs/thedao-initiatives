/** An initiative's videos: an admin sets them; they are in its public data and its .md. */
import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { ADMIN, harness, j, PLAIN } from "./app-helpers.ts";
import { grantBody, minimalSubmission, revisionBody } from "./fixtures.ts";
import { parseInitiativeFile, syncContent } from "../services/content.ts";
import { EXAMPLE_FILE } from "./raise-fixture.ts";

const WEBM = "bafybeia4e22smdnjxaspzd2i6ef6p4dv5yx7eq6i6yz6b2fkibyloj3pee";
const MP4 = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWKPbdG";
const VIDEOS = [{ label: "1080p WEBM", cid: WEBM }, { label: "720p MP4", cid: MP4 }];
const LINES = `- 1080p WEBM ${WEBM}\n-720p MP4 ${MP4}`;

async function setup() {
  const h = await harness();
  const row = await h.db.initiatives.insert({
    ...revisionBody(minimalSubmission(50_000)),
    title: "Open wallet tests",
    goalUsd: 50_000,
    status: "approved",
  });
  const set = async (videos: unknown, token?: string) =>
    h.req(`/api/admin/initiatives/${row.id}`, {
      method: "PATCH",
      token: token ?? await h.mint(ADMIN, true),
      json: { videos },
    });
  return { h, row, set };
}

Deno.test("videos: an admin sets and clears them; they are public data", async () => {
  const { h, row, set } = await setup();
  const ok = await set(LINES);
  assertEquals(ok.status, 200);
  const page = await j(await h.req(`/api/initiatives/${row.slug}`));
  assertEquals((page.initiative as { videos: unknown }).videos, VIDEOS);
  const feed = await j(await h.req("/api/initiatives.json"));
  assertEquals((feed.initiatives as { videos: unknown }[])[0].videos, VIDEOS);
  const onBoard = async () =>
    ((await j(await h.req("/api/board"))).cards as { initiative: Record<string, unknown> }[])[0]
      .initiative;
  assertEquals((await onBoard()).videos, VIDEOS);
  assertEquals((await set("")).status, 200);
  assertEquals((await h.db.initiatives.get(row.id))!.videos, []);
  assert(!("videos" in await onBoard()));
  h.close();
});

Deno.test("videos: a wrong line changes nothing, and only admins set them", async () => {
  const { h, row, set } = await setup();
  await set(LINES);
  const bad = await set("- 1080p WEBM https://example.org/a.webm");
  assertEquals(bad.status, 400);
  assertStringIncludes(String((await j(bad)).error), "a name and an IPFS CID");
  assertEquals((await set("", await h.mint(PLAIN))).status, 403);
  assertEquals((await h.db.initiatives.get(row.id))!.videos, VIDEOS);
  h.close();
});

Deno.test("videos: in the .md, read back by the content sync; none, no key", async () => {
  const { h, row, set } = await setup();
  const md = async () => (await h.req(`/initiative/${row.slug}.md`)).text();
  assert(!(await md()).includes("videos:"));
  await set(LINES);
  assertEquals(parseInitiativeFile(await md()).videos, VIDEOS);
  assertStringIncludes(
    await md(),
    `\nvideos:\n  - 1080p WEBM ${WEBM}\n  - 720p MP4 ${MP4}\n`,
  );
  h.close();
});

Deno.test("videos: a content file sets or clears them; without the key they stay", async () => {
  const h = await harness();
  const file = (videos: string) =>
    parseInitiativeFile(
      `---\ntitle: With video\nsummary: One.\ngoal: 1000\ntype: grant\n${videos}---\n` +
        grantBody(1000),
    );
  const lines = `videos:\n  - 1080p WEBM ${WEBM}\n  - 720p MP4 ${MP4}\n`;
  const { id } = await h.db.initiatives.upsertContent("with-video", file(lines));
  const videos = async () => (await h.db.initiatives.get(id))!.videos;
  assertEquals(await videos(), VIDEOS);
  await h.db.initiatives.upsertContent("with-video", file(""));
  assertEquals(await videos(), VIDEOS);
  await h.db.initiatives.upsertContent("with-video", file("videos:\n"));
  assertEquals(await videos(), []);
  assertThrows(() => file("videos:\n  - no cid\n"), Error, "a name and an IPFS CID");
  h.close();
});

Deno.test("videos: the thumbnail is set, public, in the .md and read back", async () => {
  const { h, row } = await setup();
  const token = await h.mint(ADMIN, true);
  const set = (json: unknown) =>
    h.req(`/api/admin/initiatives/${row.id}`, { method: "PATCH", token, json });
  const md = async () => (await h.req(`/initiative/${row.slug}.md`)).text();
  assert(!(await md()).includes("video_thumbnail"));
  assertEquals((await set({ videos: LINES, videoThumbnail: `ipfs://${WEBM}` })).status, 200);
  const page = await j(await h.req(`/api/initiatives/${row.slug}`));
  assertEquals((page.initiative as { videoThumbnail: unknown }).videoThumbnail, WEBM);
  const feed = await j(await h.req("/api/initiatives.json"));
  assertEquals((feed.initiatives as { videoThumbnail: unknown }[])[0].videoThumbnail, WEBM);
  assertStringIncludes(await md(), `\nvideo_thumbnail: ${WEBM}\n`);
  assertEquals(parseInitiativeFile(await md()).videoThumbnail, WEBM);
  // One wrong field changes neither.
  assertEquals((await set({ videos: "", videoThumbnail: "cover.jpg" })).status, 400);
  const kept = (await h.db.initiatives.get(row.id))!;
  assertEquals([kept.videos, kept.videoThumbnail], [VIDEOS, WEBM]);
  assertEquals((await set({ videoThumbnail: "" })).status, 200);
  assertEquals((await h.db.initiatives.get(row.id))!.videoThumbnail, "");
  h.close();
});

Deno.test("videos: a content file sets or clears the thumbnail; without the key it stays", async () => {
  const h = await harness();
  const sync = (line: string) =>
    h.db.initiatives.upsertContent(
      "with-thumbnail",
      parseInitiativeFile(
        `---\ntitle: With thumbnail\nsummary: One.\ngoal: 1000\ntype: grant\n${line}---\n` +
          grantBody(1000),
      ),
    );
  const { id } = await sync(`video_thumbnail: ${MP4}\n`);
  const thumbnail = async () => (await h.db.initiatives.get(id))!.videoThumbnail;
  assertEquals(await thumbnail(), MP4);
  await sync("");
  assertEquals(await thumbnail(), MP4);
  await sync("video_thumbnail:\n");
  assertEquals(await thumbnail(), "");
  h.close();
});

Deno.test("videos: an uploaded file sets them on an RFP, a grant and a raise alike", async () => {
  const { h, row } = await setup();
  const rfp = await (await h.req(`/initiative/${row.slug}.md`)).text();
  const grant = "---\ntitle: With video\nsummary: One.\ngoal: 1000\ntype: grant\n---\n" +
    grantBody(1000);
  const poster = `video_thumbnail: ${MP4}`;
  for (const [name, text] of Object.entries({ rfp, grant, raise: EXAMPLE_FILE })) {
    const file = text.replace(
      "\n",
      `\nvideos:\n  - 1080p WEBM ${WEBM}\n  - 720p MP4 ${MP4}\n${poster}\n`,
    );
    const res = await syncContent(h.db, [{ name: `${name}.md`, text: file }]);
    assertEquals([res.created, res.errors], [1, []], name);
    const made = (await h.db.initiatives.bySourceSlug(name))!;
    assertEquals([made.type, made.videos, made.videoThumbnail], [name, VIDEOS, MP4]);
  }
  h.close();
});
