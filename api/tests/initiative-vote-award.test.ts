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
    assertEquals(p.voteAward, { tier: "A", micro: "500000000" });
  } finally {
    h.close();
  }
});
