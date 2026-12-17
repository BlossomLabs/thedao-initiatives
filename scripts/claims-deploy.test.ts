import { assert, assertEquals, assertThrows } from "@std/assert";
import { type Call, deployScript, evmlPath, safeScript, walletScript } from "./claims-evml.ts";
import { cidOf } from "../api/lib/ipfs.ts";
import { pinnedSource, solcSettings } from "./claims-source.ts";

const SAFE = "0x558f33FeE0B02F1799B2EC7ba4A414b587A8271c";
const CLAIMS = "0x1111111111111111111111111111111111111111";
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";

const CALLS: Call[] = [
  { to: WETH, sig: "deposit()", args: [], value: 91854050000000000n },
  { to: WETH, sig: "approve(address,uint256)", args: [CLAIMS, "91854050000000000"] },
];

/** The lines of a script that run calls, trimmed. */
const execs = (script: string) =>
  script.split("\n").map((l) => l.trim()).filter((l) => l.includes("exec "));

Deno.test("safeScript runs the same calls in the rehearsal and the proposal", () => {
  const script = safeScript({
    safe: SAFE,
    calls: CALLS,
    checks: [
      `@bool(@get(${WETH} "allowance(address,address)(uint256)" ${SAFE} ${CLAIMS}) == 91854050000000000)`,
    ],
    origin: "DonorClaims: approve rekt",
  });
  const lines = execs(script);
  assertEquals(lines.length, 4);
  assertEquals(lines.slice(0, 2), lines.slice(2));
  assert(lines.every((l) => l.startsWith("exec ")));
  assertEquals(lines[0], `exec ${WETH} "deposit()" --value 91854050000000000`);
  assert(script.includes(`sim:fork --as ${SAFE} (`));
  assert(script.includes(`sim:expect @bool(@get(`));
  assert(script.includes(`safe:propose ${SAFE} (`));
  assert(script.includes(`) --origin "DonorClaims: approve rekt"`));
  // The rehearsal comes before the proposal.
  assert(script.indexOf("sim:fork") < script.lastIndexOf("safe:propose"));
});

Deno.test("safeScript writes arrays and strings the EVML way", () => {
  const script = safeScript({
    safe: SAFE,
    calls: [{
      to: CLAIMS,
      sig: "adminClaim(uint256,uint256,address,uint256,bytes32[],address)",
      args: ["0", "1", SAFE, "5", ["0xaa", "0xbb"], "0x0000000000000000000000000000000000000000"],
    }, {
      to: CLAIMS,
      sig: "addTree(address,address,bytes32,string)",
      args: [SAFE, WETH, "0xcc", { text: "a-slug" }],
    }],
    checks: [],
    origin: "x",
  });
  assert(script.includes(`5 [0xaa 0xbb] 0x0000000000000000000000000000000000000000`));
  assert(script.includes(`0xcc "a-slug"`));
});

Deno.test("safeScript refuses a double quote inside a string argument", () => {
  assertThrows(
    () =>
      safeScript({
        safe: SAFE,
        calls: [{ to: CLAIMS, sig: "f(string)", args: [{ text: 'a"b' }] }],
        checks: [],
        origin: "x",
      }),
    Error,
    "quote",
  );
});

const DEPLOY = {
  cid: "bafkreiexample",
  solc: { version: "0.8.28", runs: 200, evm: "cancun", viaIr: true },
  admin: "0x000000000000000000000000000000000000000A",
  pausers: [
    "0x000000000000000000000000000000000000000b",
    "0x000000000000000000000000000000000000000C",
  ],
  sweepRecipient: "0x000000000000000000000000000000000000000d",
  deadline: 1_817_078_400n,
};

