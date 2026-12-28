/** An existing Safe as an initiative's: what is read from the chain, what is refused, and
 * the binding by an admin. */
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  ADMIN,
  deploySafe,
  type Harness,
  harness,
  j,
  PLAIN,
  proposerToken,
} from "./app-helpers.ts";
import {
  answerSafe,
  creationLogs,
  FACTORY,
  type FakeSafe,
  fakeSafe,
  type FakeSetup,
  NONE,
  ownersOf,
  PROXY_CODE,
  TO_L2_SETUP,
} from "./safe-chain.ts";
import { insertRaise, RAISE } from "./raise-fixture.ts";
import { DONOR, SAFE, SIGNERS } from "./helpers.ts";
import { readSafeFacts, SafeCheckError, safeProblem } from "../chain/safe-facts.ts";
import { predictSafeAddress } from "../chain/safe.ts";
import { toChecksum } from "../chain/address.ts";
import type { Rpc } from "../chain/rpc.ts";
import { previewLock } from "../lib/preview-lock.ts";
import { K } from "../db/keys.ts";
import { HttpError } from "../lib/errors.ts";
import { refreshLedger } from "../services/ledger.ts";
import type { Verification } from "../chain/verify.ts";

const AT = toChecksum("0x" + "5a".repeat(20));
const OTHER_AT = toChecksum("0x" + "5b".repeat(20));
const SOME = "0x" + "77".repeat(20);

const HEAD = 1000;
const rpcOf = (safe: FakeSafe): Rpc => (method, params) => {
  if (method === "eth_blockNumber") return Promise.resolve("0x" + HEAD.toString(16));
  if (method === "eth_getLogs") {
    const f = params[0] as { fromBlock: string; toBlock: string; address: string[] };
    assertEquals(f.fromBlock, f.toBlock, "one block only");
    return Promise.resolve(
      creationLogs(safe, AT).filter((l) =>
        l.blockNumber === f.fromBlock &&
        f.address.some((a) => a.toLowerCase() === l.address.toLowerCase())
      ),
    );
  }
  return Promise.resolve(answerSafe(safe, method, params));
};
const problemOf = async (version: "1.4.1" | "1.5.0", over: Partial<FakeSafe>) =>
  safeProblem(await readSafeFacts(rpcOf(fakeSafe(version, over)), AT));

Deno.test("a 4 of 7 on v1.5.0 and a 3 of 5 on v1.4.1 are accepted", async () => {
  const newest = await readSafeFacts(rpcOf(fakeSafe("1.5.0")), AT.toLowerCase());
  assertEquals([newest.address, newest.version, newest.threshold], [AT, "1.5.0", 4]);
  assertEquals(newest.owners, ownersOf(7).map(toChecksum), "the chain's order, checksummed");
  assertEquals(newest.modules, []);
  assertEquals(safeProblem(newest), null);

  const older = await readSafeFacts(rpcOf(fakeSafe("1.4.1")), AT);
  assertEquals([older.version, older.threshold, older.owners.length], ["1.4.1", 3, 5]);
  assertEquals(safeProblem(older), null);
});

Deno.test("a Safe with anything out of the ordinary is refused, and told why", async () => {
  const v5 = fakeSafe("1.5.0");
  const v4 = fakeSafe("1.4.1");
  const cases: [Partial<FakeSafe>, string][] = [
    [{ code: "0x" }, "no contract"],
    [{ code: PROXY_CODE["1.5.0"] + "00" }, "not an official Safe v1.4.1 or v1.5.0"],
    [{ singleton: SOME }, "singleton"],
    [{ handler: SOME }, "fallback handler"],
    [{ handler: "0x" + "0".repeat(40) }, "fallback handler"],
    [{ handler: v4.handler }, "different versions"],
    [{ singleton: v4.singleton }, "different versions"],
    [{ singleton: v4.singleton, handler: v4.handler }, "different versions"],
    [{ code: v4.code }, "different versions"],
    [{ modules: [SOME] }, "module"],
    [{ modules: [], next: SOME }, "module"],
    [{ modules: ownersOf(9).concat(SOME), next: SOME }, "module"],
    [{ guard: SOME }, "a transaction guard"],
    [{ moduleGuard: SOME }, "a module guard"],
    [{ owners: ownersOf(1), threshold: 1 }, "1 of 1"],
    [{ owners: ownersOf(3), threshold: 1 }, "1 of 3"],
    [{ owners: ownersOf(7), threshold: 3 }, "3 of 7"],
    [{ owners: ownersOf(4), threshold: 2 }, "2 of 4"],
  ];
  for (const [over, reason] of cases) {
    const problem = safeProblem(await readSafeFacts(rpcOf({ ...v5, ...over }), AT));
    assert(problem, `accepted: ${reason}`);
    assertStringIncludes(problem, "This Safe is refused because");
    assertStringIncludes(problem, reason);
  }
  assertEquals(await problemOf("1.5.0", { owners: ownersOf(3), threshold: 2 }), null);
});

