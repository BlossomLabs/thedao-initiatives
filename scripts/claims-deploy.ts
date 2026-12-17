// Deploys and runs DonorClaims (vote/contracts/DonorClaims.sol). This script holds no
// key and sends nothing: every transaction is an EVML script (vote/claims/evml/) that
// the user runs in the EVMcrispr terminal, rehearsed there on a fork first. The script
// writes those scripts and reads the chain (MAINNET_RPC_URL, else a public node) to
// check what they did. Its uploads go to IPFS (PINATA_JWT): --deploy puts the contract's
// source there, which its script compiles, deploys and verifies; --publish, the trees.
//
//   deno task claims-deploy --deploy --admin 0x… --pauser 0x…,0x… --sweep-recipient 0x… --deadline <unix seconds>
//                                  (deploy script, run from your own wallet; the admin
//                                   Safe adds trees, sets roots and uses claims)
//   deno task claims-deploy --deployed 0x…
//                                  (checks it; writes vote/deployments/claims-mainnet.json)
//   deno task claims-deploy --add <tree files…>    (script for the admin Safe)
//   deno task claims-deploy --added <tree files…>   (records each tree's on-chain id)
//   deno task claims-deploy --publish
//                                  (the on-chain trees to IPFS, for the site; their CID
//                                   goes in claims-mainnet.json, the tree files stay local)
//   deno task claims-deploy --pull                  (the tree files, back from IPFS)
//   deno task claims-deploy --approve <slug>        (script for the initiative's Safe)
//   deno task claims-deploy --set-deadline <unix seconds>
//   deno task claims-deploy --sweep <id>[,<id>…]       (sweep one or more allowances)
//   deno task claims-deploy --status [<tree files…>]
//   deno task claims-deploy --set-root <tree file> --before <old tree file>
//   deno task claims-deploy --admin-claim <tree file> <index> <to | 0x0>
//   deno task claims-deploy --pay-gifts <gifts.json> --slug <slug> --team "<team>" --to <team address | 0x0>
//                                  (donations their donors gave to the team: the file is the
//                                   download of Admin -> Donor withdrawals; every signature is checked)
//   deno task claims-deploy --pause | --unpause --from 0x…  (script for a pauser's wallet)
//
// The admin Safe and the pausers come from the deployment file. Generate a Safe script
// just before proposing it: its amounts are read from the chain when it is written.
import { parseArgs } from "jsr:@std/cli@1.0.24/parse-args";
import {
  createPublicClient,
  getAddress,
  http,
  parseAbi,
  parseAbiItem,
  type PublicClient,
} from "viem";
import { mainnet } from "viem/chains";
import { DEFAULT_RPC_ENDPOINTS, IPFS_GATEWAYS } from "../api/config.ts";
import { type Gift, giftMessage, tokenAmount } from "../shared/withdrawals.ts";
import { readIpfs } from "../api/lib/ipfs.ts";
import {
  checkTree,
  requireUniquePairs,
  type TreeFile,
  treePath,
  TREES_DIR,
} from "./claim-trees.ts";
import {
  type Call,
  deployScript,
  evmlPath,
  ROLES,
  safeScript,
  walletScript,
  ZERO,
} from "./claims-evml.ts";
import { pinnedSource, solcSettings, uploadText } from "./claims-source.ts";

export const DEPLOYMENT_FILE = "vote/deployments/claims-mainnet.json";
export const CLAIMS_ABI = parseAbi([
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function treeCount() view returns (uint256)",
  "function trees(uint256 id) view returns (address safe, address token, bytes32 root)",
  "function claimedWord(uint256 id, uint256 word) view returns (uint256)",
  "function isClaimed(uint256 id, uint256 index) view returns (bool)",
  "function paused() view returns (bool)",
  "function sweepRecipient() view returns (address)",
  "function deadline() view returns (uint64)",
  "function swept(address safe, address token) view returns (bool)",
]);
const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);
const TREE_ADDED = parseAbiItem(
  "event TreeAdded(uint256 indexed id, address indexed safe, address indexed token, bytes32 root, string label)",
);
const ROLE_GRANTED = parseAbiItem(
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
);

export type Deployment = {
  address: string;
  block: string;
  roles: { admin: string; pausers: string[] };
  /** The CID of the on-chain trees (--publish); absent until there are some. */
  trees?: string;
};

export function client(): PublicClient {
  return createPublicClient({
    chain: mainnet,
    transport: http(Deno.env.get("MAINNET_RPC_URL") || DEFAULT_RPC_ENDPOINTS[0], {
      timeout: 60_000,
      retryCount: 4,
    }),
  }) as PublicClient;
}

export function loadDeployment(): Deployment {
  return JSON.parse(Deno.readTextFileSync(DEPLOYMENT_FILE));
}

function write(path: string, text: string) {
  Deno.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  Deno.writeTextFileSync(path, text);
  console.log(`wrote ${path}`);
}

function pinataJwt(why: string): string {
  const jwt = Deno.env.get("PINATA_JWT");
  if (!jwt) throw new Error(`${why} to IPFS: set PINATA_JWT`);
  return jwt;
}