Deno.test("deployScript uses the configured roles, sweep recipient and deadline in both deployments", () => {
  const script = deployScript(DEPLOY);
  const ctor =
    `--constructor "constructor(address,address[],address,uint64)" --constructor-args [${DEPLOY.admin} [${
      DEPLOY.pausers[0]
    } ${DEPLOY.pausers[1]}] ${DEPLOY.sweepRecipient} ${DEPLOY.deadline}]`;
  // Deployed and verified, on the fork and for real.
  assertEquals(script.split(ctor).length - 1, 4);
  assertEquals(script.split("contracts:verify $claims").length - 1, 2);
  // Compiled once: what is verified is what was deployed.
  assert(script.includes(
    `set $build @contracts:solidity("ipfs://${DEPLOY.cid}" version:0.8.28 runs:200 ` +
      "evm:cancun via-ir:true contract:DonorClaims)\n",
  ));
  assertEquals(script.split("contracts:deploy $claims $build ").length - 1, 2);
  assertEquals(script.split("--source $build ").length - 1, 2);
  assert(script.includes(`hasRole(bytes32,address)(bool)`));
  assert(script.includes(`"deadline()(uint64)") == ${DEPLOY.deadline})`));
  assert(script.includes(`"sweepRecipient()(address)") == ${DEPLOY.sweepRecipient})`));
  assert(script.indexOf("sim:fork") < script.lastIndexOf("contracts:deploy"));
  // Each holder is checked, and the deploying wallet holds neither role.
  for (const who of [DEPLOY.admin, ...DEPLOY.pausers]) {
    assert(script.includes(` ${who}) == true)`), who);
  }
  assertEquals(script.split(` @me) == false)`).length - 1, 2);
});

Deno.test("pinnedSource pins every import, and refuses one it cannot", () => {
  const src = 'import {A} from "@openzeppelin/contracts/a/A.sol";\ncontract C {}\n';
  assertEquals(
    pinnedSource(src, "5.7.0"),
    'import {A} from "@openzeppelin/contracts@5.7.0/a/A.sol";\ncontract C {}\n',
  );
  assertThrows(() => pinnedSource(src, "^5.7.0"), Error, "not pinned");
  assertThrows(() => pinnedSource('import {B} from "./B.sol";\n', "5.7.0"), Error, "not pinned");
});

Deno.test("cidOf gives the CID IPFS gives a small file", async () => {
  // `printf 'hello world' | ipfs add --cid-version=1 --raw-leaves -Q`
  assertEquals(
    await cidOf("hello world"),
    "bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e",
  );
});

Deno.test("the committed deploy script compiles the contract as it is now", async () => {
  const scripts = [...Deno.readDirSync("vote/claims/evml")].map((e) => e.name)
    .filter((n) => n.endsWith("-deploy.evml")).sort();
  const script = Deno.readTextFileSync(`vote/claims/evml/${scripts.at(-1)}`);
  assert(
    script.includes(`"ipfs://${await cidOf(pinnedSource())}"`),
    "DonorClaims.sol changed: write the script again with --deploy",
  );
  const { version, runs, evm, viaIr } = solcSettings();
  assert(script.includes(`version:${version} runs:${runs} evm:${evm} via-ir:${viaIr} `));
});

Deno.test("evmlPath names the date, step and slug", () => {
  assertEquals(
    evmlPath("approve", "thatsrekt-evm-exploit-alerts-for-the-public-good", "2026-12-10"),
    "vote/claims/evml/2026-12-10-approve-thatsrekt-evm-exploit-alerts-for-the-public-good.evml",
  );
  assertEquals(
    evmlPath("deploy", undefined, "2026-12-10"),
    "vote/claims/evml/2026-12-10-deploy.evml",
  );
});

Deno.test("rolesFromGrants wants exactly one holder per role, and no other grant", async () => {
  const { rolesFromGrants } = await import("./claims-deploy.ts");
  const { ROLES } = await import("./claims-evml.ts");
  const grants = [
    { role: ROLES.admin, account: DEPLOY.admin },
    { role: ROLES.pauser, account: DEPLOY.pausers[0] },
    { role: ROLES.pauser, account: DEPLOY.pausers[1] },
  ];
  assertEquals(rolesFromGrants(grants), {
    admin: "0x000000000000000000000000000000000000000A",
    pausers: [
      "0x000000000000000000000000000000000000000b",
      "0x000000000000000000000000000000000000000C",
    ],
  });
  assertThrows(() => rolesFromGrants(grants.slice(1)), Error, "admin role granted 0 times");
  assertThrows(
    () => rolesFromGrants([...grants, { role: ROLES.admin, account: DEPLOY.pausers[0] }]),
    Error,
    "admin role granted 2 times",
  );
  assertThrows(() => rolesFromGrants(grants.slice(0, 1)), Error, "no pauser");
  assertThrows(
    () => rolesFromGrants([...grants, { role: "0x" + "77".repeat(32), account: DEPLOY.admin }]),
    Error,
    "unknown role",
  );
});