Deno.test("a Safe that could have been tampered with at its creation is refused", async () => {
  for (const version of ["1.4.1", "1.5.0"] as const) {
    const other = version === "1.4.1" ? "1.5.0" : "1.4.1";
    const good = fakeSafe(version);
    const [setup] = good.setups;
    const later = { ...setup, tx: "0x" + "c2".repeat(32) };
    const cases: [Partial<FakeSafe>, Partial<FakeSetup>, string][] = [
      [{ nonce: 1 }, {}, "already sent transactions"],
      [{ factory: SOME }, {}, "not created by the official"],
      [{ factory: FACTORY[other] }, {}, "not created by the official"],
      [{ createdWith: SOME }, {}, "another singleton"],
      [{ createdWith: fakeSafe(other).singleton }, {}, "another singleton"],
      // Set up by another contract, the address says nothing about what was there before.
      [{}, { initiator: SOME }, "created again"],
      [{}, { initiator: FACTORY[other] }, "created again"],
      [{}, { initializer: SOME }, "extra code"],
      [{}, { initializer: TO_L2_SETUP[other] }, "extra code"],
      [{ setups: [] }, {}, "not set up once"],
      [{ setups: [later] }, {}, "not set up once"],
      [{ setups: [setup, setup] }, {}, "not set up once"],
      [{ setups: [setup, later] }, {}, "not set up once"],
      [{}, { owners: good.owners.with(0, SOME) }, "not the ones it was created with"],
      [{}, { owners: [...good.owners, SOME] }, "not the ones it was created with"],
      [{}, { threshold: 2 }, "not the ones it was created with"],
      [{}, { handler: SOME }, "not the ones it was created with"],
    ];
    for (const [over, setupOver, reason] of cases) {
      const facts = await readSafeFacts(rpcOf(fakeSafe(version, over, setupOver)), AT);
      const problem = safeProblem(facts);
      assert(problem, `accepted: ${reason}`);
      assertStringIncludes(problem, "This Safe is refused because");
      assertStringIncludes(problem, reason);
    }
    for (const initializer of [NONE, TO_L2_SETUP[version]]) {
      assertEquals(
        safeProblem(await readSafeFacts(rpcOf(fakeSafe(version, {}, { initializer })), AT)),
        null,
      );
    }
    // In whichever block it was created.
    for (const createdAt of [1, 2, 511, 999, HEAD]) {
      const facts = await readSafeFacts(rpcOf(fakeSafe(version, { createdAt })), AT);
      assertEquals(safeProblem(facts), null, `block ${createdAt}`);
    }
  }
});

Deno.test("the creation is looked for with few calls, and not for a Safe refused already", async () => {
  const count = async (over: Partial<FakeSafe>) => {
    let calls = 0;
    const rpc = rpcOf(fakeSafe("1.5.0", over));
    await readSafeFacts((m, p) => (calls++, rpc(m, p)), AT);
    return calls;
  };
  assert(await count({}) <= 10 + 1 + Math.ceil(Math.log2(HEAD)));
  assertEquals(await count({ nonce: 1 }), 10);
  assertEquals(await count({ modules: [SOME] }), 10);
});

Deno.test("every fact is read at one block, while the chain goes on", async () => {
  let head = HEAD;
  const blocks = new Set<unknown>();
  const good = rpcOf(fakeSafe("1.5.0"));
  const rpc: Rpc = (m, p) => {
    if (m === "eth_blockNumber") return Promise.resolve("0x" + (head++).toString(16));
    const block = m === "eth_getStorageAt" ? p[2] : m === "eth_getLogs" ? null : p[1];
    if (m !== "eth_getLogs" && !(m === "eth_getCode" && Number(block) < HEAD)) blocks.add(block);
    return good(m, p);
  };
  for (const creation of [true, false]) {
    head = HEAD;
    blocks.clear();
    await readSafeFacts(rpc, AT, { creation });
    assertEquals([...blocks], ["0x" + HEAD.toString(16)]);
  }
});

Deno.test("no logs where the code appeared is a failed check", async () => {
  const good = rpcOf(fakeSafe("1.5.0"));
  await assertRejects(
    () => readSafeFacts((m, p) => m === "eth_getLogs" ? Promise.resolve([]) : good(m, p), AT),
    SafeCheckError,
  );
});

Deno.test("a check that takes too long is a failed check", async () => {
  let calls = 0;
  const never: Rpc = () => (calls++, new Promise(() => {}));
  await assertRejects(() => readSafeFacts(never, AT, { timeoutMs: 5 }), SafeCheckError);
  assertEquals(calls, 1);
  const good = rpcOf(fakeSafe("1.5.0"));
  const slow: Rpc = async (m, p) => {
    calls++;
    await new Promise((r) => setTimeout(r, 4));
    return await good(m, p);
  };
  await assertRejects(() => readSafeFacts(slow, AT, { timeoutMs: 20 }), SafeCheckError);
  await new Promise((r) => setTimeout(r, 10));
  const before = calls;
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(calls, before, "nothing more is asked");
});