async function deploy(admin: string, pausers: string[], recipient: string, deadline: bigint) {
  const sweepRecipient = getAddress(recipient);
  if (sweepRecipient === ZERO) throw new Error("--sweep-recipient needs a nonzero address");
  const jwt = pinataJwt("--deploy uploads the contract's source");
  const script = deployScript({
    cid: await uploadText(pinnedSource(), "DonorClaims.sol", jwt),
    solc: solcSettings(),
    admin: getAddress(admin),
    pausers: pausers.map((p) => getAddress(p)),
    sweepRecipient,
    deadline,
  });
  write(evmlPath("deploy"), script);
}

/** The first block where `address` has code (binary search on getCode). */
async function deployBlock(pub: PublicClient, address: `0x${string}`): Promise<bigint> {
  let lo = 0n, hi = await pub.getBlockNumber();
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const code = await pub.getCode({ address, blockNumber: mid });
    if (code && code !== "0x") hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

/** Role holders from the RoleGranted events: one admin, at least one pauser, nothing else. */
export function rolesFromGrants(grants: { role: string; account: string }[]): Deployment["roles"] {
  const of = (hash: string) =>
    grants.filter((g) => g.role.toLowerCase() === hash.toLowerCase()).map((g) =>
      getAddress(g.account)
    );
  const admins = of(ROLES.admin), pausers = of(ROLES.pauser);
  if (admins.length !== 1) {
    throw new Error(`admin role granted ${admins.length} times, expected once`);
  }
  if (!pausers.length) throw new Error("no pauser granted");
  if (admins.length + pausers.length !== grants.length) {
    throw new Error("an unknown role was granted");
  }
  return { admin: admins[0], pausers };
}

async function deployed(address: string) {
  const pub = client();
  const at = getAddress(address);
  const code = await pub.getCode({ address: at });
  if (!code || code === "0x") throw new Error(`no code at ${at}`);
  const block = await deployBlock(pub, at);
  const logs = await pub.getLogs({
    address: at,
    event: ROLE_GRANTED,
    fromBlock: block,
    toBlock: "latest",
  });
  const roles = rolesFromGrants(
    logs.map((l) => ({ role: l.args.role!, account: l.args.account! })),
  );
  const holders: [string, string][] = [
    [ROLES.admin, roles.admin],
    ...roles.pausers.map((p): [string, string] => [ROLES.pauser, p]),
  ];
  for (const [role, who] of holders) {
    const has = await pub.readContract({
      address: at,
      abi: CLAIMS_ABI,
      functionName: "hasRole",
      args: [role as `0x${string}`, who as `0x${string}`],
    });
    if (!has) throw new Error(`${who} no longer holds its role`);
  }
  const count = await pub.readContract({
    address: at,
    abi: CLAIMS_ABI,
    functionName: "treeCount",
  });
  if (count !== 0n) console.warn(`note: ${count} trees already added`);
  write(
    DEPLOYMENT_FILE,
    JSON.stringify({ address: at, block: block.toString(), roles }, null, 2) + "\n",
  );
  console.log(`DonorClaims at ${at}, block ${block}`);
  console.log(`  admin ${roles.admin}\n  pausers ${roles.pausers.join(", ")}`);
}

// --- trees on-chain: add, approve, status ---

const lower = (a: string) => a.toLowerCase();

export function addCalls(donorClaims: string, trees: TreeFile[]): Call[] {
  requireUniquePairs(trees);
  return trees.map((t) => {
    if (t.id !== null) throw new Error(`${t.slug}.${t.symbol} is already on-chain as tree ${t.id}`);
    const problems = checkTree(t);
    if (problems.length) throw new Error(`${t.slug}.${t.symbol}: ${problems.join("; ")}`);
    return {
      to: donorClaims,
      sig: "addTree(address,address,bytes32,string)",
      args: [t.safe, t.token, t.root, { text: t.slug }],
    };
  });
}

/**
 * The Safe's calls: wrap the native ETH being returned, then approve each token for
 * what is still unpaid (a tree's total when nothing is paid). A non-zero allowance is
 * reset to 0 first, since USDT refuses to change one non-zero allowance to another.
 */
export function approveCalls(o: {
  donorClaims: string;
  trees: TreeFile[];
  unpaid: Map<string, bigint>;
  allowance: Map<string, bigint>;
  wrapWei: bigint;
}): Call[] {
  const calls: Call[] = [];
  const weth = o.trees.find((t) => t.symbol === "WETH");
  if (o.wrapWei > 0n) {
    if (!weth) throw new Error("native ETH to wrap but no WETH tree");
    calls.push({ to: weth.token, sig: "deposit()", args: [], value: o.wrapWei });
  }
  requireUniquePairs(o.trees);
  for (const t of o.trees) {
    const token = t.token;
    const amount = o.unpaid.get(lower(token)) ?? BigInt(t.total);
    if ((o.allowance.get(lower(token)) ?? 0n) > 0n) {
      calls.push({ to: token, sig: "approve(address,uint256)", args: [o.donorClaims, "0"] });
    }
    calls.push({
      to: token,
      sig: "approve(address,uint256)",
      args: [o.donorClaims, amount.toString()],
    });
  }
  return calls;
}

/** ETH to wrap: what the WETH trees still owe beyond the WETH the Safe already holds. */
export function wrapAmount(owed: bigint, wethBalance: bigint): bigint {
  return owed > wethBalance ? owed - wethBalance : 0n;
}

/** The approve rehearsal's checks: each allowance is what is owed, and the Safe holds it. */
export function approveChecks(
  safe: string,
  donorClaims: string,
  unpaid: Map<string, bigint>,
): string[] {
  return [...unpaid].flatMap(([token, amount]) => [
    `@bool(@get(${
      getAddress(token)
    } "allowance(address,address)(uint256)" ${safe} ${donorClaims}) == ${amount})`,
    `@bool(@get(${getAddress(token)} "balanceOf(address)(uint256)" ${safe}) >= ${amount})`,
  ]);
}

export type StatusRow = {
  slug: string;
  symbol: string;
  id: number | null;
  paid: number;
  leaves: number;
  owed: bigint;
  balance: bigint;
  allowance: bigint;
  swept: boolean;
  short: boolean;
};

/** What each tree has paid and still owes, against its Safe's balance and approval. */
export function statusRows(
  trees: TreeFile[],
  chain: {
    claimed: Map<number, bigint>;
    swept: Set<string>;
    balance: Map<string, bigint>;
    allowance: Map<string, bigint>;
  },
): StatusRow[] {
  requireUniquePairs(trees);
  return trees.map((t) => {
    const mask = t.id === null ? 0n : chain.claimed.get(t.id) ?? 0n;
    const unpaid = t.leaves.filter((l) => ((mask >> BigInt(l.index)) & 1n) === 0n);
    const paid = t.leaves.length - unpaid.length;
    const owed = unpaid.reduce((sum, leaf) => sum + BigInt(leaf.amount), 0n);
    const balance = chain.balance.get(lower(t.token)) ?? 0n;
    const allowance = chain.allowance.get(lower(t.token)) ?? 0n;
    const swept = chain.swept.has(lower(t.token));
    return {
      slug: t.slug,
      symbol: t.symbol,
      id: t.id,
      paid,
      leaves: t.leaves.length,
      owed,
      balance,
      allowance,
      swept,
      short: !swept && (balance < owed || allowance < owed),
    };
  });
}

// --- moving, using and pausing claims ---

/** Paid leaves (bit set in `mask`) that `after` drops or gives another account or amount. */
export function paidLeafChanged(mask: bigint, before: TreeFile, after: TreeFile): number[] {
  return before.leaves
    .filter((l) => (mask >> BigInt(l.index)) & 1n)
    .filter((l) => {
      const now = after.leaves.find((m) => m.index === l.index);
      return !now || lower(now.account) !== lower(l.account) || now.amount !== l.amount;
    })
    .map((l) => l.index);
}

/** adminClaim for one unpaid leaf; `to` of 0x0 returns the claim to the tree's Safe. */
export function adminClaimCall(
  donorClaims: string,
  tree: TreeFile,
  index: number,
  to: string,
  mask: bigint,
): Call {
  if (tree.id === null) throw new Error(`${tree.slug}.${tree.symbol} is not on-chain yet`);
  const leaf = tree.leaves.find((l) => l.index === index);
  if (!leaf) throw new Error(`no leaf ${index}`);
  if ((mask >> BigInt(index)) & 1n) throw new Error(`leaf ${index} is already paid`);
  const dest = BigInt(to) === 0n ? ZERO : getAddress(to);
  return {
    to: donorClaims,
    sig: "adminClaim(uint256,uint256,address,uint256,bytes32[],address)",
    args: [String(tree.id), String(index), leaf.account, leaf.amount, leaf.proof, dest],
  };
}

/** The used flags as one number, word w at bits 256·w and up. */
export function joinWords(words: bigint[]): bigint {
  return words.reduce((mask, w, i) => mask | (w << (256n * BigInt(i))), 0n);
}

/** Words of flags covering a tree of `leaves` leaves (indexes 0 … leaves − 1). */
export function wordsFor(leaves: number): number {
  return Math.max(1, Math.ceil(leaves / 256));
}

/** A tree's used flags for its first `leaves` indexes, read word by word. */
async function readMask(
  pub: PublicClient,
  donorClaims: string,
  id: number,
  leaves: number,
  blockNumber?: bigint,
) {
  const words: bigint[] = [];
  for (let w = 0; w < wordsFor(leaves); w++) {
    words.push(
      await pub.readContract({
        address: donorClaims as `0x${string}`,
        abi: CLAIMS_ABI,
        functionName: "claimedWord",
        args: [BigInt(id), BigInt(w)],
        blockNumber,
      }),
    );
  }
  return joinWords(words);
}

async function onchainTree(donorClaims: string, id: number, leaves: number, blockNumber?: bigint) {
  const pub = client();
  const [safe, token, root] = await pub.readContract({
    address: donorClaims as `0x${string}`,
    abi: CLAIMS_ABI,
    functionName: "trees",
    args: [BigInt(id)],
    blockNumber,
  });
  return { safe, token, root, claimed: await readMask(pub, donorClaims, id, leaves, blockNumber) };
}

const treeField = (donorClaims: string, id: number, field: number) =>
  `@lang:at(@get(${donorClaims} "trees(uint256)(address,address,bytes32)" ${id}) ${field})`;

/** The block the script's reads are made at, and whether payments are paused in it. */
async function pausedAt(donorClaims: string): Promise<{ blockNumber: bigint; paused: boolean }> {
  const pub = client();
  const blockNumber = await pub.getBlockNumber();
  const paused = await pub.readContract({
    address: donorClaims as `0x${string}`,
    abi: CLAIMS_ABI,
    functionName: "paused",
    blockNumber,
  });
  return { blockNumber, paused };
}

/**
 * A Safe's owners execute hours after a script is written, and a donor who withdraws in
 * between changes what it was written from: a moved leaf may be paid already, and a new
 * approval covers more than is owed, which a later sweep would take. So payments stay
 * paused from before the reads until the Safe has executed.
 */
export function requirePaused(paused: boolean, step: string): void {
  if (!paused) {
    throw new Error(
      `pause the contract first (--pause), and unpause it once the Safe has executed ${step}`,
    );
  }
}

const pausedCheck = (donorClaims: string) => `@bool(@get(${donorClaims} "paused()(bool)") == true)`;
const KEEP_PAUSED = "keep the contract paused until the Safe has executed this, then --unpause";

/** Why `tree` is not the one its id names on-chain, or null. Approving for another file
 * would approve more than the contract can pay, and a sweep takes all that is approved. */
export function notRegistered(
  tree: TreeFile,
  chain: { safe: string; token: string; root: string } | null,
): string | null {
  const name = `${tree.slug}.${tree.symbol}`;
  if (tree.id === null || !chain) return `${name} is not on-chain yet: --add, then --added`;
  return lower(chain.safe) === lower(tree.safe) && lower(chain.token) === lower(tree.token) &&
      chain.root === tree.root
    ? null
    : `${name} differs from tree ${tree.id} on-chain: set its root first`;
}

async function setRoot(file: string, beforeFile: string) {
  const { address, roles } = loadDeployment();
  const { blockNumber, paused } = await pausedAt(address);
  requirePaused(paused, "the new root");
  const after = loadTree(file), before = loadTree(beforeFile);
  if (after.id === null || after.id !== before.id) {
    throw new Error("both files must be the same on-chain tree");
  }
  const chain = await onchainTree(
    address,
    after.id,
    Math.max(before.leaves.length, after.leaves.length),
    blockNumber,
  );
  if (chain.root !== before.root) {
    throw new Error(`--before has root ${before.root}, the chain has ${chain.root}`);
  }
  for (const [name, t] of [["--before", before], ["the new tree", after]] as const) {
    const problems = checkTree(t);
    if (problems.length) throw new Error(`${name}: ${problems.join("; ")}`);
  }
  const changed = paidLeafChanged(chain.claimed, before, after);
  if (changed.length) throw new Error(`paid leaves would change: ${changed.join(", ")}`);
  write(
    evmlPath(`set-root-${after.symbol}`, after.slug),
    safeScript({
      safe: roles.admin,
      calls: [{
        to: address,
        sig: "setRoot(uint256,bytes32)",
        args: [String(after.id), after.root],
      }],
      checks: [
        pausedCheck(address),
        `@bool(${treeField(address, after.id, 2)} == ${after.root})`,
      ],
      origin: `DonorClaims: new root for ${after.slug}.${after.symbol}`,
    }),
  );
  console.log(KEEP_PAUSED);
  console.log("then --publish and deploy the site before --unpause: it serves the proofs");
}

async function useClaim(file: string, index: number, to: string) {
  const { address, roles } = loadDeployment();
  const tree = loadTree(file);
  if (tree.id === null) throw new Error(`${file} is not on-chain yet`);
  const problems = checkTree(tree);
  if (problems.length) throw new Error(`${file}: ${problems.join("; ")}`);
  const chain = await onchainTree(address, tree.id, tree.leaves.length);
  if (chain.root !== tree.root) {
    throw new Error(`${file} root differs from the chain's: set the root first`);
  }
  const call = adminClaimCall(address, tree, index, to, chain.claimed);
  write(
    evmlPath(`admin-claim-${tree.symbol}-${index}`, tree.slug),
    safeScript({
      safe: roles.admin,
      calls: [call],
      checks: [
        `@bool(@get(${address} "isClaimed(uint256,uint256)(bool)" ${tree.id} ${index}) == true)`,
      ],
      origin: `DonorClaims: ${
        BigInt(to) === 0n ? "return to the Safe" : `pay ${to}`
      } ${tree.slug}.${tree.symbol} #${index}`,
    }),
  );
}

/** The gifts signed for exactly this team: one transaction never pays another's. */
export function giftsFor(gifts: Gift[], slug: string, team: string): Gift[] {
  const here = gifts.filter((g) => g.slug === slug);
  const out = here.filter((g) => g.team === team);
  if (!out.length) {
    const teams = [...new Set(here.map((g) => `"${g.team}"`))].join(", ");
    throw new Error(
      `no gifts for ${slug} signed for "${team}"${teams && `; there are for ${teams}`}`,
    );
  }
  return out;
}

/**
 * adminClaim for every unpaid leaf of one initiative's gifts. The trees, not the file, say
 * who owns a leaf and how much it is: a gift whose signed leaves differ from them is refused.
 */
export function giftCalls(
  donorClaims: string,
  trees: TreeFile[],
  gifts: Gift[],
  to: string,
  masks: Map<number, bigint>,
): { calls: Call[]; paid: { id: number; index: number }[] } {
  const calls: Call[] = [], paid: { id: number; index: number }[] = [];
  const seen = new Set<string>();
  for (const g of gifts) {
    if (lower(g.contract) !== lower(donorClaims)) {
      throw new Error(`${g.account}'s gift is for another contract (${g.contract})`);
    }
    for (const t of g.tokens) {
      const name = `${g.account}'s claim ${t.id}-${t.index}`;
      const tree = trees.find((x) => x.id === t.id);
      const leaf = tree?.leaves.find((l) => l.index === t.index);
      if (!tree || !leaf) throw new Error(`${name} is not in ${g.slug}'s trees`);
      if (
        lower(leaf.account) !== lower(g.account) || leaf.amount !== t.amount ||
        tree.symbol !== t.symbol
      ) throw new Error(`${name} changed since it was signed`);
      if (seen.has(`${t.id}:${t.index}`)) throw new Error(`${name} appears twice`);
      seen.add(`${t.id}:${t.index}`);
      const mask = masks.get(t.id) ?? 0n;
      // Withdrawn by the donor after all, or paid in an earlier run.
      if ((mask >> BigInt(t.index)) & 1n) continue;
      calls.push(adminClaimCall(donorClaims, tree, t.index, to, mask));
      paid.push({ id: t.id, index: t.index });
    }
  }
  return { calls, paid };
}

async function payGifts(file: string, slug: string, team: string, to: string) {
  const { address, roles } = loadDeployment();
  const pub = client();
  if (!(await claimWindow(pub, address)).open) throw new Error("claims are closed");
  const gifts = giftsFor(
    (JSON.parse(Deno.readTextFileSync(file)) as { gifts: Gift[] }).gifts,
    slug,
    team,
  );
  const trees = treeFilesOf(slug).map(loadTree).filter((t) => t.id !== null);
  for (const t of trees) {
    const problems = checkTree(t);
    if (problems.length) throw new Error(`${t.slug}.${t.symbol}: ${problems.join("; ")}`);
    const chain = await onchainTree(address, t.id!, t.leaves.length);
    if (chain.root !== t.root) throw new Error(`${t.slug}.${t.symbol}: root differs on-chain`);
  }
  const masks = await claimedMasks(pub, address as `0x${string}`, trees);
  const { calls, paid } = giftCalls(address, trees, gifts, to, masks);
  // A gift that is all paid needs no signature any more: a Safe's stops verifying once its
  // owners change, and must not hold up the others.
  for (const g of gifts) {
    if (!g.tokens.some((t) => paid.some((p) => p.id === t.id && p.index === t.index))) continue;
    const ok = await pub.verifyMessage({
      address: getAddress(g.account),
      message: giftMessage(g),
      signature: g.signature,
    });
    if (!ok) throw new Error(`${g.account}'s signature does not verify`);
  }
  if (!calls.length) throw new Error(`every gift to ${slug} is already paid or withdrawn`);
  console.log(`${paid.length} claim(s) given to ${team}:`);
  for (const p of paid) {
    const t = gifts.flatMap((g) => g.tokens).find((x) => x.id === p.id && x.index === p.index)!;
    console.log(`  ${p.id}-${p.index}  ${tokenAmount(t.amount, t.decimals)} ${t.symbol}`);
  }
  console.log(`check that ${to} is that team's address before proposing`);
  write(
    evmlPath("pay-gifts", slug),
    safeScript({
      safe: roles.admin,
      calls,
      checks: paid.map((p) =>
        `@bool(@get(${address} "isClaimed(uint256,uint256)(bool)" ${p.id} ${p.index}) == true)`
      ),
      origin: `DonorClaims: donors' gifts to the team of ${slug}`,
    }),
  );
}

function parseDeadline(seconds: string): bigint {
  if (!/^\d+$/.test(seconds) || BigInt(seconds) === 0n || BigInt(seconds) >= 1n << 64n) {
    throw new Error("deadline must be a positive uint64 Unix timestamp in seconds");
  }
  return BigInt(seconds);
}

function setDeadline(seconds: string) {
  const cutoff = parseDeadline(seconds).toString();
  const { address, roles } = loadDeployment();
  write(
    evmlPath("set-deadline"),
    safeScript({
      safe: roles.admin,
      calls: [{ to: address, sig: "setDeadline(uint64)", args: [cutoff] }],
      checks: [`@bool(@get(${address} "deadline()(uint64)") == ${cutoff})`],
      origin: `DonorClaims: set deadline to ${cutoff}`,
    }),
  );
}

export function parseSweepIds(raw: string): bigint[] {
  if (!/^\d+(,\d+)*$/.test(raw)) throw new Error("--sweep needs comma-separated tree ids");
  const ids = raw.split(",").map((id) => BigInt(id));
  if (ids.some((id) => id >= 1n << 256n)) throw new Error("tree id exceeds uint256");
  if (new Set(ids).size !== ids.length) throw new Error("duplicate tree id in --sweep");
  return ids;
}

async function sweep(raw: string) {
  const ids = parseSweepIds(raw);
  const { address, roles } = loadDeployment();
  const pub = client();
  const contract = { address: getAddress(address), abi: CLAIMS_ABI };
  const pairs = await Promise.all(
    ids.map((id) => pub.readContract({ ...contract, functionName: "trees", args: [id] })),
  );
  const recipient = await pub.readContract({ ...contract, functionName: "sweepRecipient" });
  const call: Call = ids.length === 1
    ? { to: address, sig: "sweep(uint256)", args: [String(ids[0])] }
    : { to: address, sig: "sweepMany(uint256[])", args: [ids.map(String)] };
  write(
    evmlPath(ids.length === 1 ? `sweep-${ids[0]}` : "sweep-many"),
    safeScript({
      safe: roles.admin,
      calls: [call],
      checks: pairs.flatMap(([safe, token]) => [
        `@bool(@get(${token} "allowance(address,address)(uint256)" ${safe} ${address}) == 0)`,
        `@bool(@get(${address} "swept(address,address)(bool)" ${safe} ${token}) == true)`,
      ]),
      origin: `DonorClaims: sweep trees ${ids.join(", ")} to ${recipient}`,
    }),
  );
}

async function claimWindow(pub: PublicClient, address: string) {
  const block = await pub.getBlock();
  const deadline = await pub.readContract({
    address: getAddress(address),
    abi: CLAIMS_ABI,
    functionName: "deadline",
    blockNumber: block.number,
  });
  return { deadline, open: block.timestamp < deadline };
}

function pauseScript(pause: boolean, from: string) {
  const { address, roles } = loadDeployment();
  const who = getAddress(from);
  if (!roles.pausers.includes(who)) {
    throw new Error(`${who} is not a pauser (${roles.pausers.join(", ")})`);
  }
  write(
    evmlPath(pause ? "pause" : "unpause"),
    walletScript({
      from: who,
      calls: [{ to: address, sig: pause ? "pause()" : "unpause()", args: [] }],
      checks: [`@bool(@get(${address} "paused()(bool)") == ${pause})`],
    }),
  );
}

function loadTree(path: string): TreeFile {
  return JSON.parse(Deno.readTextFileSync(path));
}

function saveTree(path: string, tree: TreeFile) {
  Deno.writeTextFileSync(path, JSON.stringify(tree, null, 2) + "\n");
  console.log(`wrote ${path}`);
}

function treeFilesOf(slug?: string): string[] {
  const dir = TREES_DIR;
  let entries: Deno.DirEntry[];
  try {
    entries = [...Deno.readDirSync(dir)];
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) throw new Error(`no ${dir}: --pull gets the trees`);
    throw e;
  }
  return entries
    .map((e) => `${dir}/${e.name}`)
    .filter((p) => p.endsWith(".json") && (!slug || p.startsWith(`${dir}/${slug}.`)))
    .sort();
}