// --- trees on-chain: add, approve, status ---

import { sealTree, type TreeFile } from "./claim-trees.ts";

const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const SLUG = "thatsrekt-evm-exploit-alerts-for-the-public-good";

function tree(
  symbol: string,
  token: string,
  amounts: string[],
  wrapWei = "0",
  id: number | null = null,
): TreeFile {
  return sealTree({
    slug: SLUG,
    safe: SAFE,
    token,
    symbol,
    id,
    wrapWei,
    leaves: amounts.map((amount, index) => ({
      index,
      account: `0x${(index + 1).toString(16).padStart(40, "0")}` as `0x${string}`,
      amount,
      proof: [],
      donations: [],
      note: "",
    })),
  });
}

Deno.test("addCalls adds each tree with its slug as the label", async () => {
  const { addCalls } = await import("./claims-deploy.ts");
  const t = tree("USDC", USDC, ["287000000"]);
  const calls = addCalls(CLAIMS, [t]);
  assertEquals(calls, [{
    to: CLAIMS,
    sig: "addTree(address,address,bytes32,string)",
    args: [SAFE, USDC, t.root, { text: SLUG }],
  }]);
});

Deno.test("addCalls refuses a tree whose root does not follow from its leaves", async () => {
  const { addCalls } = await import("./claims-deploy.ts");
  const t = { ...tree("USDC", USDC, ["287000000"]), root: "0x" + "ab".repeat(32) };
  assertThrows(() => addCalls(CLAIMS, [t]), Error, "root");
});

Deno.test("registration and approvals reject two trees for the same Safe and token", async () => {
  const { addCalls, approveCalls } = await import("./claims-deploy.ts");
  const t = tree("USDC", USDC, ["100"]);
  const trees = [t, { ...t, slug: "another-initiative" }];
  assertThrows(() => addCalls(CLAIMS, trees), Error, "multiple trees");
  assertThrows(
    () =>
      approveCalls({
        donorClaims: CLAIMS,
        trees,
        unpaid: new Map(),
        allowance: new Map(),
        wrapWei: 0n,
      }),
    Error,
    "multiple trees",
  );
});

Deno.test("sweep accepts distinct uint256 tree ids in the requested order", async () => {
  const { parseSweepIds } = await import("./claims-deploy.ts");
  assertEquals(parseSweepIds("0"), [0n]);
  assertEquals(parseSweepIds("2,0,5"), [2n, 0n, 5n]);
  for (const raw of ["", "1,", "-1", "1,01", String(1n << 256n)]) {
    assertThrows(() => parseSweepIds(raw));
  }
});

Deno.test("wrapAmount wraps only what the Safe's WETH does not already cover", async () => {
  const { wrapAmount } = await import("./claims-deploy.ts");
  // First approve: nothing wrapped yet.
  assertEquals(wrapAmount(91854050000000000n, 0n), 91854050000000000n);
  // After a donor claimed 0.09: what is left is already wrapped.
  assertEquals(wrapAmount(1854050000000000n, 1854050000000000n), 0n);
  // Some WETH there, not enough.
  assertEquals(wrapAmount(100n, 30n), 70n);
  // More WETH than owed.
  assertEquals(wrapAmount(100n, 500n), 0n);
});

Deno.test("approveChecks asks for each token's allowance and enough balance", async () => {
  const { approveChecks } = await import("./claims-deploy.ts");
  const checks = approveChecks(SAFE, CLAIMS, new Map([[USDC.toLowerCase(), 287000000n]]));
  assertEquals(checks, [
    `@bool(@get(${USDC} "allowance(address,address)(uint256)" ${SAFE} ${CLAIMS}) == 287000000)`,
    `@bool(@get(${USDC} "balanceOf(address)(uint256)" ${SAFE}) >= 287000000)`,
  ]);
});