Deno.test("an answer that is missing or can't be read is a failed check, never a Safe", async () => {
  const good = rpcOf(fakeSafe("1.5.0"));
  const all: string[] = [];
  const keyOf = (method: string, params: unknown[]) =>
    method === "eth_call"
      ? String((params[0] as { data: string }).data).slice(0, 10)
      : method === "eth_getStorageAt"
      ? String(params[1])
      : method === "eth_getCode" && Number(params[1]) !== HEAD
      ? "past code"
      : method;
  await readSafeFacts((m, p) => (all.push(keyOf(m, p)), good(m, p)), AT);
  const asked = [...new Set(all)];
  // The code, 4 slots, 4 getters, the head, the code at past blocks, the logs.
  assertEquals(asked.length, 12);
  const answers: (() => unknown)[] = [
    () => {
      throw new Error("timeout at https://key.example/secret");
    },
    () => null,
    () => "0x1",
    () => "not hex",
  ];
  for (const key of asked) {
    // No code is an answer; for the rest it is none.
    const empty = key.endsWith("ode") ? [] : [() => "0x"];
    for (const answer of [...answers, ...empty]) {
      // The one key for which it is an answer: the chain at its first block.
      if (key === "eth_blockNumber" && answer === answers[2]) continue;
      const e = await assertRejects(
        () => readSafeFacts(async (m, p) => keyOf(m, p) === key ? answer() : await good(m, p), AT),
        SafeCheckError,
        "Couldn't check",
        `${key} ${answer}`,
      );
      assert(!e.message.includes("secret"));
    }
  }
  // A log that can't be read.
  for (const bad of [{ data: "0x" }, { topics: null }, { transactionHash: null }, { address: 1 }]) {
    await assertRejects(
      () =>
        readSafeFacts(async (m, p) => {
          const out = await good(m, p);
          return m === "eth_getLogs" ? (out as object[]).map((l) => ({ ...l, ...bad })) : out;
        }, AT),
      SafeCheckError,
    );
  }
  // A SafeSetup that doesn't say who called it.
  for (const initiator of [undefined, "0x", "0x" + "f".repeat(64), "0x" + "0".repeat(128)]) {
    await assertRejects(
      () =>
        readSafeFacts(async (m, p) => {
          const out = await good(m, p);
          if (m !== "eth_getLogs") return out;
          return (out as { address: string; topics: string[] }[]).map((l) =>
            l.address === AT ? { ...l, topics: [l.topics[0], initiator].filter(Boolean) } : l
          );
        }, AT),
      SafeCheckError,
    );
  }
  // Lists cut short, and owners no Safe can have.
  const cut: Rpc = async (m, p) => {
    const out = String(await good(m, p));
    return m === "eth_call" && out.length > 200 ? out.slice(0, -64) : out;
  };
  await assertRejects(() => readSafeFacts(cut, AT), SafeCheckError);
  const [a, b] = ownersOf(2);
  await assertRejects(
    () => readSafeFacts(rpcOf(fakeSafe("1.5.0", { owners: [a, b, a], threshold: 2 })), AT),
    SafeCheckError,
  );
});

const url = (id: string, rest = "") => `/api/admin/initiatives/${id}${rest}`;
const pending = (h: Harness, title = "A lamp study") =>
  h.db.initiatives.insert({ title, status: "pending", goalUsd: 1000, categories: ["opsec"] });
const put = (h: Harness, safe = fakeSafe("1.5.0"), at = AT) => {
  h.script.safes[at.toLowerCase()] = safe;
  return { address: at, threshold: safe.threshold, owners: safe.owners };
};
const bind = (h: Harness, token: string | undefined, id: string, json: unknown) =>
  h.req(url(id, "/safe"), { method: "POST", token, json });
const errorOf = async (r: Response) => (await j(r) as { error: string }).error;
const donation: Verification = {
  ok: true,
  found: true,
  pending: false,
  tokenSymbol: "USDC",
  tokenAddress: SOME,
  amountRaw: "1000000",
  amountUsd: 1,
  donor: DONOR,
  detail: "ok",
} as Verification;

async function withApp(run: (h: Harness, admin: string) => Promise<void>) {
  const h = await harness();
  try {
    await run(h, await h.mint(ADMIN, true));
  } finally {
    h.close();
  }
}

Deno.test("an admin reads a Safe's facts; a failed read says so and is no verdict", () =>
  withApp(async (h, admin) => {
    const { id } = await pending(h);
    put(h);
    const read = (address: string, token = admin) =>
      h.req(url(id, `/safe-facts?address=${address}`), { token });
    const ok = await j(await read(AT.toLowerCase())) as {
      facts: { address: string; version: string; threshold: number; owners: string[] };
      problem: string | null;
    };
    assertEquals([ok.facts.address, ok.facts.version, ok.facts.threshold], [AT, "1.5.0", 4]);
    assertEquals([ok.facts.owners.length, ok.problem], [7, null]);
    const none = await j(await read(OTHER_AT)) as { problem: string };
    assertStringIncludes(none.problem, "no contract");
    assertEquals((await read("0x12")).status, 400);
    assertEquals((await read(AT, await h.mint(PLAIN))).status, 403);
    assertEquals((await h.req(url(id, `/safe-facts?address=${AT}`))).status, 401);
    h.script.safes[AT.toLowerCase()].code = "nonsense";
    const down = await read(AT);
    assertEquals(down.status, 503);
    assertStringIncludes(await errorOf(down), "Couldn't check");
  }));

Deno.test("an admin binds a Safe: stored checksummed, in the chain's order, and audited", () =>
  withApp(async (h, admin) => {
    const lines: string[] = [];
    h.deps.log = (line) => void lines.push(line);
    const { id } = await pending(h);
    const seen = put(h);
    const res = await bind(h, admin, id, {
      address: AT.toLowerCase(),
      threshold: 4,
      // Another order and other capitals: the same signers.
      owners: seen.owners.toReversed().map((a) => a.toUpperCase().replace("0X", "0x")),
    });
    assertEquals(res.status, 200, await res.clone().text());
    const row = (await h.db.initiatives.get(id))!;
    assertEquals(row.safeAddress, AT);
    assertEquals(row.safe, {
      version: "1.5.0",
      threshold: 4,
      owners: ownersOf(7).map(toChecksum),
      creationVerified: true,
    });
    assertEquals((await h.db.initiatives.bySafe(AT))!.id, id);
    assertEquals((await h.db.initiatives.cards("pending"))[0].safeAddress, AT);
    const done = lines.map((l) => JSON.parse(l))
      .find((l) => l.action === "safe.bind" && l.outcome === "success");
    assertEquals(done.safe, { threshold: 4, owners: ownersOf(7).map((a) => a.toLowerCase()) });
    const page = await j(await h.req(url(id), { token: admin })) as { safe: unknown };
    assertEquals(page.safe, row.safe);
  }));