async function claimedMasks(
  pub: PublicClient,
  donorClaims: `0x${string}`,
  trees: TreeFile[],
  blockNumber?: bigint,
) {
  const claimed = new Map<number, bigint>();
  for (const t of trees) {
    if (t.id === null) continue;
    claimed.set(t.id, await readMask(pub, donorClaims, t.id, t.leaves.length, blockNumber));
  }
  return claimed;
}

async function tokenState(
  pub: PublicClient,
  safe: string,
  donorClaims: string,
  tokens: string[],
  blockNumber?: bigint,
) {
  const balance = new Map<string, bigint>(), allowance = new Map<string, bigint>();
  const swept = new Set<string>();
  for (const token of new Set(tokens.map(lower))) {
    const at = token as `0x${string}`;
    if (
      await pub.readContract({
        address: getAddress(donorClaims),
        abi: CLAIMS_ABI,
        functionName: "swept",
        args: [getAddress(safe), at],
        blockNumber,
      })
    ) swept.add(token);
    balance.set(
      token,
      await pub.readContract({
        address: at,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [safe as `0x${string}`],
        blockNumber,
      }),
    );
    allowance.set(
      token,
      await pub.readContract({
        address: at,
        abi: ERC20_ABI,
        functionName: "allowance",
        args: [safe as `0x${string}`, donorClaims as `0x${string}`],
        blockNumber,
      }),
    );
  }
  return { balance, allowance, swept };
}

