/** The token check is shared through KV, so a new instance does not report a refresh due. */
import { assert, assertEquals, assertFalse } from "@std/assert";
import { harness, j } from "./app-helpers.ts";
import { CHAIN_REFRESH_SECS, type ChainState, createChain } from "../chain/mod.ts";
import { CHAIN_STATE_KEY, sharedChainState } from "../services/chain-state.ts";
import { TOKENS } from "../config.ts";
import { createRpc, type Rpc, RpcError } from "../chain/rpc.ts";

type Board = { refreshDue: boolean; flags: { tokensOk: boolean } };

Deno.test("chain state: a new instance adopts the saved token check instead of asking for a refresh", async () => {
  const h = await harness({ env: { BOARD_CACHE_SECS: "0" } });
  try {
    assert((await j(await h.req("/api/board")) as Board).refreshDue, "nothing checked yet");
    assertFalse((await j(await h.req("/api/board?refresh=1")) as Board).refreshDue);
    assert(await h.db.meta.get(CHAIN_STATE_KEY), "the check is saved for other instances");

    // A fresh isolate: same chain, no token check in memory.
    const rpc = h.deps.chain.rpc;
    h.deps.chain = createChain({ rpc, now: () => h.clock.now });
    h.script.calls.length = 0;
    const board = await j(await h.req("/api/board")) as Board;
    assertFalse(board.refreshDue);
    assert(board.flags.tokensOk);
    assertEquals(h.script.calls, [], "no token RPC on the new instance");
  } finally {
    h.close();
  }
});

Deno.test("chain state: a check that verified no token is not shared", async () => {
  const h = await harness({ env: { BOARD_CACHE_SECS: "0" } });
  try {
    const rpc = h.deps.chain.rpc;
    h.deps.chain = createChain({
      rpc: () => Promise.reject(new Error("rpc down")),
      now: () => h.clock.now,
    });
    await h.req("/api/board?refresh=1");
    assertEquals(await h.db.meta.get(CHAIN_STATE_KEY), null);
    h.deps.chain = createChain({ rpc, now: () => h.clock.now });
  } finally {
    h.close();
  }
});

Deno.test("chain state: a check saved under another token config is not adopted", async () => {
  const h = await harness({ env: { BOARD_CACHE_SECS: "0" } });
  try {
    await h.req("/api/board?refresh=1");
    const saved = (await h.db.meta.get<ChainState>(CHAIN_STATE_KEY))!;
    const rpc = h.deps.chain.rpc;
    const [first, ...rest] = Object.keys(saved.tokens);
    const variants: ChainState[] = [
      // a token this deploy dropped
      { ...saved, tokens: { ...saved.tokens, OLD: { ...saved.tokens[first] } } },
      // a token this deploy added
      { ...saved, tokens: Object.fromEntries(rest.map((s) => [s, saved.tokens[s]])) },
      // a corrected address, and corrected decimals
      {
        ...saved,
        tokens: {
          ...saved.tokens,
          [first]: { ...saved.tokens[first], address: "0x" + "12".repeat(20) },
        },
      },
      { ...saved, tokens: { ...saved.tokens, [first]: { ...saved.tokens[first], decimals: 7 } } },
    ];
    for (const variant of variants) {
      const chain = createChain({ rpc, now: () => h.clock.now });
      chain.seed(variant);
      assertEquals((await chain.state(false)).checkedAt, 0, "the mismatched check is ignored");
    }
    const chain = createChain({ rpc, now: () => h.clock.now });
    chain.seed(saved);
    assertEquals((await chain.state(false)).checkedAt, saved.checkedAt);
  } finally {
    h.close();
  }
});

const ok = (s: ChainState) => Object.keys(s.tokens).filter((x) => s.tokens[x].ok).sort();
const ALL = Object.keys(TOKENS).sort();
const without = (sym: string) => ALL.filter((x) => x !== sym);