Deno.test("addCalls refuses a tree already on-chain", async () => {
  const { addCalls } = await import("./claims-deploy.ts");
  assertThrows(() => addCalls(CLAIMS, [tree("USDC", USDC, ["1"], "0", 4)]), Error, "already");
});

Deno.test("approveCalls wraps the native ETH first, then approves each tree's total", async () => {
  const { approveCalls } = await import("./claims-deploy.ts");
  const trees = [
    tree("WETH", WETH, ["1854050000000000", "90000000000000000"], "91854050000000000"),
    tree("USDC", USDC, ["287000000"]),
  ];
  const calls = approveCalls({
    donorClaims: CLAIMS,
    trees,
    unpaid: new Map(),
    allowance: new Map(),
    wrapWei: 91854050000000000n,
  });
  assertEquals(calls.map((c) => [c.to, c.sig, c.args, c.value]), [
    [WETH, "deposit()", [], 91854050000000000n],
    [WETH, "approve(address,uint256)", [CLAIMS, "91854050000000000"], undefined],
    [USDC, "approve(address,uint256)", [CLAIMS, "287000000"], undefined],
  ]);
});

Deno.test("approveCalls resets a non-zero allowance to 0 first (USDT), and approves what is unpaid", async () => {
  const { approveCalls } = await import("./claims-deploy.ts");
  const calls = approveCalls({
    donorClaims: CLAIMS,
    trees: [tree("USDT", USDT, ["20000000", "5000000"])],
    unpaid: new Map([[USDT.toLowerCase(), 5000000n]]),
    allowance: new Map([[USDT.toLowerCase(), 5n]]),
    wrapWei: 0n,
  });
  assertEquals(calls.map((c) => c.args), [[CLAIMS, "0"], [CLAIMS, "5000000"]]);
});

Deno.test("statusRows flags a Safe that holds or approved less than what is owed", async () => {
  const { statusRows } = await import("./claims-deploy.ts");
  const t = tree("USDC", USDC, ["100", "200"], "0", 0);
  const ok = statusRows([t], {
    swept: new Set(),
    claimed: new Map([[0, 1n]]),
    balance: new Map([[USDC.toLowerCase(), 200n]]),
    allowance: new Map([[USDC.toLowerCase(), 200n]]),
  });
  assertEquals(ok[0], {
    slug: SLUG,
    symbol: "USDC",
    id: 0,
    paid: 1,
    leaves: 2,
    owed: 200n,
    balance: 200n,
    allowance: 200n,
    swept: false,
    short: false,
  });
  const low = statusRows([t], {
    swept: new Set(),
    claimed: new Map([[0, 0n]]),
    balance: new Map([[USDC.toLowerCase(), 300n]]),
    allowance: new Map([[USDC.toLowerCase(), 299n]]),
  });
  assertEquals(low[0].short, true);
});

Deno.test("statusRows marks only the swept token for a Safe as closed", async () => {
  const { statusRows } = await import("./claims-deploy.ts");
  const rows = statusRows(
    [tree("USDC", USDC, ["100"]), tree("USDT", USDT, ["200"])],
    {
      claimed: new Map(),
      balance: new Map(),
      allowance: new Map(),
      swept: new Set([USDC.toLowerCase()]),
    },
  );
  assertEquals(rows.map((r) => [r.swept, r.short]), [[true, false], [false, true]]);
});

// --- moving, using and pausing claims ---

const OTHER = "0x000000000000000000000000000000000000dEaD" as `0x${string}`;

Deno.test("paidLeafChanged finds a paid leaf whose account changed", async () => {
  const { paidLeafChanged } = await import("./claims-deploy.ts");
  const before = tree("USDC", USDC, ["100", "200"], "0", 0);
  const after = {
    ...before,
    leaves: before.leaves.map((l) => (l.index === 1 ? { ...l, account: OTHER } : l)),
  };
  assertEquals(paidLeafChanged(0b10n, before, after), [1]);
});