async function add(files: string[]) {
  const { address, roles } = loadDeployment();
  const trees = files.map(loadTree);
  const before = await client().readContract({
    address: address as `0x${string}`,
    abi: CLAIMS_ABI,
    functionName: "treeCount",
  });
  // The trees get ids before … before + n − 1; --added reads them from the events.
  const checks = [
    `@bool(@get(${address} "treeCount()(uint256)") == ${before + BigInt(trees.length)})`,
  ];
  write(
    evmlPath("add", trees[0].slug),
    safeScript({
      safe: roles.admin,
      calls: addCalls(address, trees),
      checks,
      origin: `DonorClaims: add ${trees.map((t) => `${t.slug}.${t.symbol}`).join(", ")}`,
    }),
  );
}

async function added(files: string[]) {
  const { address, block } = loadDeployment();
  const pub = client();
  const logs = await pub.getLogs({
    address: address as `0x${string}`,
    event: TREE_ADDED,
    fromBlock: BigInt(block),
    toBlock: "latest",
  });
  for (const file of files) {
    const t = loadTree(file);
    const hit = logs.filter((l) =>
      l.args.root === t.root && l.args.label === t.slug &&
      lower(l.args.token!) === lower(t.token) &&
      lower(l.args.safe!) === lower(t.safe)
    );
    if (hit.length !== 1) {
      throw new Error(`${file}: ${hit.length} matching TreeAdded events, expected 1`);
    }
    const id = Number(hit[0].args.id);
    const [safe, token, root] = await pub.readContract({
      address: address as `0x${string}`,
      abi: CLAIMS_ABI,
      functionName: "trees",
      args: [BigInt(id)],
    });
    if (lower(safe) !== lower(t.safe) || lower(token) !== lower(t.token) || root !== t.root) {
      throw new Error(`${file}: tree ${id} on-chain differs (root changed since?)`);
    }
    saveTree(file, { ...t, id });
  }
}

