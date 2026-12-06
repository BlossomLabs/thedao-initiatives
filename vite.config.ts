/// <reference types="vitest" />
import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

// Editors save files atomically via short-lived `<file>.tmp.*` files. Deno's
// fs.watch rejects when a watcher is attached to one that has already been
// renamed away, which would kill the dev server; swallow that one rejection.
const g = globalThis as {
  Deno?: unknown;
  addEventListener?: (
    type: string,
    cb: (event: { reason?: { name?: string; stack?: string }; preventDefault: () => void }) => void,
  ) => void;
};
if (g.Deno && g.addEventListener) {
  g.addEventListener("unhandledrejection", (event) => {
    if (event.reason?.name === "NotFound" && event.reason?.stack?.includes("FsWatcher")) {
      event.preventDefault();
    }
  });
}

// React Router gives each prerendered page 10 s and takes no setting for it
// (@react-router/dev, `prerender`). The first one loads the whole server bundle, which a
// busy CI runner can't always do in time. Builds only: `build` is the command.
const PRERENDER_TIMEOUT_MS = 60_000;
if (process.argv.includes("build")) {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = (ms) => timeout(ms === 10_000 ? PRERENDER_TIMEOUT_MS : ms);
}

// Around prerendering, React Router saves this variable and puts it back; unset, that
// writes `undefined` to process.env, which Node deprecates (DEP0104). It only ever
// compares it with "yes", so any other string reads as unset.
if (process.argv.includes("build")) process.env.IS_RR_BUILD_REQUEST ??= "no";

// ox (through viem) has a salt miner that imports Node's worker threads, behind an
// isNode check. The browser never runs it, so the client build gets an empty module.
const NODE_WORKERS = "\0node-worker-threads";
const noNodeWorkers: Plugin = {
  name: "no-node-workers",
  apply: "build",
  enforce: "pre",
  applyToEnvironment: (environment) => environment.name === "client",
  resolveId: {
    filter: { id: /^node:worker_threads$/ },
    handler(_id, importer) {
      return importer?.includes("/ox/_esm/tempo/") ? NODE_WORKERS : undefined;
    },
  },
  load: {
    filter: { id: /^\0node-worker-threads$/ },
    handler: () => "export {};",
  },
};

// The API the dev server forwards to. Only `dev:prod` (API_PROXY): its requests carry
// production's own origin, or its cross-site guard refuses every POST from localhost.
// Dev server only; the build never reads `server.proxy`.
const apiTarget = process.env.API_PROXY || "http://localhost:8000";
const api = process.env.API_PROXY
  ? {
    target: apiTarget,
    changeOrigin: true,
    headers: { origin: new URL(apiTarget).origin, referer: new URL(apiTarget).origin + "/" },
  }
  : apiTarget;

export default defineConfig({
  plugins: [noNodeWorkers, tailwindcss(), !process.env.VITEST && reactRouter()],
  server: {
    port: 5173,
    strictPort: true,
    // Deno can lose native watchers when an editor replaces a file atomically,
    // leaving old transformed modules cached. Poll to keep source edits in sync.
    watch: { ignored: ["**/*.tmp.*"], usePolling: true, interval: 250 },
    // API and web share one origin in production; mirror that in dev.
    proxy: {
      "/api": api,
      "/healthz": api,
      "/vote/llms.txt": api,
      "/vote/tally.txt": api,
      "/vote/ballots.txt": api,
      "/vote-test/llms.txt": api,
      "/vote-test/ballots.txt": api,
      "^/initiative/[a-z0-9-]+(-PRIVATE)?\\.md$": api,
    },
  },
  resolve: {
    // `~/*` and `@shared/*` come from tsconfig.json `paths`.
    tsconfigPaths: true,
    alias: {
      "react-dom/server": fileURLToPath(
        new URL("./app/lib/react-dom-server.node.mjs", import.meta.url),
      ),
    },
  },
  build: {
    // Privy's SDK is one lazily loaded chunk (see app/lib/privy.ts) of ~540 kB
    // minified; it is already code-split, so only warn above that.
    chunkSizeWarningLimit: 600,
    // Under Deno the plugin timings are mostly time spent waiting on the bridge between
    // Rolldown and JavaScript (the same build takes 12 s in Node and 2 min in Deno), so
    // they name plugins that aren't slow. Node keeps the check.
    rolldownOptions: { checks: { bundlerTimings: !g.Deno } },
  },
  // Web workers (vote/threat.worker.ts) are a build of their own.
  worker: { rolldownOptions: { checks: { bundlerTimings: !g.Deno } } },
  environments: {
    ssr: {
      build: {
        // The server build only prerenders the shells, in one bundle, so a lazy import
        // that another route also makes statically splits nothing there. The client
        // build keeps the check: there it would mean a bigger first load.
        rolldownOptions: { checks: { ineffectiveDynamicImport: false } },
      },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./test/setup.ts"],
    include: ["app/**/*.test.ts", "app/**/*.test.tsx", "shared/**/*.test.ts"],
  },
});