Deno.test("binding needs a recent admin sign-in and a Safe that passes, read again there", () =>
  withApp(async (h, admin) => {
    const { id } = await pending(h);
    const seen = put(h);
    assertEquals((await bind(h, undefined, id, seen)).status, 401);
    assertEquals((await bind(h, await h.mint(PLAIN), id, seen)).status, 403);
    for (
      const bad of [
        { ...seen, address: "0x12" },
        { ...seen, threshold: "4" },
        { ...seen, owners: "all" },
        { ...seen, owners: ["me"] },
        { ...seen, version: "1.5.0" },
      ]
    ) assertEquals((await bind(h, admin, id, bad)).status, 400);
    put(h, fakeSafe("1.5.0", { modules: [SOME] }));
    const refused = await bind(h, admin, id, seen);
    assertEquals(refused.status, 400);
    assertStringIncludes(await errorOf(refused), "This Safe is refused because");
    put(h, fakeSafe("1.5.0", { code: "nonsense" }));
    const down = await bind(h, admin, id, seen);
    assertEquals(down.status, 503);
    assertStringIncludes(await errorOf(down), "Couldn't check");
    assertEquals((await h.db.initiatives.get(id))!.safeAddress, "");
    put(h);
    h.clock.now += 3600;
    const stale = await bind(h, admin, id, seen);
    assertEquals(stale.status, 403);
    assertEquals((await j(stale) as { reauthenticate: boolean }).reauthenticate, true);
  }));

Deno.test("409 when the signers on-chain are no longer the ones the admin saw", () =>
  withApp(async (h, admin) => {
    const { id } = await pending(h);
    const seen = put(h);
    for (
      const over of [
        { threshold: 5 },
        { owners: ownersOf(7).with(2, SOME) },
        { owners: ownersOf(6) },
      ]
    ) {
      put(h, fakeSafe("1.5.0", over));
      const res = await bind(h, admin, id, seen);
      assertEquals(res.status, 409);
      assertStringIncludes(await errorOf(res), "changed");
    }
    assertEquals((await h.db.initiatives.get(id))!.safeAddress, "");
  }));

Deno.test("409 when another initiative has the Safe, linked, deployed or not in the index", () =>
  withApp(async (h, admin) => {
    const [a, b] = [await pending(h, "First"), await pending(h, "Second")];
    const seen = put(h);
    assertEquals((await bind(h, admin, a.id, seen)).status, 200);
    const taken = await bind(h, admin, b.id, seen);
    assertEquals(taken.status, 409);
    assertStringIncludes(await errorOf(taken), a.slug);
    // A row from before the index.
    await h.kv.delete(K.initiativeBySafe(AT));
    assertEquals((await bind(h, admin, b.id, seen)).status, 409);
    // One the site deployed, for an archived initiative.
    const deployed = await deploySafe(h, admin, b.id);
    await h.db.initiatives.update(b.id, { status: "archived" });
    const c = await pending(h, "Third");
    assertEquals((await bind(h, admin, c.id, put(h, fakeSafe("1.4.1"), deployed))).status, 409);
    assertEquals((await h.db.initiatives.get(c.id))!.safeAddress, "");
  }));

Deno.test("two admins at once: one Safe goes to one initiative, and one initiative gets one", () =>
  withApp(async (h, admin) => {
    const [a, b] = [await pending(h, "First"), await pending(h, "Second")];
    const seen = put(h);
    const both = await Promise.all([a, b].map((x) => bind(h, admin, x.id, seen)));
    assertEquals(both.map((r) => r.status).toSorted(), [200, 409]);
    const rows = await Promise.all([a, b].map((x) => h.db.initiatives.get(x.id)));
    assertEquals(rows.filter((r) => r!.safeAddress === AT).length, 1);
  }));

Deno.test("409 once approved or with a recorded donation", () =>
  withApp(async (h, admin) => {
    const seen = put(h);
    const done = await h.db.initiatives.insert({
      title: "Approved",
      status: "approved",
      safeAddress: OTHER_AT,
    });
    assertEquals((await bind(h, admin, done.id, seen)).status, 409);
    const { id } = await pending(h);
    await h.db.donations.record(id, "0x" + "ab".repeat(32), donation);
    const paid = await bind(h, admin, id, seen);
    assertEquals(paid.status, 409);
    assertStringIncludes(await errorOf(paid), "donation");
    assertEquals((await h.db.initiatives.get(id))!.safeAddress, "");
  }));

Deno.test("an approval or a donation while the Safe is being read stops the binding", () =>
  withApp(async (h) => {
    const safe = { version: "1.5.0", threshold: 4, owners: ownersOf(7), creationVerified: true };
    for (const race of ["approve", "donate"] as const) {
      const { id } = await pending(h, race);
      const atomic = h.db.kv.atomic.bind(h.db.kv);
      let raced = false;
      h.db.kv.atomic = () => {
        const op = atomic();
        if (raced) return op;
        raced = true;
        const commit = op.commit.bind(op);
        op.commit = async () => {
          if (race === "approve") await h.db.initiatives.update(id, { status: "approved" });
          else await h.db.donations.record(id, "0x" + "cd".repeat(32), donation);
          return await commit();
        };
        return op;
      };
      await assertRejects(() => h.db.initiatives.bindSafe(id, AT, safe), Error);
      h.db.kv.atomic = atomic;
      assert(raced);
      assertEquals((await h.db.initiatives.get(id))!.safeAddress, "");
      assertEquals(await h.db.initiatives.bySafe(AT), null);
    }
  }));