Deno.test("chain state: an RPC error never replaces a good result, and is tried again soon", async () => {
  const h = await harness();
  try {
    const { chain } = h.deps;
    h.script.brokenTokens.add("EURC");
    assertEquals(ok(await chain.state()), without("EURC"));
    // The whole RPC goes down before the recheck of the one that failed.
    for (const sym of ALL) h.script.brokenTokens.add(sym);
    h.script.calls.length = 0;
    assertFalse(await chain.allTokensCounted());
    assertEquals(h.script.calls.length, ALL.length, "every token is asked for");
    assertEquals(ok(await chain.state()), without("EURC"));
    // Still down at the regular check.
    h.clock.now += CHAIN_REFRESH_SECS;
    assertEquals(ok(await chain.state()), without("EURC"));
    h.script.brokenTokens.clear();
    h.clock.now += 301;
    assertEquals(ok(await chain.state()), ALL, "not six hours later");
    h.script.calls.length = 0;
    assert(await chain.allTokensCounted());
    assertEquals(h.script.calls.length, 2 * ALL.length, "nor does it rest on a good result");
    // Two at once share one read.
    h.script.calls.length = 0;
    assertEquals(await Promise.all([chain.allTokensCounted(), chain.allTokensCounted()]), [
      true,
      true,
    ]);
    assertEquals(h.script.calls.length, 2 * ALL.length);
  } finally {
    h.close();
  }
});

Deno.test("chain state: a token that is really wrong is refused, whatever it was before", async () => {
  const h = await harness();
  try {
    const real = h.deps.chain.rpc;
    const usdc = TOKENS.USDC[0].toLowerCase();
    let wrong = false;
    let down = false;
    const chain = createChain({
      now: () => h.clock.now,
      rpc: (method, params) => {
        const to = (params[0] as { to?: string }).to?.toLowerCase();
        if (down) return Promise.reject(new Error("rpc down"));
        // 7 decimals, not 6; its symbol can't be read.
        if (wrong && to === usdc) {
          return (params[0] as { data: string }).data === "0x313ce567"
            ? Promise.resolve("0x" + "7".padStart(64, "0"))
            : Promise.reject(new Error("rpc down"));
        }
        return real(method, params);
      },
    });
    assertEquals(ok(await chain.state()), ALL);
    wrong = true;
    h.clock.now += CHAIN_REFRESH_SECS;
    assertEquals(ok(await chain.state()), without("USDC"));
    assertFalse(await chain.allTokensCounted());
    // An outage doesn't make it good again.
    down = true;
    h.clock.now += CHAIN_REFRESH_SECS;
    assertEquals(ok(await chain.state()), without("USDC"));
    assertFalse(await chain.allTokensCounted());
  } finally {
    h.close();
  }
});

Deno.test("chain state: an instance that started in an outage takes the saved good results", async () => {
  const h = await harness();
  try {
    await sharedChainState(h.deps, true);
    h.clock.now += 3600;
    const rpc = h.deps.chain.rpc;
    h.script.brokenTokens.add("USDC");
    h.deps.chain = createChain({ rpc, now: () => h.clock.now });
    // Its own first check, without the saved one (as /api/donate/params asks).
    assertEquals(ok(await h.deps.chain.state()), without("USDC"));
    h.clock.now += 301;
    assertEquals(ok(await sharedChainState(h.deps, true)), ALL);
    const saved = (await h.db.meta.get<ChainState>(CHAIN_STATE_KEY))!;
    assertEquals(ok(saved), ALL, "nor is a worse one saved over it");
  } finally {
    h.close();
  }
});

const HOUR = 3600;

/** A chain where USDC's calls go to `usdc.answer` once it is set. */
function withUsdc(h: Awaited<ReturnType<typeof harness>>) {
  const real = h.deps.chain.rpc;
  const usdc: { answer: Rpc | null } = { answer: null };
  const rpc: Rpc = (method, params) =>
    usdc.answer &&
      (params[0] as { to?: string })?.to?.toLowerCase() === TOKENS.USDC[0].toLowerCase()
      ? usdc.answer(method, params)
      : real(method, params);
  return { usdc, chain: createChain({ rpc, now: () => h.clock.now }) };
}

