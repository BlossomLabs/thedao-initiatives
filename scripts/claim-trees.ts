// Builds the Merkle trees of DonorClaims (vote/contracts/DonorClaims.sol): one tree
// per (initiative, token), from the claim list (claims.json: one entry per
// initiative, token and donor, reviewed by hand first).
//
//   deno task claim-trees --build <claims.json> --slug slug-a,slug-b
//   deno task claim-trees --move <tree file> <index> <new account>
//   deno task claim-trees --append <tree file> <account> <amount>
//
// A tree file keeps every leaf with its proof (for the claim page) and the tree's
// on-chain id once scripts/claims-deploy.ts --added records it. The files name the donors:
// git ignores them, and claims-deploy --publish puts them on IPFS for the site. An index keeps its
// meaning across roots: --move rewrites one leaf's account, --append adds at the end.
// This script never reads the chain; claims-deploy --set-root checks paid leaves.
import { parseArgs } from "jsr:@std/cli@1.0.24/parse-args";
import { concat, encodeAbiParameters, getAddress, type Hex, keccak256 } from "viem";
export const TREES_DIR = "vote/claims/trees";

export type ClaimEntry = {
  slug: string;
  safe: string;
  token: string;
  tokenAddress: string;
  account: string;
  amount: string;
  donations: string[];
  note: string;
  native: boolean;
};

export type Leaf = {
  index: number;
  account: `0x${string}`;
  amount: string;
  proof: `0x${string}`[];
  donations: string[];
  note: string;
};

export type TreeFile = {
  slug: string;
  safe: string;
  token: string;
  symbol: string;
  id: number | null;
  root: string;
  total: string;
  /** Native ETH the Safe must wrap to WETH before approving ("0" otherwise). */
  wrapWei: string;
  leaves: Leaf[];
};

type LeafValue = [index: number | bigint, account: string, amount: string];

const LEAF_PARAMS = [{ type: "uint256" }, { type: "address" }, { type: "uint256" }] as const;

/** keccak256(bytes.concat(keccak256(abi.encode(index, account, amount)))), as the contract. */
function leafHash([index, account, amount]: LeafValue): Hex {
  return keccak256(
    keccak256(
      encodeAbiParameters(LEAF_PARAMS, [BigInt(index), account as Hex, BigInt(amount)]),
    ),
  );
}

const hashPair = (a: Hex, b: Hex): Hex =>
  keccak256(BigInt(a) < BigInt(b) ? concat([a, b]) : concat([b, a]));

/**
 * OpenZeppelin's StandardMerkleTree (@openzeppelin/merkle-tree), same layout so the
 * same root and proofs: leaf hashes sorted, stored at the end of one array (the
 * smallest last), each parent i = hash of the sorted pair 2i + 1, 2i + 2. Proofs
 * are returned in the order of `values`.
 */