Deno.test("a sync that started before another Safe was bound writes nothing of the old one", () =>
  withApp(async (h) => {
    const safe = { version: "1.5.0", threshold: 4, owners: ownersOf(7), creationVerified: true };
    const tx = "0x" + "cd".repeat(32);
    const { id } = await pending(h);
    const before = await h.db.initiatives.bindSafe(id, OTHER_AT, safe);
    const after = await h.db.initiatives.bindSafe(id, AT, safe);
    const save = () => h.db.donations.record(id, tx, donation, "tx", before.safeAddress);
    assertEquals((await assertRejects(save, HttpError)).status, 409);
    assertEquals(await h.db.donations.list(id, false), []);
    assertEquals(await refreshLedger(h.deps, before, true), null);
    assertEquals(await h.db.meta.safeSync(id), null);
    // Nor does one that the binding overtakes.
    const atomic = h.db.kv.atomic.bind(h.db.kv);
    for (const write of ["donation", "cursor"] as const) {
      const old = write === "donation" ? after.safeAddress : OTHER_AT;
      const next = write === "donation" ? OTHER_AT : AT;
      let raced = false;
      h.db.kv.atomic = () => {
        const op = atomic();
        if (raced) return op;
        raced = true;
        const commit = op.commit.bind(op);
        op.commit = async () => {
          await h.db.initiatives.bindSafe(id, next, safe);
          return await commit();
        };
        return op;
      };
      if (write === "donation") {
        await assertRejects(
          () => h.db.donations.record(id, tx, donation, "tx", old),
          HttpError,
        );
      } else {
        await refreshLedger(h.deps, { ...after, safeAddress: old }, true);
      }
      h.db.kv.atomic = atomic;
      assert(raced);
      assertEquals(await h.db.donations.list(id, false), []);
      assertEquals(await h.db.meta.safeSync(id), null);
    }
    // The Safe it has now, in any case: written.
    await h.db.donations.record(id, tx, donation, "tx", AT.toLowerCase());
    assertEquals((await h.db.donations.list(id)).length, 1);
  }));

Deno.test("a pending initiative's Safe can be replaced: the old one is free again", () =>
  withApp(async (h, admin) => {
    const [a, b] = [await pending(h, "First"), await pending(h, "Second")];
    const deployed = await deploySafe(h, admin, a.id);
    await h.db.meta.setSafeSync(a.id, {
      at: 1,
      lastTxHash: "",
      ok: true,
      error: "",
      backfilled: true,
      resumeUrl: "",
    });
    assertEquals((await bind(h, admin, a.id, put(h))).status, 200);
    assertEquals(await h.db.initiatives.bySafe(deployed), null);
    // How far the old Safe was read says nothing about the new one.
    assertEquals(await h.db.meta.safeSync(a.id), null);
    assertEquals(
      (await bind(h, admin, a.id, put(h, fakeSafe("1.4.1"), OTHER_AT))).status,
      200,
    );
    assertEquals((await bind(h, admin, b.id, put(h))).status, 200);
    // The same one again, while it is still unused.
    assertEquals((await bind(h, admin, b.id, put(h))).status, 200);
    assertEquals((await h.db.initiatives.bySafe(AT))!.id, b.id);
  }));

Deno.test("a bound Safe is never deployed over; a row without one still deploys", () =>
  withApp(async (h, admin) => {
    const [a, b] = [await pending(h, "First"), await pending(h, "Second")];
    assertEquals((await bind(h, admin, a.id, put(h))).status, 200);
    const params = await j(await h.req(url(a.id, "/safe-deploy-params"), { token: admin })) as {
      enabled: boolean;
      reason: string;
    };
    assertEquals(params.enabled, false);
    assertStringIncludes(params.reason, "existing Safe");
    const confirm = await h.req(url(a.id, "/safe-confirm"), {
      method: "POST",
      token: admin,
      json: {},
    });
    assertEquals(confirm.status, 409);
    assertEquals((await h.db.initiatives.get(a.id))!.safeAddress, AT);

    const deployed = await deploySafe(h, admin, b.id);
    assertEquals(deployed, predictSafeAddress(SIGNERS, b.safeDeploymentKey!));
    const row = (await h.db.initiatives.get(b.id))!;
    assertEquals([row.safeAddress, row.safe], [deployed, undefined]);
  }));

Deno.test("a deploy confirmed while another admin binds an existing Safe changes nothing", () =>
  withApp(async (h, admin) => {
    const row = await pending(h);
    const predicted = predictSafeAddress(SIGNERS, row.safeDeploymentKey!);
    h.script.code[predicted.toLowerCase()] = "0x6080";
    const verify = h.deps.chain.verifySafe;
    h.deps.chain.verifySafe = async (...args) => {
      await h.db.initiatives.bindSafe(row.id, AT, {
        version: "1.5.0",
        threshold: 4,
        owners: ownersOf(7),
        creationVerified: true,
      });
      return await verify(...args);
    };
    const res = await h.req(url(row.id, "/safe-confirm"), {
      method: "POST",
      token: admin,
      json: {},
    });
    assertEquals(res.status, 409);
    assertEquals((await h.db.initiatives.get(row.id))!.safeAddress, AT);
  }));

Deno.test("a raise is approved with a Safe bound this way, and takes donations at it", () =>
  withApp(async (h, admin) => {
    const { id } = await insertRaise(h);
    const approve = () =>
      h.req(url(id, "/status"), { method: "POST", token: admin, json: { action: "approve" } });
    const early = await approve();
    assertEquals(early.status, 409);
    assertStringIncludes(await errorOf(early), "Confirm the Safe first");
    assertEquals((await bind(h, admin, id, put(h))).status, 200);
    const res = await approve();
    assertEquals(res.status, 200, await res.clone().text());
    const page = await j(await h.req("/api/initiatives/example-raise?refresh=1")) as {
      donationsEnabled: boolean;
      initiative: Record<string, unknown>;
    };
    assertEquals([page.donationsEnabled, page.initiative.safeAddress], [true, AT]);
    assert(!("safe" in page.initiative));
  }));

