import { assert, assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import { encodeAbiParameters, keccak256, toHex } from "viem";
import {
  appendLeaf,
  buildTrees,
  checkTree,
  moveLeaf,
  readArgs,
  type RefundEntry,
  refuseExisting,
  standardTree,
  treePath,
} from "./refund-trees.ts";

const SLUG = "thatsrekt-evm-exploit-alerts-for-the-public-good";
const SAFE = "0x558f33FeE0B02F1799B2EC7ba4A414b587A8271c";
const A = "0xBcbC63d0841811f403fBb04CFA164806Bf189051";
const B = "0xFcA8b2F5631FDc59De5dC17dF9bc58427768694f";
const C = "0x59E4DBc95BD312A882Bb36b7f3E8298682340679";
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";

function entry(
  token: string,
  tokenAddress: string,
  account: string,
  amount: string,
  native = false,
): RefundEntry {
  return {
    slug: SLUG,
    safe: SAFE,
    token,
    tokenAddress,
    account,
    amount,
    donations: ["0xaa"],
    note: "",
    native,
  };
}

const REKT: RefundEntry[] = [
  entry("WETH", WETH, A, "1854050000000000", true),
  entry("DAI", "0x6B175474E89094C44Da98b954EedeAC495271d0F", B, "2000000000000000000"),
  entry("USDS", "0xdC035D45d973E3EC169d2276DDab16f1e407384F", C, "1000000000000000000000"),
  entry("USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", C, "287000000"),
  entry("WETH", WETH, C, "90000000000000000", true),
];

function leafHash(index: number, account: string, amount: string) {
  const inner = keccak256(
    encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "uint256" }], [
      BigInt(index),
      account as `0x${string}`,
      BigInt(amount),
    ]),
  );
  return keccak256(inner);
}

Deno.test("buildTrees makes one tree per token, WETH with two leaves in file order", () => {
  const trees = buildTrees(REKT, [SLUG]);
  assertEquals(trees.map((t) => t.symbol).sort(), ["DAI", "USDC", "USDS", "WETH"]);
  const weth = trees.find((t) => t.symbol === "WETH")!;
  assertEquals(weth.leaves.map((l) => [l.index, l.account]), [[0, A], [1, C]]);
  assertEquals(weth.total, "91854050000000000");
  assertEquals(weth.wrapWei, "91854050000000000");
  assertEquals(weth.id, null);
  assertEquals(trees.find((t) => t.symbol === "USDC")!.wrapWei, "0");
});

Deno.test("buildTrees ignores other slugs", () => {
  assertEquals(buildTrees(REKT, ["other"]).length, 0);
});

/** OpenZeppelin's MerkleProof.processProof: sorted pairs, from the leaf up. */
function rootFromProof(leaf: `0x${string}`, proof: `0x${string}`[]): `0x${string}` {
  return proof.reduce((h, p) =>
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }],
        BigInt(h) < BigInt(p) ? [h, p] : [p, h],
      ),
    ), leaf);
}

Deno.test("every proof verifies against the root, as the contract checks it", () => {
  for (const t of buildTrees(REKT, [SLUG])) {
    for (const l of t.leaves) {
      assertEquals(rootFromProof(leafHash(l.index, l.account, l.amount), l.proof), t.root);
    }
  }
});

