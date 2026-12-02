import {
  exactThreats,
  exactThreatsAsync,
  exactThreatSearch,
  stats,
} from "../../shared/vote/threat-formula.ts";
import { exhaustive, testRound } from "./fixtures.ts";
import { jumps, jumpsAsync, sampledThreats } from "../../shared/vote/threat.ts";
import { FINE, withGift } from "../../shared/vote/next-tier.ts";
import round from "../../shared/vote/fixtures/test-round-2026-11-15.json" with { type: "json" };

const keep = Number(Deno.args[0] ?? 60);
const mode = Deno.args[1] ?? "exact";
const inp = testRound(round, keep);
const subject = Number(Deno.args[2] ?? (keep === 60 ? 13 : 81));
const meter = stats();
let maxSliceMs = 0;
const start = performance.now();
const result = mode === "scan"
  ? sampledThreats(inp, 0)
  : mode === "exhaustive"
  ? exhaustive(inp, 0, FINE)
  : mode === "row"
  ? exactThreats(inp, 0, { subject, stats: meter })
  : mode === "typed"
  ? exactThreats(withGift(inp, subject, 1_000_123_456n), 0, { subject, stats: meter })
  : mode === "jumps"
  ? jumps(inp, 0, subject)
  : mode === "jumps-async"
  ? await jumpsAsync(inp, 0, subject)
  : mode === "async"
  ? await exactThreatsAsync(inp, 0, { stats: meter })
  : mode === "slices"
  ? (() => {
    const it = exactThreatSearch(inp, 0, { stats: meter });
    for (;;) {
      const before = performance.now();
      const part = it.next();
      maxSliceMs = Math.max(maxSliceMs, performance.now() - before);
      if (part.done) return part.value;
    }
  })()
  : exactThreats(inp, 0, { stats: meter });
console.log(JSON.stringify({
  initiatives: inp.m,
  voters: inp.voters.length,
  mode,
  subject,
  ms: performance.now() - start,
  maxSliceMs,
  memory: Deno.memoryUsage(),
  stats: meter,
  result: result instanceof Map ? Object.fromEntries(result) : result,
}, (_, v) => typeof v === "bigint" ? v.toString() : v));