/** A tree without the notes of the claim list's review, which are not for the public. */
const withoutNotes = (t: TreeFile): TreeFile => ({
  ...t,
  leaves: t.leaves.map((l) => ({ ...l, note: "" })),
});

/** The one file the site reads the trees from: every tree on-chain, none left out. */
export function publishedTrees(trees: TreeFile[], treeCount: number): string {
  requireUniquePairs(trees);
  const sorted = [...trees].sort((a, b) => a.id! - b.id!);
  for (let id = 0; id < Math.max(treeCount, sorted.length); id++) {
    if (sorted[id]?.id !== id || id >= treeCount) {
      throw new Error(
        `the ${sorted.length} tree file(s) with an id are not the ${treeCount} trees on-chain: ` +
          "--pull or --added first",
      );
    }
  }
  return JSON.stringify(sorted.map(withoutNotes)) + "\n";
}

/** Puts the on-chain trees on IPFS, and their CID in the deployment file: the tree files
 * name the donors, and stay out of git. */
async function publish() {
  const jwt = pinataJwt("--publish uploads the trees");
  const deployment = loadDeployment();
  const trees = treeFilesOf().map(loadTree).filter((t) => t.id !== null);
  const count = await client().readContract({
    address: getAddress(deployment.address),
    abi: CLAIMS_ABI,
    functionName: "treeCount",
  });
  const text = publishedTrees(trees, Number(count));
  for (const t of trees) {
    const problems = checkTree(t);
    if (problems.length) throw new Error(`${t.slug}.${t.symbol}: ${problems.join("; ")}`);
    const wrong = notRegistered(t, await onchainTree(deployment.address, t.id!, t.leaves.length));
    if (wrong) throw new Error(wrong);
  }
  const cid = await uploadText(text, "claim-trees.json", jwt);
  write(DEPLOYMENT_FILE, JSON.stringify({ ...deployment, trees: cid }, null, 2) + "\n");
  console.log(`${trees.length} tree(s) at ipfs://${cid}: commit ${DEPLOYMENT_FILE}`);
}