Deno.test("paidLeafChanged ignores changes to unpaid leaves, and catches a paid leaf removed or re-amounted", async () => {
  const { paidLeafChanged } = await import("./claims-deploy.ts");
  const before = tree("USDC", USDC, ["100", "200"], "0", 0);
  const moved = {
    ...before,
    leaves: before.leaves.map((l) => (l.index === 1 ? { ...l, account: OTHER } : l)),
  };
  assertEquals(paidLeafChanged(0b01n, before, moved), []);
  assertEquals(paidLeafChanged(0b10n, before, { ...before, leaves: before.leaves.slice(0, 1) }), [
    1,
  ]);
  const more = {
    ...before,
    leaves: before.leaves.map((l) => (l.index === 0 ? { ...l, amount: "101" } : l)),
  };
  assertEquals(paidLeafChanged(0b01n, before, more), [0]);
});

Deno.test("adminClaimCall passes the zero address and the leaf's proof", async () => {
  const { adminClaimCall } = await import("./claims-deploy.ts");
  const t = { ...tree("USDC", USDC, ["100", "200"], "0", 3) };
  t.leaves[1].proof = ["0xaa", "0xbb"];
  assertEquals(adminClaimCall(CLAIMS, t, 1, "0x0", 0n), {
    to: CLAIMS,
    sig: "adminClaim(uint256,uint256,address,uint256,bytes32[],address)",
    args: [
      "3",
      "1",
      t.leaves[1].account,
      "200",
      ["0xaa", "0xbb"],
      "0x0000000000000000000000000000000000000000",
    ],
  });
});

Deno.test("adminClaimCall refuses a paid leaf or a tree not on-chain", async () => {
  const { adminClaimCall } = await import("./claims-deploy.ts");
  assertThrows(
    () => adminClaimCall(CLAIMS, tree("USDC", USDC, ["1", "2"], "0", 3), 1, OTHER, 0b10n),
    Error,
    "paid",
  );
  assertThrows(
    () => adminClaimCall(CLAIMS, tree("USDC", USDC, ["1"]), 0, OTHER, 0n),
    Error,
    "not on-chain",
  );
});

Deno.test("giftCalls pays what is unpaid, and refuses a leaf that changed since it was signed", async () => {
  const { giftCalls } = await import("./claims-deploy.ts");
  const t = tree("USDC", USDC, ["100", "200"], "0", 3);
  const gift = (index: number, over = {}) => ({
    slug: t.slug,
    title: "A title",
    team: "A team",
    account: t.leaves[index].account,
    contract: CLAIMS.toLowerCase(),
    signedAt: 1,
    signature: "0x" as const,
    tokens: [{
      id: 3,
      index,
      symbol: "USDC",
      decimals: 6,
      amount: t.leaves[index].amount,
      ...over,
    }],
  });
  const both = [gift(0), gift(1)];
  const out = giftCalls(CLAIMS, [t], both, OTHER, new Map([[3, 0b01n]]));
  assertEquals(out.paid, [{ id: 3, index: 1 }]);
  assertEquals(out.calls.map((c) => [c.args[1], c.args[2], c.args[5]]), [
    ["1", t.leaves[1].account, OTHER],
  ]);
  const refuses = (gifts: typeof both, why: string) =>
    assertThrows(() => giftCalls(CLAIMS, [t], gifts, OTHER, new Map()), Error, why);
  refuses([gift(0, { amount: "101" })], "changed since");
  refuses([{ ...gift(0), account: OTHER }], "changed since");
  refuses([{ ...gift(0), contract: OTHER }], "another contract");
  refuses([gift(0, { id: 9 })], "is not in");
  refuses([gift(0), gift(0)], "twice");
});

Deno.test("giftsFor takes only the gifts signed for that team", async () => {
  const { giftsFor } = await import("./claims-deploy.ts");
  const g = (slug: string, team: string) => ({
    slug,
    team,
    title: "",
    account: OTHER,
    contract: CLAIMS,
    signedAt: 1,
    tokens: [],
    signature: "0x" as const,
  });
  const gifts = [g("a", "Old team"), g("a", "New team"), g("b", "New team")];
  assertEquals(giftsFor(gifts, "a", "New team"), [gifts[1]]);
  assertThrows(() => giftsFor(gifts, "a", "new team"), Error, '"Old team", "New team"');
});