// Roots and proofs from npm:@openzeppelin/merkle-tree@1.0.8 (StandardMerkleTree.of with
// ["uint256", "address", "uint256"]), recorded 2026-12-10 before the package was dropped.
// "proofs" is keccak256 of every leaf's proof, in input order, joined by "," and ";".
const OZ: Record<number, { root: string; proofs: string }> = {
  "1": {
    root: "0xf37bf8cba98889b86d7ff39352c30a3f15962dc9e7861292c2747222c1a59052",
    proofs: "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
  },
  "2": {
    root: "0x17554d59fcb11df2ec2e15685f04d15724f2ae5de7ef24c41c8ff43ea4a545f5",
    proofs: "0xd8f25e4b9c4e631803354d81298d58617e601bd602f0a38524eee3249ca89e20",
  },
  "3": {
    root: "0x396b762cd4eafe811c40fc357d008e81dc66889e3b5886da696185a4c2a9eebc",
    proofs: "0x26a8ab4f21414663ff37c22a3564f40c4f88cfb429edeb9270ebcf2d93d758a1",
  },
  "4": {
    root: "0x3ee5c9780bfe5d4f2ae7f7492fc7ed4165091b244e7931b79e772dadb15bcab7",
    proofs: "0x327791c9c4765651f4b46af4fddab409490718066eb59de6b38376d1bee95715",
  },
  "5": {
    root: "0xa53476116f5260b81c7013de70a8457c237cfbfe174707fa5caff01295296061",
    proofs: "0xf1f0712b97555e2bb8054c4a0edabefe928264cf7b2e0e6de7eaac9f6bea1c1c",
  },
  "7": {
    root: "0xc8dc24b161dfbdce62bba07fb54dd1f51b0f2da8776aa8fb9fc38436afebcf42",
    proofs: "0xee0bf2d4d83567c8f62bf7fb365530c608134e364643a116a501a1da52356abf",
  },
  "12": {
    root: "0x1f23f6cb077554ef6071662332588de4ecf7e0a1d736eaabba894b6f539d7f19",
    proofs: "0xb06419fbfe7fc780ddb5b544693375609ad0230003fa65e77eed6f7fc1c3fee6",
  },
  "300": {
    root: "0xa8c34363e87262fe1a4b59272a70d5ddd772e7c00fa33baf49d7fe272b4325da",
    proofs: "0xdea2d0502011f1da19e96ae841491b2d47c11412fca44267c5f392a8e54c32da",
  },
};

Deno.test("standardTree gives OpenZeppelin's StandardMerkleTree roots and proofs", () => {
  for (const [n, want] of Object.entries(OZ)) {
    const values = Array.from({ length: Number(n) }, (_, i) =>
      [
        i,
        `0x${(i * 7919 + 1).toString(16).padStart(40, "0")}`,
        String(1000n + BigInt(i) * 10n ** 15n),
      ] as [number, string, string]);
    const tree = standardTree(values);
    assertEquals(tree.root, want.root, `root of ${n}`);
    assertEquals(
      keccak256(toHex(tree.proofs.map((p) => p.join(",")).join(";"))),
      want.proofs,
      `proofs of ${n}`,
    );
    tree.proofs.forEach((p, i) =>
      assertEquals(rootFromProof(leafHash(...values[i]), p), tree.root, `proof ${i} of ${n}`)
    );
  }
});

Deno.test("the committed thatsRekt tree files rebuild to the same roots and proofs", () => {
  for (const name of [...Deno.readDirSync("vote/refunds/trees")].map((e) => e.name)) {
    if (!name.startsWith(SLUG)) continue;
    const t = JSON.parse(Deno.readTextFileSync(`vote/refunds/trees/${name}`));
    assertEquals(checkTree(t), [], name);
  }
});

Deno.test("a one-leaf tree's root is the leaf hash, with an empty proof", () => {
  const usdc = buildTrees(REKT, [SLUG]).find((t) => t.symbol === "USDC")!;
  assertEquals(usdc.root, leafHash(0, C, "287000000"));
  assertEquals(usdc.leaves[0].proof, []);
});

Deno.test("moveLeaf changes only that leaf's account, and the root", () => {
  const weth = buildTrees(REKT, [SLUG]).find((t) => t.symbol === "WETH")!;
  const moved = moveLeaf(weth, 1, B);
  assertEquals(moved.leaves[1].account, B);
  assertEquals(moved.leaves[1].amount, weth.leaves[1].amount);
  assertEquals(moved.leaves[0], { ...weth.leaves[0], proof: moved.leaves[0].proof });
  assertNotEquals(moved.root, weth.root);
  assertEquals(checkTree(moved), []);
});

Deno.test("appendLeaf adds at the next index and updates the total", () => {
  const dai = buildTrees(REKT, [SLUG]).find((t) => t.symbol === "DAI")!;
  const more = appendLeaf(dai, A, "5");
  assertEquals(more.leaves.map((l) => l.index), [0, 1]);
  assertEquals(more.total, "2000000000000000005");
  assertEquals(checkTree(more), []);
});