Deno.test("a Safe that has sent a transaction can't be bound, but one bound before is approved", () =>
  withApp(async (h, admin) => {
    const [a, b] = [await pending(h, "First"), await pending(h, "Second")];
    const used = await bind(h, admin, a.id, put(h, fakeSafe("1.5.0", { nonce: 1 })));
    assertEquals(used.status, 400);
    assertStringIncludes(await errorOf(used), "already sent transactions");

    assertEquals((await bind(h, admin, a.id, put(h))).status, 200);
    put(h, fakeSafe("1.5.0", { nonce: 3 }));
    h.script.calls.length = 0;
    // Its card asks about the Safe it has, not whether it could be bound now.
    const card = await j(await h.req(url(a.id, "/safe-facts"), { token: admin }));
    assertEquals(card.problem, null);
    assertEquals((await setStatus(h, admin, a.id, "approve")).status, 200);
    assert(!h.script.calls.includes("eth_getLogs"), "its creation is not looked for again");
    assertEquals((await h.req(url(b.id, "/safe-facts"), { token: admin })).status, 400);
  }));

Deno.test("a stored Safe whose creation was never verified is not approved", () =>
  withApp(async (h, admin) => {
    const { id } = await pending(h);
    put(h);
    await h.db.initiatives.bindSafe(id, AT, {
      version: "1.5.0",
      threshold: 4,
      owners: ownersOf(7),
      creationVerified: false,
    });
    const res = await setStatus(h, admin, id, "approve");
    assertEquals(res.status, 409);
    assertStringIncludes(await errorOf(res), "Confirm");
  }));

Deno.test("a Safe with a doubtful creation is not bound; without an archive node it isn't checked", () =>
  withApp(async (h, admin) => {
    const { id } = await pending(h);
    const refused = await bind(
      h,
      admin,
      id,
      put(h, fakeSafe("1.5.0", {}, { initializer: SOME })),
    );
    assertEquals(refused.status, 400);
    assertStringIncludes(await errorOf(refused), "extra code");
    const seen = put(h);
    const rpc = h.deps.chain.safeFacts;
    h.deps.chain.safeFacts = (address, opts) =>
      readSafeFacts(
        (m, p) => {
          if (m === "eth_getCode" && Number(p[1]) !== HEAD) throw new Error("missing trie node");
          return rpcOf(fakeSafe("1.5.0"))(m, p);
        },
        address,
        opts,
      );
    assertEquals((await bind(h, admin, id, seen)).status, 503);
    h.deps.chain.safeFacts = rpc;
    assertEquals((await h.db.initiatives.get(id))!.safeAddress, "");
    assertEquals((await bind(h, admin, id, seen)).status, 200);
  }));

const setStatus = (h: Harness, admin: string, id: string, action: string) =>
  h.req(url(id, "/status"), { method: "POST", token: admin, json: { action } });

/** What stops an approval: the Safe on the chain now, the status and a part of the reason. */
const NO_LONGER_GOOD: [Partial<FakeSafe>, number, string][] = [
  [{ modules: [SOME] }, 409, "module"],
  [{ guard: SOME }, 409, "guard"],
  [{ code: "0x" }, 409, "no contract"],
  [{ threshold: 5 }, 409, "signers"],
  [{ owners: ownersOf(7).with(2, SOME) }, 409, "signers"],
  [{ owners: ownersOf(6) }, 409, "signers"],
  [{ code: "nonsense" }, 503, "Couldn't check"],
];

Deno.test("approving reads a bound Safe again: refused when it fails, changed or can't be read", () =>
  withApp(async (h, admin) => {
    const { id } = await pending(h);
    assertEquals((await bind(h, admin, id, put(h))).status, 200);
    for (const [over, status, reason] of NO_LONGER_GOOD) {
      put(h, fakeSafe("1.5.0", over));
      const res = await setStatus(h, admin, id, "approve");
      assertEquals(res.status, status, reason);
      assertStringIncludes(await errorOf(res), reason);
      assertEquals((await h.db.initiatives.get(id))!.status, "pending");
    }
    // The same signers in another order.
    put(h, fakeSafe("1.5.0", { owners: ownersOf(7).toReversed() }));
    assertEquals((await setStatus(h, admin, id, "approve")).status, 200);

    // Back from the archive is an approval too; leaving the board asks nothing.
    put(h, fakeSafe("1.5.0", { threshold: 5 }));
    assertEquals((await setStatus(h, admin, id, "archive")).status, 200);
    assertEquals((await setStatus(h, admin, id, "unarchive")).status, 409);
    assertEquals((await h.db.initiatives.get(id))!.status, "archived");
    put(h);
    assertEquals((await setStatus(h, admin, id, "unarchive")).status, 200);
  }));

const restore = (h: Harness, admin: string, id: string, signers: unknown) =>
  h.req(url(id, "/status"), {
    method: "POST",
    token: admin,
    json: { action: "unarchive", signers },
  });

/** An initiative approved with the Safe at AT, then archived. */
async function archivedWithSafe(h: Harness, admin: string) {
  const { id } = await pending(h);
  assertEquals((await bind(h, admin, id, put(h))).status, 200);
  assertEquals((await setStatus(h, admin, id, "approve")).status, 200);
  assertEquals((await setStatus(h, admin, id, "archive")).status, 200);
  return id;
}