Deno.test("chain state: a contract that reverts is the chain's answer, not an RPC error", async () => {
  const revert = (error: unknown) =>
    createRpc({
      endpoints: ["https://rpc.invalid"],
      fetch: (() => Promise.resolve(Response.json({ error }))) as typeof fetch,
    });
  for (
    const error of [{ code: 3, message: "" }, { code: -32000, message: "execution reverted" }]
  ) {
    const h = await harness();
    try {
      const { usdc, chain } = withUsdc(h);
      assertEquals(ok(await chain.state()), ALL);
      usdc.answer = revert(error);
      h.clock.now += CHAIN_REFRESH_SECS;
      const s = await chain.state();
      assertEquals(ok(s), without("USDC"), JSON.stringify(error));
      assertEquals(s.tokens.USDC.unread, undefined);
      assertEquals(Object.keys(await chain.donorTokens()).includes("USDC"), false);
      assertFalse(await chain.allTokensCounted());
    } finally {
      h.close();
    }
  }
});

Deno.test("chain state: a token not read for 24 hours is no longer ok, and until then it says so", async () => {
  const h = await harness();
  try {
    const { usdc, chain } = withUsdc(h);
    const n = ALL.length;
    assertEquals((await chain.state()).detail, `${n}/${n} tokens verified on-chain`);
    const read = h.clock.now;
    // An answer without a result is none.
    usdc.answer = () => Promise.resolve(null);
    h.clock.now += CHAIN_REFRESH_SECS;
    const kept = await chain.state();
    assertEquals(ok(kept), ALL);
    assertEquals(
      kept.detail,
      `${
        n - 1
      }/${n} tokens verified on-chain, 1 kept from an earlier check (the RPC gave no answer)`,
    );
    assertEquals(kept.checkedAt, h.clock.now, "when it was checked, not when it is due");
    assertFalse(await chain.allTokensCounted(), "a kept result is no check");
    assert("USDC" in await chain.countedTokens());

    h.clock.now = read + 24 * HOUR - 1;
    assertEquals(ok(await chain.state()), ALL);
    // Not even while that check is still the latest.
    h.clock.now += 1;
    for (const s of [await chain.state(false), await chain.state()]) {
      assertEquals(ok(s), without("USDC"));
      assertEquals(s.detail, `${n - 1}/${n} tokens verified on-chain`);
    }
    assertFalse("USDC" in await chain.donorTokens());
    // Handed to another instance, it is as old there.
    const other = withUsdc(h);
    other.usdc.answer = usdc.answer;
    other.chain.seed(JSON.parse(JSON.stringify(await chain.state(false))));
    assertEquals(ok(await other.chain.state(false)), without("USDC"));

    usdc.answer = null;
    assert(await chain.allTokensCounted());
    assertEquals(ok(await chain.state()), ALL);
  } finally {
    h.close();
  }
});

Deno.test("chain state: another instance's older read doesn't renew a kept result", async () => {
  const h = await harness();
  try {
    const { usdc, chain } = withUsdc(h);
    await chain.state();
    const good: ChainState = JSON.parse(JSON.stringify(await chain.state(false)));
    usdc.answer = () => Promise.reject(new RpcError("down"));
    h.clock.now += CHAIN_REFRESH_SECS;
    await chain.state();
    chain.seed(good);
    assertFalse(await chain.allTokensCounted());
    // One that started without an answer takes the good one, as kept.
    const started = withUsdc(h);
    started.usdc.answer = usdc.answer;
    await started.chain.state();
    started.chain.seed(good);
    const s = await started.chain.state(false);
    assertEquals([s.tokens.USDC.ok, s.tokens.USDC.unread], [true, true]);
    assertFalse(await started.chain.allTokensCounted());
    // One saved before the time of a read was kept has the time of its check.
    for (const t of Object.values(good.tokens)) delete t.readAt;
    const old = withUsdc(h);
    old.usdc.answer = usdc.answer;
    old.chain.seed(good);
    await old.chain.state();
    h.clock.now = good.checkedAt + 24 * HOUR;
    assertEquals(ok(await old.chain.state(false)), without("USDC"));
  } finally {
    h.close();
  }
});