Deno.test("walletScript rehearses as the wallet, then runs the calls from it, with no Safe", () => {
  const PAUSER = "0x839395e20bbB182fa440d08F850E6c7A8f6F0780";
  const script = walletScript({
    from: PAUSER,
    calls: [{ to: CLAIMS, sig: "pause()", args: [] }],
    checks: [`@bool(@get(${CLAIMS} "paused()(bool)") == true)`],
  });
  const lines = execs(script);
  assertEquals(lines, [`exec ${CLAIMS} "pause()"`, `exec ${CLAIMS} "pause()"`]);
  assert(script.includes(`sim:fork --as ${PAUSER} (`));
  assert(script.includes(`sim:expect @bool(@get(${CLAIMS} "paused()(bool)") == true)`));
  assert(script.includes(`run from ${PAUSER}`));
  assert(!script.includes("safe:propose"));
  assert(script.indexOf("sim:fork") < script.lastIndexOf("exec"));
});

Deno.test("joinWords puts word w of the flags at bits 256·w and up", async () => {
  const { joinWords, wordsFor } = await import("./claims-deploy.ts");
  assertEquals(joinWords([]), 0n);
  assertEquals(joinWords([5n]), 5n);
  assertEquals(joinWords([1n, 0n, 0n, 1n << 232n]), 1n | (1n << 1000n));
  // Leaf 1000 is paid, 999 is not: as paidLeafChanged reads the mask.
  const mask = joinWords([0n, 1n, 0n, 1n << 232n]);
  assertEquals((mask >> 1000n) & 1n, 1n);
  assertEquals((mask >> 256n) & 1n, 1n);
  assertEquals((mask >> 999n) & 1n, 0n);
  // Words to read for a tree: enough to cover its highest index.
  assertEquals(wordsFor(1), 1);
  assertEquals(wordsFor(256), 1);
  assertEquals(wordsFor(257), 2);
  assertEquals(wordsFor(1001), 4);
});

Deno.test("the command line keeps an address and tree files as they were typed", async () => {
  const { readArgs } = await import("./claims-deploy.ts");
  const to = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  const args = readArgs(["--admin-claim", "tree.json", "3", to]);
  assertEquals([args["admin-claim"], ...args._], ["tree.json", "3", to]);
  assertEquals(readArgs(["--add", "a.json", "b.json"])._, ["a.json", "b.json"]);
});

Deno.test("a new root or a second approval needs the contract paused", async () => {
  const { requirePaused } = await import("./claims-deploy.ts");
  requirePaused(true, "the new root");
  assertThrows(() => requirePaused(false, "the new root"), Error, "pause the contract first");
});

Deno.test("an approval is only for the tree that is on-chain", async () => {
  const { notRegistered } = await import("./claims-deploy.ts");
  const { appendLeaf } = await import("./claim-trees.ts");
  const t = tree("USDC", USDC, ["100"], "0", 4);
  assertEquals(notRegistered(t, t), null);
  assert(notRegistered({ ...t, id: null }, null)?.includes("--add"));
  // A claim added to the file, its root not set yet.
  const grown = appendLeaf(t, CLAIMS, "50");
  assert(notRegistered(grown, t)?.includes("set its root first"));
});

Deno.test("publishedTrees takes every tree on-chain, in order, and refuses a gap", async () => {
  const { publishedTrees } = await import("./claims-deploy.ts");
  const usdc = tree("USDC", USDC, ["100"], "0", 1), weth = tree("WETH", WETH, ["5"], "0", 0);
  const ids = (JSON.parse(publishedTrees([usdc, weth], 2)) as { id: number }[]).map((t) => t.id);
  assertEquals(ids, [0, 1]);
  // The review's notes stay here; the rest is as it was.
  const noted = { ...weth, leaves: weth.leaves.map((l) => ({ ...l, note: "custody wallet" })) };
  assertEquals(publishedTrees([usdc, noted], 2), publishedTrees([usdc, weth], 2));
  assert(!publishedTrees([usdc, noted], 2).includes("custody"));
  // A tree missing here would leave its donors without proofs.
  assertThrows(() => publishedTrees([weth], 2), Error, "not the 2 trees on-chain");
  assertThrows(() => publishedTrees([usdc, weth], 1), Error, "not the 1 trees on-chain");
  assertThrows(() => publishedTrees([], 1), Error, "not the 1 trees on-chain");
});