Deno.test("checkTree reports a repeated account, a gap and a wrong total", () => {
  const dai = buildTrees(REKT, [SLUG]).find((t) => t.symbol === "DAI")!;
  const dup = {
    ...dai,
    leaves: [...dai.leaves, { ...dai.leaves[0], index: 1 }],
    total: "4000000000000000000",
  };
  assert(checkTree(dup).some((p) => p.includes("twice")));
  const gap = { ...dai, leaves: [{ ...dai.leaves[0], index: 1 }] };
  assert(checkTree(gap).some((p) => p.includes("index")));
  const total = { ...dai, total: "1" };
  assert(checkTree(total).some((p) => p.includes("total")));
  // Its old root would still pay the refund that is missing from the file.
  assertEquals(checkTree({ ...dai, leaves: [], total: "0" }), ["it has no leaves"]);
});

Deno.test("the command line keeps an address and an amount as they were typed", () => {
  const who = "0x59E4DBc95BD312A882Bb36b7f3E8298682340679";
  assertEquals(readArgs(["--append", "t.json", who, "91854050000000001"])._, [
    who,
    "91854050000000001",
  ]);
  assertEquals(readArgs(["--move", "t.json", "0", who])._, ["0", who]);
});

Deno.test("treePath names the slug and token", () => {
  const weth = buildTrees(REKT, [SLUG]).find((t) => t.symbol === "WETH")!;
  assertEquals(treePath(weth), `vote/refunds/trees/${SLUG}.WETH.json`);
});

Deno.test("--build refuses a tree whose file already exists", async () => {
  const dir = await Deno.makeTempDir();
  const weth = buildTrees(REKT, [SLUG]).find((t) => t.symbol === "WETH")!;
  await Deno.writeTextFile(`${dir}/${SLUG}.WETH.json`, "{}");
  assertThrows(() => refuseExisting([weth], dir), Error, "exists");
});

Deno.test("a Safe/token pair can only have one tree across slugs and build runs", async () => {
  const other = { ...REKT[0], slug: "another-initiative" };
  assertThrows(() => buildTrees([REKT[0], other], [SLUG, other.slug]), Error, "multiple trees");
  const dir = await Deno.makeTempDir();
  const [original] = buildTrees([REKT[0]], [SLUG]);
  await Deno.writeTextFile(treePath(original, dir), JSON.stringify(original));
  assertThrows(
    () => refuseExisting(buildTrees([other], [other.slug]), dir),
    Error,
    "multiple trees",
  );
});

Deno.test("writes the shared fixture the Foundry test reads", async () => {
  const fixture = appendLeaf(buildTrees(REKT, [SLUG]).find((t) => t.symbol === "WETH")!, B, "7");
  assertEquals(fixture.leaves.length, 3);
  await Deno.writeTextFile(
    new URL("../shared/vote/fixtures/refund-tree.json", import.meta.url),
    JSON.stringify(fixture, null, 2) + "\n",
  );
});

Deno.test("checkTree reports a root or a proof that does not follow from the leaves", () => {
  const weth = buildTrees(REKT, [SLUG]).find((t) => t.symbol === "WETH")!;
  assertEquals(checkTree(weth), []);
  const root = { ...weth, root: "0x" + "ab".repeat(32) };
  assert(checkTree(root).some((p) => p.includes("root")));
  const edited = {
    ...weth,
    leaves: weth.leaves.map((l, i) => (i === 1 ? { ...l, account: A as `0x${string}` } : l)),
  };
  assert(checkTree(edited).some((p) => p.includes("root")));
  const proof = {
    ...weth,
    leaves: weth.leaves.map((
      l,
      i,
    ) => (i === 0 ? { ...l, proof: ["0x" + "cd".repeat(32)] as `0x${string}`[] } : l)),
  };
  assert(checkTree(proof).some((p) => p.includes("proof")));
});

Deno.test("a tree of 300 refunds builds and checks clean, with no 256 limit", () => {
  const entries = Array.from({ length: 300 }, (_, i) => ({
    ...REKT[0],
    account: `0x${(i + 1).toString(16).padStart(40, "0")}`,
    amount: String(1000 + i),
    native: false,
  }));
  const [tree] = buildTrees(entries, [entries[0].slug]);
  assertEquals(tree.leaves.length, 300);
  assertEquals(tree.leaves[299].index, 299);
  assertEquals(checkTree(tree), []);
});