/** Writes the published trees back as tree files, on a machine that has none. */
async function pull() {
  const { trees: cid } = loadDeployment();
  if (!cid) throw new Error(`${DEPLOYMENT_FILE} names no trees: nothing was published`);
  const trees = JSON.parse(await readIpfs(cid, IPFS_GATEWAYS)) as TreeFile[];
  const missing: TreeFile[] = [];
  for (const t of trees) {
    let mine: TreeFile;
    try {
      mine = loadTree(treePath(t));
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
      missing.push(t);
      continue;
    }
    // The same tree here is kept: it has the notes.
    if (JSON.stringify(withoutNotes(mine)) !== JSON.stringify(t)) {
      throw new Error(`${treePath(t)} differs from the published tree: move it away first`);
    }
  }
  for (const t of missing) write(treePath(t), JSON.stringify(t, null, 2) + "\n");
}

async function approve(slug: string) {
  const { address } = loadDeployment();
  const pub = client();
  if (!(await claimWindow(pub, address)).open) throw new Error("donor claims are closed");
  const files = treeFilesOf(slug).map(loadTree);
  if (!files.length) throw new Error(`no tree files for ${slug}`);
  const safe = files[0].safe;
  if (files.some((t) => lower(t.safe) !== lower(safe))) {
    throw new Error(`${slug}'s trees name more than one Safe`);
  }
  const { blockNumber, paused } = await pausedAt(address);
  const chain = await tokenState(pub, safe, address, files.map((t) => t.token), blockNumber);
  const trees = files.filter((t) => !chain.swept.has(lower(t.token)));
  if (!trees.length) throw new Error(`all Safe/token pairs for ${slug} have been swept`);
  // With nothing approved, nobody can be paid before the Safe executes.
  const again = trees.some((t) => (chain.allowance.get(lower(t.token)) ?? 0n) > 0n);
  if (again) requirePaused(paused, "the new approval");
  for (const t of trees) {
    const problems = checkTree(t);
    if (problems.length) throw new Error(`${t.slug}.${t.symbol}: ${problems.join("; ")}`);
    const onchain = t.id === null
      ? null
      : await onchainTree(address, t.id, t.leaves.length, blockNumber);
    const wrong = notRegistered(t, onchain);
    if (wrong) throw new Error(wrong);
  }
  const claimed = await claimedMasks(pub, address as `0x${string}`, trees, blockNumber);
  const rows = statusRows(trees, { claimed, ...chain });
  const unpaid = new Map(rows.map((r, i) => [lower(trees[i].token), r.owed]));
  const { balance, allowance } = chain;
  const weth = trees.find((t) => t.symbol === "WETH");
  // Only trees with native ETH donations get ETH wrapped; WETH donations are already WETH.
  const wrapWei = weth && BigInt(weth.wrapWei) > 0n
    ? wrapAmount(unpaid.get(lower(weth.token)) ?? 0n, balance.get(lower(weth.token)) ?? 0n)
    : 0n;
  const calls = approveCalls({ donorClaims: address, trees, unpaid, allowance, wrapWei });
  const checks = [
    ...(again ? [pausedCheck(address)] : []),
    ...approveChecks(safe, address, unpaid),
  ];
  write(
    evmlPath("approve", slug),
    safeScript({ safe, calls, checks, origin: `DonorClaims: approve ${slug}` }),
  );
  if (again) console.log(KEEP_PAUSED);
}

