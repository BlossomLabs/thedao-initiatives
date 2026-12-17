# Donor claims: design

A claims contract that lets donors take back what they gave to initiatives that
the vote did not fund. The money stays in each initiative's Safe until a donor
claims it. This covers the contract, the tree builder, the deploy script, and the
site's withdrawal box and page ([The site](#the-site)). The first trees are thatsRekt's; more initiatives are added later,
tree by tree, to the same contract.

## Why

S-Tier and A-Tier have settled. The 97 initiatives that neither funded nor covered
still hold donations in their own Safes (the site's 116 less the 19 settled).
Donors should get that money back, with their own wallet proving the claim is
theirs, and with no need to collect the money into one contract first.

On 2026-12-10 that was 117 donations from 89 donors to pay back, about $8.49k when
given, in 47 (initiative, token) pairs; the largest has 12 donors. Tokens: USDC,
USDS, DAI, USDT, ZCHF, and 0.60 ETH in native ETH.

## Goals

- One contract for every claim, with one Merkle tree per (Safe, token) pair.
- The donor claims from the address that gave: `msg.sender` is the leaf's
  account. A Safe or smart wallet claims by calling from itself.
- The money stays in the initiative Safes. Each Safe approves this contract for
  the tree's token, and a claim pulls from that Safe with `transferFrom`.
- A root can be replaced at once without undoing paid claims, so a claim can
  be moved to a new address.
- An admin can use any unpaid claim: pay it to an address of their choice, or
  return it to its Safe.
- Payments can be paused at any moment.
- Cheap claims.
- New trees can be added while claims are open for their Safe and token. We
  start with thatsRekt.

## Deadline and closeout

All trees share an onchain deadline. The deployment script supplies the initial deadline
with `--deadline` (1817078400 for the planned deployment, the end of Jul 31, 2027 UTC).
The admin Safe can shorten or extend the deadline at any time. At the cutoff, donor
and admin claims, new trees and root changes close. Extending the deadline into the
future reopens them for every unswept Safe/token pair. `--set-deadline <unix seconds>`
prepares the admin Safe transaction.

After the cutoff, `--sweep <tree id>` prepares a call that sends the registered Safe’s
entire current allowance for that token to `sweepRecipient`. The deployer sets this
immutable address with `--sweep-recipient`. The planned recipient is the Operational
Safe (`0x5256d6d94eD14667fa1661a99F5B142B1e051B8e`). Each Safe should approve only eligible funds, keeping unrelated
or held amounts outside the allowance. The sweep needs no donor proofs and leaves
the donor claim bitmap intact. A zero allowance or a failed token transfer reverts.
Pass a comma-separated list such as `--sweep 0,1,3` to sweep multiple pairs in one
transaction. Any failure reverts the entire batch. Each successful sweep permanently
closes the tree for that Safe and token, even if the
Safe approves the contract again. Other tokens in the same Safe and the same token in
other Safes remain eligible for a deadline extension. Pausing also stops sweeps.
`DeadlineChanged` records each edit, and `Swept` records the Safe, token and amount.

## Non-goals

- Native ETH. An approval cannot pull it. A Safe that holds ETH to return wraps
  it to WETH first, or sends it by hand.
- Topping up a claim that was already paid. More money for the same donor is a
  direct transfer.
- Letting donors move their own claim, or claims sent by someone else (no
  relayer).
- Delays on new roots.

## Anti-goals

- The contract never holds money.
- A root change never undoes or repeats a payment that already happened.
- Nobody can pull more from a Safe than that Safe approved.

## Approaches considered

1. **One leaf per donor with a list of tokens** (claim everything at once).
   Rejected: only 1 of the donors gave more than one token, and a fixed leaf
   shape is simpler to build, check and fix.
2. **Cumulative amounts per claim** (the contract stores what was paid and pays
   the difference, as in Morpho's URD). Rejected by the user: top-ups are
   unlikely, and a bitmask is cheaper.
3. **Chosen: one tree per (Safe, token), used flags per tree indexed by
   leaf number, and the money pulled from the Safe's approval.**

Also weighed (2026-12-10, measured in Foundry): storing every claim on-chain
instead of in trees, and a hybrid (on-chain lists for groups of 3 or fewer). For
the 113 claims all three cost within 8% of each other (adding + claiming,
18.5M–20.0M gas); a one-leaf tree costs about what one stored claim does, and
a tree's cost doesn't grow with its size. Kept Merkle trees: the code exists and
it scales to bigger rounds.

## Contract: `DonorClaims`

`vote/contracts/DonorClaims.sol`, with solc 0.8.28 and OpenZeppelin 5.7.0
(`AccessControl`, `Pausable`, `SafeERC20`, `MerkleProof`, `BitMaps`), like the other vote
contracts.

### Storage

```solidity
struct Tree {
    address safe;     // where the money is, and the approval comes from
    address token;    // the ERC-20 paid out
    bool swept;       // packed with token in one storage slot
    bytes32 root;     // replaceable while claims are open
    BitMaps.BitMap claimed;
}
Tree[] private _trees;  // id = position in the array
mapping(bytes32 => uint256) private _treeIdPlusOne; // hash of (safe, token) to id + 1
```

### Leaves

`keccak256(bytes.concat(keccak256(abi.encode(uint256 index, address account, uint256 amount))))`,
the double-hashed leaf of OpenZeppelin's `StandardMerkleTree` with
`["uint256", "address", "uint256"]`. The Safe and token come from the tree. Any
index works; leaves past 255 use further words of flags. Measured: about 350 gas
more per claim than one fixed word, about 2k less per `addTree`.

**Rule for anyone who builds a new root for a tree:** an index keeps its
meaning. A claim moved to a new address keeps its index with the new account.
New claims get new indexes. A bit already set stays set whatever the new root
says, so a paid claim can never be paid again.

### Roles

Through `AccessControl`:

| Role | Can |
|---|---|
| `DEFAULT_ADMIN_ROLE` (the admin) | `addTree`, `setRoot`, `adminClaim`, `setDeadline`, `sweep`, `sweepMany`; grant and revoke roles |
| `PAUSER_ROLE` | `pause`, `unpause` |

The constructor takes `(address admin, address[] pausers, address recipient, uint64 initialDeadline)`.
It rejects zero addresses and a zero deadline. The deployer keeps no role.

For the first deployment (decided 2026-12-10): the admin is the thatsRekt Safe
`0x558f…271c` (3 of 5 owners); the pausers are sem-the-bee.eth `0xf632…05cF` and
griff.eth `0x8393…0780`, both wallets (EIP-7702 accounts) that send their own
transactions.

### Functions

- `addTree(address safe, address token, bytes32 root, string label) returns (uint256 id)`
  (admin). Rejects a zero Safe or token and a previously registered pair, including a swept pair. The label (the initiative's slug)
  appears only in the event.
- `setRoot(uint256 id, bytes32 root)` (admin). Replaces the root at once.
  The used flags are kept.
- `claim(uint256 id, uint256 index, uint256 amount, bytes32[] proof)` (anyone,
  not paused). Builds the leaf from `msg.sender`, checks the bit and the proof,
  sets the bit, then `safeTransferFrom(safe, msg.sender, amount)`.
- `claimMany(Claim[] calldata claims)` with `Claim {id, index, amount, proof}`
  (not paused): `claim` for each item, every leaf the caller's own. If one fails,
  the whole call reverts.
- `adminClaim(uint256 id, uint256 index, address account, uint256 amount, bytes32[] proof, address to)`
  (admin, not paused). Checks the proof for `account`'s leaf and the bit,
  sets the bit, then `safeTransferFrom(safe, to, amount)`. **`to == address(0)`
  means the tree's own Safe**: the money stays where it is and the transfer
  uses up `amount` of the Safe's approval. Like any payment, it reverts if the
  Safe does not hold the amount.
- `sweep(uint256 id)` and `sweepMany(uint256[] ids)` (admin, after the deadline, while unpaused).
  Each tree must have a positive allowance and may be swept once.
- `pause()` and `unpause()` (pauser).
- Views: `isClaimed(id, index)` and `treeCount()`.

Before paying, `claim` screens the caller and `claimMany` screens the caller once for
the whole batch. For `adminClaim`, the contract screens only the resolved payout
address, including the tree’s Safe when `to` is zero. A listed recipient or a failed
oracle read reverts the call before any leaf is consumed. The contract reads
`isSanctioned(address)` from the Ethereum mainnet
[RedStone Sanctions Oracle](https://docs.redstone.finance/docs/stage1-market-data/sanctions-oracle/).

A rejected claim leaves the Safe’s allowance intact. When a claim is held, the Safe
must exclude that amount from its allowance before sweeping. Operators still screen
senders and proposed address changes when preparing the claim list.

The bit is set before the transfer (checks, then effects, then the call).

### Events

- `TreeAdded(uint256 indexed id, address indexed safe, address indexed token, bytes32 root, string label)`
- `RootSet(uint256 indexed id, bytes32 root)`
- `DeadlineChanged(uint64 oldDeadline, uint64 newDeadline)` after updating the deadline.
- `Swept(address indexed safe, address indexed token, uint256 amount)` for each swept tree.
- `Claimed(uint256 indexed id, uint256 index, address indexed account, address to, uint256 amount, bool byAdmin)`

### Errors

`TreeAlreadyExists`, `UnknownTree`, `AlreadyClaimed`, `InvalidProof`, `ZeroAddress`,
`ZeroDeadline`, `ClaimsClosed`, `ClaimsStillOpen`, `PairSwept`, `NothingToSweep`, `SanctionedRecipient(address)`,
plus OpenZeppelin's role, pause and `SafeERC20` errors.

## Claim list: `claims.json`

The tree builder's input, kept out of the repo. It holds one entry per
(initiative, token, donor) to pay back, with amounts in raw token units:

```json
{ "slug": "...", "safe": "0x...", "token": "USDC", "tokenAddress": "0x...",
  "account": "0x...", "amount": "287000000", "donations": ["0x<tx>", ...],
  "note": "comes forward: BitGo custody wallet", "native": false }
```

- Excluded senders are left out. Donors who must come forward are kept, with a note.
- One donor's donations to one initiative in one token are added up into one amount.
- Swapped ETH is paid in DAI, pro rata to the ETH each donor gave, rounded down to a
  raw unit so the leaves never add up to more than the Safe holds.
- Native ETH becomes WETH, with `native: true`: that Safe wraps it before
  approving (see the deploy script).

The claim list is reviewed by hand before any tree is built from it. The
builder only reads it.

## Tree builder: `scripts/claim-trees.ts`

`deno task claim-trees`. It builds OpenZeppelin's `StandardMerkleTree` (leaf
types `["uint256", "address", "uint256"]`, same layout, same roots and proofs) in
about 40 lines on viem. The `@openzeppelin/merkle-tree` package itself is not used:
it pulls in `@metamask/utils` and `uuid` 9, which CI's `deno audit` rejects.

- `--build <claims.json> --slug <slug>[,<slug>…]` writes one file per
  (initiative, token) to `vote/claims/trees/<slug>.<TOKEN>.json`. The files name the
  donors, so git ignores the folder and `--publish` (below) puts them on IPFS:

  ```json
  { "slug": "...", "safe": "0x...", "token": "0x...", "symbol": "WETH",
    "id": null, "root": "0x...", "total": "91854050000000000",
    "leaves": [ { "index": 0, "account": "0x...", "amount": "...",
                  "proof": ["0x..."], "donations": ["0x<tx>"], "note": "" } ] }
  ```

  `id` is filled in by the deploy script once the tree is on-chain. Proofs are
  stored with each leaf, for the site. Building a tree that already
  has a file refuses: use `--move` or `--append`.
- `--move <tree file> <index> <new account>` rewrites that leaf's account and
  rebuilds the root and proofs. Every other index is unchanged.
- `--append <tree file> <account> <amount>` adds a leaf at the next index.
- Every run checks: indexes are 0…n−1, no account appears twice
  in a tree, and the total is the sum of the leaves. It prints each tree's root,
  leaf count and total.

The builder never reads the chain. It cannot know which leaves are paid: the
deploy script checks that before a new root goes up.

## Deploy script: `scripts/claims-deploy.ts`

`deno task claims-deploy`, Deno with viem like `scripts/vote-deploy.ts`. It
holds no key and sends nothing: every transaction, the deployment included, is
an EVML script that the user runs in the EVMcrispr terminal. The deploy script
writes those scripts and reads the chain to check the results.

Each script goes in `vote/claims/evml/<date>-<step>-<slug>.evml`:

```evml
load safe
load sim

set $claims 0x…   # DonorClaims
set $safe 0x…      # the Safe that sends it

# Rehearsal: the same calls on a fork, as one owner of the Safe.
sim:fork --as <owner> (
  safe:propose $safe ( …calls… )
  # reads that check the result, e.g. @get($claims "isClaimed(uint256,uint256)(bool)" …)
)

# The real proposal, for the owners to confirm and execute.
safe:propose $safe ( …calls… ) --origin "DonorClaims: <step> <slug>"
```

The rehearsal and the proposal list the same calls, and the script generates
both from one list. Each script is checked in EVMcrispr before anyone proposes
it: first parsed, then the fork rehearsal runs. Script tests parse every kind of
script the deploy script writes.

- `--deploy --admin 0x… --pauser 0x…,0x…`: writes the deploy
  EVML script, run from the user's own wallet (no Safe):

  ```evml
  load contracts
  load sim

  set $build @contracts:solidity("ipfs://<CID of the source>" version:0.8.28 runs:200 evm:cancun via-ir:true contract:DonorClaims)

  # Rehearsal on a fork: deploy, check the roles, check the source verifies.
  sim:fork (
    contracts:deploy $claims $build --constructor "…" --constructor-args […]
    # @get … hasRole(…) for each holder, and none for the deploying wallet
    contracts:verify $claims --source $build --constructor "…" --constructor-args […]
  )

  contracts:deploy $claims $build --constructor "…" --constructor-args […]
  contracts:verify $claims --source $build --constructor "…" --constructor-args […]
  ```

  EVMcrispr compiles the contract once and both steps take the result, so the script
  holds no bytecode to trust and what is verified is what was deployed.
  `--deploy` uploads `DonorClaims.sol` to IPFS (`PINATA_JWT`) with its OpenZeppelin
  imports pinned to the version in `vote/package.json`, computes the CID itself, and
  takes the compiler settings from `vote/foundry.toml`. A test fails when the contract
  no longer matches the committed script: run `--deploy` again. The constructor takes
  the role holders, so the deployer keeps no role.
- `--deployed 0x…`: checks the code, the roles (one admin, the pausers, no other grant) and
  `treeCount() == 0`, then writes the address to
  `vote/deployments/claims-mainnet.json`. Later steps read it from there.
- `--add <tree files…>`: an EVML script for the admin Safe with one `addTree` per tree
  (label = slug). Refuses a tree that already has an `id`.
- `--added <tree files…>`: reads the `TreeAdded` events, writes each tree's
  `id` into its file, and checks the safe, token and root on-chain.
- `--publish`: puts every on-chain tree, checked against its root on-chain, in one file on
  IPFS (`PINATA_JWT`), and its CID in `vote/deployments/claims-mainnet.json`. Refuses when a
  tree on-chain has no file here. The review's notes are left out. `--pull` writes the files back from that CID.
- `--approve <slug>`: an EVML script for that initiative's Safe: `WETH.deposit` for the
  native ETH still owed beyond the WETH the Safe already holds (if any), then
  `approve(DonorClaims, amount)` for each token, where the amount is what its
  trees still owe. The rehearsal checks each allowance and that the Safe holds
  enough. The admin Safe and the pausers come from the deployment file.
  Each tree file must be the registered tree, with the root on-chain now.
  A second approval is only written while the contract is paused: a donor who
  withdrew between the script and its execution would leave more approved than is
  owed, and a later sweep takes all that is approved. Unpause once the Safe has
  executed. The first approval needs no pause, since nothing can be paid before it.
- `--set-root <tree file> --before <tree file now on-chain>`: checks that both
  files' roots and proofs follow from their leaves, that `--before`'s root is the
  one on-chain, and
  on-chain that every paid leaf has the same index, account and amount as in the
  file, then writes an EVML script with `setRoot` for the admin Safe.
  Refuses if a paid leaf was changed, and unless the contract is paused: a leaf
  paid before the Safe executes would leave its new owner with nothing. Unpause once
  the Safe has executed, and the site is deployed after `--publish`: the site
  serves the proofs, and the old ones no longer match.
- `--admin-claim <tree file> <index> <to>` (`to` = `0x0` returns the claim to
  the Safe): checks the leaf is unpaid, then writes an EVML script with
  `adminClaim` and the leaf's proof for the admin Safe.
- `--pay-gifts <gifts.json> --slug <slug> --team "<team>" --to <address>`: the
  download of Admin → Donor withdrawals. Takes only the gifts signed for
  exactly that team. Checks every donor's signature and that each
  signed claim is still the tree's, skips the paid ones, then writes one EVML
  script with an `adminClaim` per claim to the team's address.
- `--pause` and `--unpause` `--from <pauser>`: an EVML script run from that
  pauser's own wallet (rehearsed as it on a fork, then sent).
- `--status [<tree files…>]`: for each tree, the leaves paid, the amount still
  owed, the Safe's balance and its approval. Flags a tree whose Safe holds or
  approved less than what is still owed.

### The site

An admin opens withdrawals per initiative, on Admin → Donor withdrawals. The switch is a
flag on the initiative in KV (`withdrawalsOpen`), which its card and the cached board carry.
It shows the withdrawal box and ends donations and pledges, so it can only be turned on once
the Safe holds and has approved all that is still owed. Turning it off hides the box; the
contract itself still pays.

The contract's address and the trees' CID come with the code, in
`vote/deployments/claims-mainnet.json`. The API reads the trees from IPFS once per process
and checks them against the CID; while it can't, withdrawals answer 503 and signing in goes
on. Commit what `--deployed` and `--publish` wrote and deploy the site before opening. The copy says
"withdraw" and "returning"; "claim" is for the contract and its tools.

- **The box** takes the place of donating and pledging on the initiative's page. The
  donor withdraws every token in one transaction (`claim` or `claimMany`, after a dry
  run) or gives it all to the team, or to TheDAO without one. It also says when withdrawals are paused, when the
  Safe has not approved enough yet, on the last day, and once closed.
- **`/withdrawals`** lists every donation of the connected wallet, with one button to
  withdraw everything. The account menu links to it only for a wallet with donations
  here, withdrawn already or not (`hasWithdrawals` in `/api/auth/me`, so nobody else
  asks for anything), with a chip of how many initiatives still wait for a decision.
- **Giving to the team** is a signed message, free for the donor. It moves nothing:
  the site keeps it (`["donor_gift", …]`, in backups), the admin Safe pays later with
  `--pay-gifts`, and the donor can still withdraw until then. A Safe signs
  through EIP-1271.
- **Giving to TheDAO** takes its place where there is no team (an RFP): the same signed
  message, with no payment to make. What is left at the deadline goes to TheDAO with the
  sweep, and the donor can still withdraw until then.
- **Money stops coming in**: the API refuses new donations and pledges to an initiative
  whose withdrawals are open.
- **Reads**: paid, paused, deadline, allowance and balance come from one multicall;
  who was paid and when, from the `Claimed` logs.

### First use: thatsRekt

Safe `0x558f…271c`. Four trees:

| Tree | Leaves |
|---|---|
| USDS | donor C (a Safe): 1,000 |
| USDC | donor C: 287 (sent in the same transaction, never credited by the site) |
| DAI | donor B: 2 |
| WETH | donor A: 0.00185405; donor C: 0.09 (both sent as native ETH, wrapped by the Safe) |

The order: deploy, `--build --slug thatsrekt-evm-exploit-alerts-for-the-public-good`,
`--add`, the admin Safe runs that EVML script, `--added`, `--approve`,
the Rekt Safe runs its EVML script, `--status`. Donor C is a Safe, so its owners claim by
sending a Safe transaction.

## Operations (outside the contract)

- Each Safe approves exactly its tree's total, not the maximum. That keeps the
  most a bug or a stolen admin key could take to what is owed, and lets a
  returned claim lower the approval.
- Each Safe can stop its own payouts at any time by setting its approval to 0.
- Senders that are not donors are left out of the trees: the Uniswap v4
  PoolManager, the LaunchGuardHook and the ZKFUND token's sell tax, all into the
  ZKNOX Safe. Five donations sent through a BitGo custody wallet, the Relay
  router or the Starknet bridge go in the trees under the sending address, and
  the admin pays them with `adminClaim` once the donor gives an address they
  control.
- A return to the Safe (`to == 0`) logs a Safe-to-Safe `Transfer`. The site's
  donation scanners should skip transfers where sender and receiver are the
  same Safe.

## Tests (Foundry, `vote/test/DonorClaims.t.sol`)

- A claim pays the leaf's account from the Safe, and the approval drops.
- The wrong sender, a wrong amount and a bad proof all revert.
- A second claim of the same leaf reverts.
- `claimMany` across two trees and two tokens; a failing item reverts the whole call.
- A new root moves an unpaid claim to a new address, which can then claim. A
  paid claim stays paid under the new root, and the old address can no longer
  claim a moved leaf.
- `adminClaim` pays to a chosen address; with `to == 0` it lowers the approval
  and the Safe's balance doesn't change; it reverts when the Safe lacks the money.
- Pausing stops `claim`, `claimMany` and `adminClaim`; unpausing restores them.
- Roles: each function rejects callers without its role.
- Missing or too small approval reverts; leaves at 256 and 1,000 pay once each,
  their flags land in words 1 and 3, and a new root keeps them.
- USDT-style tokens with no return value (a mock), through `SafeERC20`.
- Gas snapshots for single and batched claims, two individual sweeps, and one two-tree sweep.

Tests build small trees in Solidity with the same leaf encoding.

Script tests (`deno test`): the builder's roots and proofs match those recorded
from `@openzeppelin/merkle-tree@1.0.8` for trees of 1 to 300 leaves, every proof
checks against its root the way `MerkleProof` does, and the contract's leaf encoding
matches
(a Foundry test reads a fixture tree written by the builder). `--move` keeps the
other indexes, the checks reject duplicates, and a 300-leaf tree checks clean.

## Left to the builder

- Function and variable names beyond those above, NatSpec, and test layout.
- How the scripts lay out their output, within the flags above.