Deno.test("back from the archive: an admin confirms the signers its Safe has now, and they are kept", () =>
  withApp(async (h, admin) => {
    const id = await archivedWithSafe(h, admin);
    const before = (await h.db.initiatives.get(id))!;
    put(h, fakeSafe("1.5.0", { owners: ownersOf(7).with(2, SOME), threshold: 5, nonce: 4 }));

    // Without a confirmation it stays, and the answer says what the Safe is now.
    const refused = await setStatus(h, admin, id, "unarchive");
    assertEquals(refused.status, 409);
    const { error, safe } = await j(refused) as {
      error: string;
      safe: { version: string; threshold: number; owners: string[] };
    };
    assertStringIncludes(error, "signers");
    const now = {
      version: "1.5.0",
      threshold: 5,
      owners: ownersOf(7).with(2, SOME).map(toChecksum),
    };
    assertEquals(safe, now);
    assertEquals((await h.db.initiatives.get(id))!, before);

    // Other signers than the Safe has: nothing changes, and the answer has the right ones.
    for (
      const wrong of [
        { threshold: 4, owners: now.owners },
        { threshold: 5, owners: ownersOf(7) },
        { threshold: 5, owners: now.owners.slice(1) },
      ]
    ) {
      const res = await restore(h, admin, id, wrong);
      assertEquals(res.status, 409);
      assertEquals((await j(res)).safe, now);
      assertEquals((await h.db.initiatives.get(id))!, before);
    }

    const { threshold, owners } = safe;
    const lines: string[] = [];
    h.deps.log = (line) => void lines.push(line);
    const logged = () =>
      lines.map((l) => JSON.parse(l)).filter((l) => l.action === "initiative.status");
    assertEquals((await restore(h, admin, id, { threshold: 4, owners })).status, 409);
    assert(logged().length > 0 && logged().every((l) => !("safe" in l)), "nothing was confirmed");
    lines.length = 0;
    assertEquals((await restore(h, admin, id, { threshold, owners })).status, 200);
    const done = logged().find((l) => l.outcome === "success");
    assertEquals([done.detail, done.safe], ["unarchive", {
      threshold: 5,
      owners: owners.map((a) => a.toLowerCase()),
    }]);
    const after = (await h.db.initiatives.get(id))!;
    assertEquals([after.status, after.safeAddress], ["approved", AT]);
    assertEquals(after.safe, { ...now, version: "1.5.0", creationVerified: true });
    assertEquals((await h.db.initiatives.bySafe(AT))!.id, id);
    // They are its signers from now on.
    assertEquals((await setStatus(h, admin, id, "archive")).status, 200);
    lines.length = 0;
    assertEquals((await setStatus(h, admin, id, "unarchive")).status, 200);
    assert(logged().length > 0 && logged().every((l) => !("safe" in l)), "the same signers");
  }));

Deno.test("a confirmation never brings back a Safe that is refused, unread or changed meanwhile", () =>
  withApp(async (h, admin) => {
    const id = await archivedWithSafe(h, admin);
    const signers = { threshold: 5, owners: ownersOf(7) };
    for (
      const [over, status] of [
        [{ threshold: 5, modules: [SOME] }, 409],
        [{ threshold: 5, guard: SOME }, 409],
        [{ threshold: 5, code: "0x" }, 409],
        [{ threshold: 5, code: "nonsense" }, 503],
      ] as [Partial<FakeSafe>, number][]
    ) {
      put(h, fakeSafe("1.5.0", over));
      const res = await restore(h, admin, id, signers);
      assertEquals(res.status, status);
      assert(!("safe" in await j(res)), "nothing to confirm");
    }
    put(h, fakeSafe("1.5.0", { threshold: 5 }));
    for (
      const bad of [
        "yes",
        null,
        { threshold: "5", owners: ownersOf(7) },
        { threshold: 5, owners: ["me"] },
        { ...signers, address: OTHER_AT },
      ]
    ) assertEquals((await restore(h, admin, id, bad)).status, 400, JSON.stringify(bad));
    // The row changed while the Safe was read.
    const read = h.deps.chain.safeFacts;
    h.deps.chain.safeFacts = async (...args) => {
      const facts = await read(...args);
      const row = (await h.db.initiatives.get(id))!;
      await h.kv.set(K.initiative(id), { ...row, safe: { ...row.safe!, threshold: 6 } });
      return facts;
    };
    assertEquals((await restore(h, admin, id, signers)).status, 409);
    h.deps.chain.safeFacts = read;
    assertEquals((await h.db.initiatives.get(id))!.status, "archived");
  }));

Deno.test("signers are confirmed only for an approved initiative on its way back, one at a time", () =>
  withApp(async (h, admin) => {
    const signers = { threshold: 5, owners: ownersOf(7) };
    const first = await pending(h, "Never approved");
    assertEquals((await bind(h, admin, first.id, put(h))).status, 200);
    put(h, fakeSafe("1.5.0", { threshold: 5 }));
    const approve = await h.req(url(first.id, "/status"), {
      method: "POST",
      token: admin,
      json: { action: "approve", signers },
    });
    assertEquals(approve.status, 400);
    // Nor by another way in: still pending, or archived before anyone approved it.
    for (const status of ["pending", "archived"] as const) {
      await h.db.initiatives.update(first.id, { status });
      const res = await restore(h, admin, first.id, signers);
      assertEquals(res.status, 409);
      assert(!("safe" in await j(res)));
      assertEquals((await h.db.initiatives.get(first.id))!.status, status);
    }

    await h.db.initiatives.update(first.id, { approvedAt: h.clock.now });
    const bulk = (json: Record<string, unknown>) =>
      h.req("/api/admin/initiatives/bulk", {
        method: "POST",
        token: admin,
        json: { action: "unarchive", ids: [first.id], ...json },
      });
    const res = await j(await bulk({})) as { done: number; failed: { error: string }[] };
    assertEquals(res.done, 0);
    assertStringIncludes(res.failed[0].error, "signers");
    assertEquals((await bulk({ signers })).status, 400);
    assertEquals((await h.db.initiatives.get(first.id))!.status, "archived");
  }));