export function standardTree(values: LeafValue[]): { root: Hex; proofs: Hex[][] } {
  if (!values.length) throw new Error("a tree needs at least one leaf");
  const hashes = values.map(leafHash);
  const order = hashes.map((_, i) => i).sort((a, b) => {
    const x = BigInt(hashes[a]), y = BigInt(hashes[b]);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const tree: Hex[] = new Array(2 * values.length - 1);
  order.forEach((v, j) => (tree[tree.length - 1 - j] = hashes[v]));
  for (let i = tree.length - 1 - values.length; i >= 0; i--) {
    tree[i] = hashPair(tree[2 * i + 1], tree[2 * i + 2]);
  }
  const at = new Array<number>(values.length);
  order.forEach((v, j) => (at[v] = tree.length - 1 - j));
  const proofs = at.map((start) => {
    const proof: Hex[] = [];
    for (let i = start; i > 0; i = Math.floor((i - 1) / 2)) {
      proof.push(tree[i % 2 === 1 ? i + 1 : i - 1]);
    }
    return proof;
  });
  return { root: tree[0], proofs };
}

/** Recomputes root, proofs and total from the leaves. */
export function sealTree(
  tree: Omit<TreeFile, "root" | "total"> & { root?: string; total?: string },
): TreeFile {
  const merkle = standardTree(tree.leaves.map((l): LeafValue => [l.index, l.account, l.amount]));
  const leaves = tree.leaves.map((l, i) => ({ ...l, proof: merkle.proofs[i] }));
  const total = tree.leaves.reduce((sum, l) => sum + BigInt(l.amount), 0n).toString();
  return { ...tree, root: merkle.root, total, leaves };
}

export function requireUniquePairs(trees: TreeFile[]) {
  const seen = new Set<string>();
  for (const { safe, token } of trees) {
    const key = `${safe.toLowerCase()}:${token.toLowerCase()}`;
    if (seen.has(key)) throw new Error(`multiple trees for Safe ${safe} and token ${token}`);
    seen.add(key);
  }
}

export function buildTrees(entries: ClaimEntry[], slugs: string[]): TreeFile[] {
  const groups = new Map<string, ClaimEntry[]>();
  for (const e of entries) {
    if (!slugs.includes(e.slug)) continue;
    const key = `${e.slug}\u0000${e.token}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  const trees = [...groups.values()].map((group) => {
    const first = group[0];
    if (
      group.some((e) =>
        getAddress(e.safe) !== getAddress(first.safe) ||
        getAddress(e.tokenAddress) !== getAddress(first.tokenAddress)
      )
    ) throw new Error(`${first.slug}.${first.token} names more than one Safe/token pair`);
    return sealTree({
      slug: first.slug,
      safe: getAddress(first.safe),
      token: getAddress(first.tokenAddress),
      symbol: first.token,
      id: null,
      wrapWei: group.filter((e) => e.native).reduce((s, e) => s + BigInt(e.amount), 0n).toString(),
      leaves: group.map((e, index) => ({
        index,
        account: getAddress(e.account),
        amount: BigInt(e.amount).toString(),
        proof: [],
        donations: e.donations,
        note: e.note,
      })),
    });
  });
  requireUniquePairs(trees);
  return trees;
}

export function moveLeaf(tree: TreeFile, index: number, account: string): TreeFile {
  if (!tree.leaves.some((l) => l.index === index)) throw new Error(`no leaf ${index}`);
  return sealTree({
    ...tree,
    leaves: tree.leaves.map((
      l,
    ) => (l.index === index ? { ...l, account: getAddress(account) } : l)),
  });
}

export function appendLeaf(tree: TreeFile, account: string, amount: string): TreeFile {
  const leaf: Leaf = {
    index: tree.leaves.length,
    account: getAddress(account),
    amount: BigInt(amount).toString(),
    proof: [],
    donations: [],
    note: "",
  };
  return sealTree({ ...tree, leaves: [...tree.leaves, leaf] });
}

/** Problems with a tree file; empty means fine. */
export function checkTree(tree: TreeFile): string[] {
  if (!tree.leaves.length) return ["it has no leaves"];
  const problems: string[] = [];
  const seen = new Set<string>();
  tree.leaves.forEach((l, i) => {
    if (l.index !== i) problems.push(`leaf ${i} has index ${l.index}: indexes must be 0…n−1`);
    const who = l.account.toLowerCase();
    if (seen.has(who)) problems.push(`${l.account} appears twice`);
    seen.add(who);
    if (BigInt(l.amount) <= 0n) problems.push(`leaf ${l.index} has no amount`);
  });
  const sum = tree.leaves.reduce((s, l) => s + BigInt(l.amount), 0n);
  if (sum.toString() !== tree.total) {
    problems.push(`total ${tree.total} is not the leaves' sum ${sum}`);
  }
  // The root and proofs must follow from the leaves: reviewers read the leaves, the
  // chain gets the root.
  const sealed = sealTree(tree);
  if (sealed.root !== tree.root) {
    problems.push(`root ${tree.root} does not follow from the leaves (${sealed.root})`);
  }
  tree.leaves.forEach((l, i) => {
    if (JSON.stringify(l.proof) !== JSON.stringify(sealed.leaves[i].proof)) {
      problems.push(`leaf ${l.index} has a wrong proof`);
    }
  });
  return problems;
}

export function treePath(tree: Pick<TreeFile, "slug" | "symbol">, dir = TREES_DIR): string {
  return `${dir}/${tree.slug}.${tree.symbol}.json`;
}

export function refuseExisting(trees: TreeFile[], dir = TREES_DIR): void {
  for (const t of trees) {
    try {
      Deno.statSync(treePath(t, dir));
    } catch {
      continue;
    }
    throw new Error(`${treePath(t, dir)} exists: use --move or --append`);
  }
  let existing: TreeFile[] = [];
  try {
    existing = [...Deno.readDirSync(dir)]
      .filter((entry) => entry.isFile && entry.name.endsWith(".json"))
      .map((entry) => load(`${dir}/${entry.name}`));
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  requireUniquePairs([...existing, ...trees]);
}

function save(tree: TreeFile) {
  const problems = checkTree(tree);
  if (problems.length) throw new Error(`${tree.slug}.${tree.symbol}: ${problems.join("; ")}`);
  Deno.mkdirSync(TREES_DIR, { recursive: true });
  Deno.writeTextFileSync(treePath(tree), JSON.stringify(tree, null, 2) + "\n");
  console.log(
    `${treePath(tree)}  root ${tree.root}  ${tree.leaves.length} leaves  total ${tree.total}`,
  );
}

function load(path: string): TreeFile {
  return JSON.parse(Deno.readTextFileSync(path));
}

/** "_" too: left alone, the parser reads an address or an amount as a rounded number. */
export function readArgs(argv: string[]) {
  const args = parseArgs(argv, { string: ["build", "slug", "move", "append", "_"] });
  return { ...args, _: args._ as string[] };
}

if (import.meta.main) {
  const args = readArgs(Deno.args);
  if (args.build) {
    if (!args.slug) throw new Error("--build needs --slug");
    const { entries } = JSON.parse(Deno.readTextFileSync(args.build)) as { entries: ClaimEntry[] };
    const trees = buildTrees(entries, args.slug.split(","));
    if (!trees.length) throw new Error("no claims for those slugs");
    refuseExisting(trees);
    trees.forEach(save);
  } else if (args.move) {
    const [index, account] = args._;
    save(moveLeaf(load(args.move), Number(index), account));
  } else if (args.append) {
    const [account, amount] = args._;
    save(appendLeaf(load(args.append), account, amount));
  } else {
    console.error(
      "usage: --build <claims.json> --slug a,b | --move <file> <index> <account> | --append <file> <account> <amount>",
    );
    Deno.exit(1);
  }
}
