/** The initiative page carries the closed vote's award, as the board does. */
import { assertEquals } from "@std/assert";
import { harness, j } from "./app-helpers.ts";
import { approved, OTHER_SAFE, production, putRound } from "./ballot-helpers.ts";
import { storeFinalAwards } from "../services/vote-final-awards.ts";

Deno.test("once the real vote has closed, the initiative page says so and carries its award", async () => {
  const h = await harness({ env: { RATE_LIMIT_MODE: "off" } });
  try {
    const x = await approved(h);
    const m = production([OTHER_SAFE, (await x.row()).safeAddress], {
      slugs: ["other", x.slug],
    });
    await putRound(h, m);
    const page = async () =>
      (await j(await h.req(`/api/initiatives/${x.slug}`))) as {
        voteClosed?: boolean;
        voteAward?: unknown;
      };
    // Still running: nothing closed, nothing awarded.
    let p = await page();
    assertEquals([p.voteClosed, p.voteAward], [undefined, undefined]);
    await storeFinalAwards(h.deps.db.kv, m, { [x.slug]: { tier: "A", micro: "500000000" } });
    p = await page();
    assertEquals(p.voteClosed, true);
    // Not the $500 it settled on: what its $25,000 goal is missing.
    assertEquals(p.voteAward, { tier: "A", micro: "25000000000" });
  } finally {
    h.close();
  }
});

Deno.test("once the real vote has closed, the admin initiative page carries its award too", async () => {
  const h = await harness({ env: { RATE_LIMIT_MODE: "off" } });
  try {
    const x = await approved(h);
    const m = production([OTHER_SAFE, (await x.row()).safeAddress], {
      slugs: ["other", x.slug],
    });
    await putRound(h, m);
    const page = async () =>
      (await j(await h.req(`/api/admin/initiatives/${x.id}`, { token: x.admin }))) as {
        voteClosed?: boolean;
        voteAward?: unknown;
      };
    let p = await page();
    assertEquals([p.voteClosed, p.voteAward], [undefined, undefined]);
    await storeFinalAwards(h.deps.db.kv, m, { [x.slug]: { tier: "S", micro: "25000000000" } });
    p = await page();
    assertEquals(p.voteClosed, true);
    assertEquals(p.voteAward, { tier: "S", micro: "25000000000" });
  } finally {
    h.close();
  }
});

Deno.test("once the real vote has closed, the admin table's rows carry their awards", async () => {
  const h = await harness({ env: { RATE_LIMIT_MODE: "off" } });
  try {
    const x = await approved(h);
    const m = production([OTHER_SAFE, (await x.row()).safeAddress], {
      slugs: ["other", x.slug],
    });
    await putRound(h, m);
    const awards = async () =>
      ((await j(await h.req("/api/admin/initiatives", { token: x.admin }))) as {
        rows: { initiative: { slug: string }; voteAward?: unknown }[];
      }).rows.map((r) => [r.initiative.slug, r.voteAward]);
    assertEquals(await awards(), [[x.slug, undefined]]);
    await storeFinalAwards(h.deps.db.kv, m, { [x.slug]: { tier: "B", micro: "7000000000" } });
    assertEquals(await awards(), [[x.slug, { tier: "B", micro: "25000000000" }]]);
  } finally {
    h.close();
  }
});
