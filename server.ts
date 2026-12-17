/// <reference lib="deno.ns" />
/** Deno Deploy entrypoint: Hono serves both the API and the built website. */
import { createServer } from "./api/bootstrap.ts";
import { refreshDailyCache } from "./api/services/daily-cache.ts";
import { refreshBoard } from "./api/services/board-job.ts";
import { boardJobRuns, dropBoardData } from "./api/services/board-snapshot.ts";
import { scanDonations } from "./api/services/donation-scan.ts";
import { logVoteChanges } from "./api/services/vote-changes-job.ts";
import { withDataset } from "./api/db/dataset.ts";
import { retryDonationMatches } from "./api/services/donation-matching.ts";

const { app, config, deps } = await createServer({
  root: new URL("./build/client", import.meta.url).pathname,
  // Mirrors app/data/site.ts (which is Vite-only code).
  siteUrl: (Deno.env.get("VITE_SITE_URL") ?? "").replace(/\/+$/, "") ||
    "https://initiatives.thedao.fund",
});

// Register at module scope so Deploy discovers the job. Branch timelines skip the work.
Deno.cron("refresh-public-cache-daily", "0 3 * * *", async () => {
  await refreshDailyCache(deps, Deno.env.get("DENO_TIMELINE"));
});

// The board's balances, ledgers and shared copy. Production only, never while paused.
Deno.cron("refresh-board", "*/2 * * * *", async () => {
  await refreshBoard(deps, Deno.env.get("DENO_TIMELINE"));
});

// Logs mode: the board's job scans the donations in each run. This one stands in for it
// when it hasn't run for a while, to keep the shared cursor within the ~1 day of logs
// public RPCs serve. Production only, and never while the site is paused.
Deno.cron("scan-donation-logs", "*/5 * * * *", async () => {
  if (config.donationDiscovery !== "logs") return;
  if (Deno.env.get("DENO_TIMELINE") !== "production") return;
  await withDataset(deps.db.kv, async () => {
    if (await boardJobRuns(deps) || await deps.maintenance.on()) return;
    const { touched } = await scanDonations(deps);
    for (const id of touched) await retryDonationMatches(deps.db, deps.chain, id);
    if (touched.length) await dropBoardData(deps);
  });
});

// The vote's change log. No result depends on it. Hourly while the vote is over, to write it
// again should a new engine version ask for it: SET IT BACK TO "* * * * *" BEFORE THE NEXT
// VOTE OPENS, or its log runs up to an hour behind. The test vote's log is off (its
// minute runs cost KV reads for a round nobody follows); to turn it back on, add a cron
// calling logVoteChanges(deps, Deno.env.get("DENO_TIMELINE"), "test").
Deno.cron("log-vote-changes", "7 * * * *", async () => {
  await logVoteChanges(deps, Deno.env.get("DENO_TIMELINE"), "production");
});

// Pass Deno's connection metadata through for client IP attribution.
Deno.serve({ port: config.port }, (req, info) => app.fetch(req, info));