Deno.test("a bulk approval reads every bound Safe again, and approves none if one fails", () =>
  withApp(async (h, admin) => {
    const [a, b] = [await pending(h, "First"), await pending(h, "Second")];
    assertEquals((await bind(h, admin, a.id, put(h))).status, 200);
    const other = put(h, fakeSafe("1.4.1"), OTHER_AT);
    assertEquals((await bind(h, admin, b.id, other)).status, 200);
    const bulk = async () =>
      await j(
        await h.req("/api/admin/initiatives/bulk", {
          method: "POST",
          token: admin,
          json: { action: "approve", ids: [a.id, b.id] },
        }),
      ) as { done: number; failed: { id: string; error: string }[] };
    const statuses = () =>
      Promise.all([a, b].map(async (x) => (await h.db.initiatives.get(x.id))!.status));
    for (const [over, , reason] of NO_LONGER_GOOD) {
      put(h, fakeSafe("1.5.0", over));
      const res = await bulk();
      assertEquals(res.done, 0);
      assertStringIncludes(res.failed.find((f) => f.id === a.id)!.error, reason);
      assertEquals(await statuses(), ["pending", "pending"]);
    }
    put(h);
    assertEquals((await bulk()).done, 2);
    assertEquals(await statuses(), ["approved", "approved"]);
  }));

Deno.test("another Safe bound while the approval reads the first is not approved unread", () =>
  withApp(async (h, admin) => {
    const { id } = await pending(h);
    assertEquals((await bind(h, admin, id, put(h))).status, 200);
    const read = h.deps.chain.safeFacts;
    h.deps.chain.safeFacts = async (address) => {
      const facts = await read(address);
      await h.db.initiatives.bindSafe(id, OTHER_AT, {
        version: "1.5.0",
        threshold: 4,
        owners: ownersOf(7),
        creationVerified: true,
      });
      return facts;
    };
    const res = await setStatus(h, admin, id, "approve");
    assertEquals(res.status, 409);
    assertEquals((await h.db.initiatives.get(id))!.status, "pending");
  }));

Deno.test("a raise that names a Safe never deploys one; a raise without, and the rest, still do", () =>
  withApp(async (h, admin) => {
    const { id } = await insertRaise(h);
    const plain = await h.db.initiatives.insert({
      title: "Another raise",
      type: "raise",
      status: "pending",
      categories: ["opsec"],
      goalUsd: 9_000_000,
      raise: { ...RAISE, proposedSafe: "" },
    });
    const grant = await pending(h);
    const params = async (x: string) =>
      await j(await h.req(url(x, "/safe-deploy-params"), { token: admin })) as {
        enabled: boolean;
        reason?: string;
      };
    const named = await params(id);
    assertEquals(named.enabled, false);
    assertStringIncludes(named.reason!, "Confirm the Safe first");
    const confirm = await h.req(url(id, "/safe-confirm"), {
      method: "POST",
      token: admin,
      json: {},
    });
    assertEquals(confirm.status, 409);
    for (const x of [plain.id, grant.id]) {
      assertEquals((await params(x)).enabled, true);
      assertEquals((await setStatus(h, admin, x, "approve")).status, 400);
      await deploySafe(h, admin, x);
      assertEquals((await setStatus(h, admin, x, "approve")).status, 200);
    }
    const bulk = await j(
      await h.req("/api/admin/initiatives/bulk", {
        method: "POST",
        token: admin,
        json: { action: "approve", ids: [id] },
      }),
    ) as { failed: { error: string }[] };
    assertStringIncludes(bulk.failed[0].error, "Confirm the Safe first");

    // The dashboard knows it waits for its Safe, not which one is proposed.
    const todo = async () => {
      const text = await (await h.req("/api/admin/todo", { token: admin })).text();
      assert(!text.includes(SAFE));
      return JSON.parse(text).submissions as { id: string; needsSafe?: boolean }[];
    };
    assertEquals((await todo()).map((x) => [x.id, x.needsSafe]), [[id, true]]);
    assertEquals((await bind(h, admin, id, put(h))).status, 200);
    assertEquals((await todo()).map((x) => [x.id, x.needsSafe]), [[id, undefined]]);
  }));

Deno.test("only an admin gets the Safe a raise's file proposes, and it binds nothing", () =>
  withApp(async (h, admin) => {
    const PROPOSER = "0x5555555555555555555555555555555555555555";
    const PASSWORD = "a lamp for every harbour";
    const { id } = await insertRaise(h, { proposer: PROPOSER });
    const page = await j(await h.req(url(id), { token: admin })) as {
      proposedSafe: string;
      safe: unknown;
      initiative: { safeAddress: string };
    };
    assertEquals([page.proposedSafe, page.safe], [RAISE.proposedSafe, null]);
    assertEquals(page.initiative.safeAddress, "");

    await previewLock(h.deps).set(id, PASSWORD);
    const PAGE = "/api/initiatives/example-raise";
    const unlocked = await h.req(`${PAGE}/unlock`, {
      method: "POST",
      json: { password: PASSWORD },
    });
    const cookie = unlocked.headers.get("Set-Cookie")!.split(";")[0];
    const readers = [{ headers: { cookie } }, { token: await proposerToken(h, PROPOSER) }, {}];
    for (const [i, reader] of readers.entries()) {
      for (const path of [PAGE, `${PAGE}/revisions/1`, url(id), url(id, "/safe-facts")]) {
        const res = await h.req(path, reader);
        const text = (await res.text()).toLowerCase();
        const open = i < 2 && path.startsWith(PAGE);
        assertEquals(res.status === 200, open, `${i} ${path}`);
        assert(!text.includes("proposedsafe") && !text.includes(SAFE.toLowerCase()), path);
      }
    }
  }));