async function status(files: string[]) {
  const { address } = loadDeployment();
  const pub = client();
  const { deadline, open } = await claimWindow(pub, address);
  console.log(`unswept claims ${open ? "open" : "closed"}; deadline ${deadline} (Unix seconds)`);
  const trees = (files.length ? files : treeFilesOf()).map(loadTree);
  const claimed = await claimedMasks(pub, address as `0x${string}`, trees);
  const bySafe = new Map<string, TreeFile[]>();
  for (const t of trees) bySafe.set(lower(t.safe), [...(bySafe.get(lower(t.safe)) ?? []), t]);
  let short = 0;
  for (const [safe, group] of bySafe) {
    const chain = await tokenState(pub, safe, address, group.map((t) => t.token));
    for (const r of statusRows(group, { claimed, ...chain })) {
      if (r.swept || !open) {
        console.log(
          `${r.slug}.${r.symbol}  tree ${r.id ?? "-"}  ${
            r.swept ? "SWEPT" : "CLOSED"
          }  Safe holds ${r.balance}  approved ${r.allowance}`,
        );
        continue;
      }
      if (r.short) short++;
      console.log(
        `${r.slug}.${r.symbol}  tree ${r.id ?? "-"}  paid ${r.paid}/${r.leaves}  owed ${r.owed}  ` +
          `Safe holds ${r.balance}  approved ${r.allowance}${r.short ? "  SHORT" : ""}`,
      );
    }
  }
  if (short) console.log(`${short} tree(s) short: the Safe holds or approved less than it owes`);
}