Deno.test("chain state: a newer saved check without an answer marks a token, however recent our read", async () => {
  const h = await harness();
  try {
    const n = ALL.length;
    const start = h.clock.now;
    const copy = async (c: typeof a.chain): Promise<ChainState> =>
      JSON.parse(JSON.stringify(await c.state(false)));
    const a = withUsdc(h);
    const b = withUsdc(h);
    await a.chain.state();
    h.clock.now = start + 600;
    await b.chain.state();
    const read = await copy(b.chain);
    a.usdc.answer = b.usdc.answer = () => Promise.reject(new RpcError("down"));
    h.clock.now = start + 23 * HOUR;
    await a.chain.state();
    const saved = await copy(a.chain);

    b.chain.seed(saved);
    const s = await b.chain.state(false);
    assertEquals([s.tokens.USDC.ok, s.tokens.USDC.unread], [true, true]);
    assertEquals(s.tokens.USDC.readAt, start + 600, "the later answer is the one kept");
    assertEquals(
      s.detail,
      `${
        n - 1
      }/${n} tokens verified on-chain, 1 kept from an earlier check (the RPC gave no answer)`,
    );
    assertFalse(await b.chain.allTokensCounted());
    // The other way round: the older check's answer doesn't clear the mark.
    a.chain.seed(read);
    const t = (await a.chain.state(false)).tokens.USDC;
    assertEquals([t.unread, t.readAt], [true, start + 600]);

    // An answer as recent as that check does.
    const c = withUsdc(h);
    await c.chain.state();
    c.chain.seed(saved);
    assertEquals((await c.chain.state(false)).tokens.USDC.unread, undefined);
    a.chain.seed(await copy(c.chain));
    h.clock.now += 1;
    await c.chain.allTokensCounted();
    a.chain.seed(await copy(c.chain));
    assertEquals((await a.chain.state(false)).tokens.USDC.unread, undefined);
  } finally {
    h.close();
  }
});

Deno.test("chain state: every token counted is what the chain says now, not what was saved", async () => {
  const h = await harness();
  try {
    const { usdc, chain } = withUsdc(h);
    await chain.state();
    // Checked a moment ago, all good; no answer now, then a wrong one.
    usdc.answer = () => Promise.reject(new RpcError("down"));
    assertFalse(await chain.allTokensCounted());
    usdc.answer = () => Promise.reject(new RpcError("reverted", { code: 3, reverted: true }));
    assertFalse(await chain.allTokensCounted());
    const failed: ChainState = JSON.parse(JSON.stringify(await chain.state(false)));
    assertEquals(ok(failed), without("USDC"));
    // Saved as failed, but it answers now.
    const other = withUsdc(h);
    other.chain.seed(failed);
    assertEquals(ok(await other.chain.state()), without("USDC"));
    assert(await other.chain.allTokensCounted());
    assertEquals(ok(await other.chain.state(false)), ALL);
  } finally {
    h.close();
  }
});

Deno.test("chain state: a check already under way doesn't answer for the tokens counted now", async () => {
  const h = await harness();
  try {
    const real = h.deps.chain.rpc;
    const last = TOKENS[Object.keys(TOKENS).at(-1)!][0].toLowerCase();
    assert(last !== TOKENS.USDC[0].toLowerCase());
    for (const fails of [false, true]) {
      let silent = false;
      let clockFails = false;
      let hold: Promise<void> | null = null;
      const reached = Promise.withResolvers<void>();
      const chain = createChain({
        now: () => {
          if (clockFails) throw new Error("the check itself fails");
          return h.clock.now;
        },
        rpc: async (method, params) => {
          const to = (params[0] as { to: string }).to.toLowerCase();
          if (silent && to === TOKENS.USDC[0].toLowerCase()) throw new RpcError("down");
          if (hold && to === last) {
            reached.resolve();
            await hold;
          }
          return await real(method, params);
        },
      });
      const gate = Promise.withResolvers<void>();
      hold = gate.promise;
      const regular = chain.state().then(() => "done", () => "failed");
      await reached.promise;
      // USDC was read; it stops answering before the question.
      silent = true;
      const asked = [chain.allTokensCounted(), chain.allTokensCounted()];
      h.script.calls.length = 0;
      hold = null;
      clockFails = fails;
      gate.resolve();
      assertEquals(await regular.finally(() => clockFails = false), fails ? "failed" : "done");
      assertEquals(await Promise.all(asked), [false, false]);
      // The held token's calls, then one read of the rest for both.
      assert(h.script.calls.length <= 2 + 2 * (ALL.length - 1), "they share the new read");
    }
  } finally {
    h.close();
  }
});