/** "_" too: left alone, the parser reads an address as a rounded number. */
export function readArgs(argv: string[]) {
  const args = parseArgs(argv, {
    boolean: ["deploy", "add", "added", "publish", "pull", "status", "pause", "unpause"],
    string: [
      "admin",
      "pauser",
      "sweep-recipient",
      "deadline",
      "from",
      "deployed",
      "approve",
      "set-root",
      "set-deadline",
      "sweep",
      "before",
      "admin-claim",
      "pay-gifts",
      "slug",
      "team",
      "to",
      "_",
    ],
  });
  return { ...args, _: args._ as string[] };
}

if (import.meta.main) {
  const args = readArgs(Deno.args);
  if (args.deploy) {
    if (!args.admin || !args.pauser || !args["sweep-recipient"] || !args.deadline) {
      throw new Error("--deploy needs --admin, --pauser a,b, --sweep-recipient and --deadline");
    }
    await deploy(
      args.admin,
      args.pauser.split(","),
      args["sweep-recipient"],
      parseDeadline(args.deadline),
    );
  } else if (args.deployed) {
    await deployed(args.deployed);
  } else if (args.add) {
    await add(args._);
  } else if (args.added) {
    await added(args._);
  } else if (args.publish) {
    await publish();
  } else if (args.pull) {
    await pull();
  } else if (args.approve) {
    await approve(args.approve);
  } else if (args.status) {
    await status(args._);
  } else if (args["set-deadline"] !== undefined) {
    setDeadline(args["set-deadline"]);
  } else if (args.sweep !== undefined) {
    await sweep(args.sweep);
  } else if (args["set-root"]) {
    if (!args.before) throw new Error("--set-root needs --before <the tree file now on-chain>");
    await setRoot(args["set-root"], args.before);
  } else if (args["admin-claim"]) {
    const [index, to] = args._;
    if (index === undefined || !to) throw new Error("--admin-claim <file> <index> <to | 0x0>");
    await useClaim(args["admin-claim"], Number(index), to);
  } else if (args["pay-gifts"]) {
    if (!args.slug || !args.team || !args.to) {
      throw new Error("--pay-gifts needs --slug, --team and --to");
    }
    await payGifts(args["pay-gifts"], args.slug, args.team, args.to);
  } else if (args.pause || args.unpause) {
    if (!args.from) throw new Error("--pause/--unpause needs --from <a pauser's address>");
    pauseScript(!!args.pause, args.from);
  } else {
    console.error("see the usage at the top of scripts/claims-deploy.ts");
    Deno.exit(1);
  }
}
