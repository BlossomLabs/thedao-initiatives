# The vote's change log and its API (#155)

Dec 1, 2026. Issue: https://github.com/BlossomLabs/thedao-initiatives/issues/155

#155 is the API only. The Telegram channel that follows the log has its own design
([the channel](./2026-11-28-telegram-ballot-feed-design.md)), built separately; so has the timeline
page ([the timeline](./2026-11-28-vote-changes-timeline-design.md)).

## What changes, in one paragraph

A job on the server checks the round once a minute, replays what is new and writes every change to
TheDAO's ballot into a **change log**: when it happened, what caused it and which initiatives moved.
The log is public through the API. A replay resumes from a checkpoint of finalized blocks. If a
later replay shows a block was reorganised away, the log is corrected.

## What a change is

A **change** is one moment at which TheDAO's ballot (each initiative's tier and award, settled or
live) differs from the ballot just before it. Every change goes in the log, also one with only
tier-to-tier moves or award amounts. A tier settling is always a change.

## Causes

The replay reads four things: ballots, each initiative's ask, the pool and the withdrawn flags.
Every cause is one of the rows below, told apart by the logs in the block where the change landed.

| Cause                       | How it is recognised                                                      | In words                                               |
| --------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------ |
| New voter                   | `BallotRecorded`, the badge's first                                       | A new voter sent a ballot                              |
| Changed ballot              | `BallotRecorded`, not the first                                           | A voter changed their ballot                           |
| Ballot taken back           | `RegistrationRevoked`, or a burn on the badge contract                    | A ballot was taken back                                |
| Ballot back                 | a mint back to the wallet the badge was burned from                       | A ballot counts again                                  |
| Donation                    | Ask went down; a transfer into the initiative's account in that block     | Donation: 0x12ab…9f3c gave $5,000 to Foo               |
| Pledge                      | `PledgeSet` for the initiative; amount above the pledge's previous amount | Pledge: Acme pledged $20,000 to Foo                    |
| Pledge lowered or cancelled | `PledgeSet`; amount below the previous one, or zero                       | Acme's pledge to Foo was lowered to $5,000 / cancelled |
| Goal changed                | `InitiativeConfigured` with another `goalUsd`                             | Foo's goal changed from $80,000 to $60,000             |
| Account changed             | `InitiativeConfigured` with another `account`                             | Foo's account changed                                  |
| Money left the account      | Ask went up; no round log for the initiative in that block                | $3,000 left Foo's account                              |
| Swap or wrap                | Money out of and into the account in one transaction, or a WETH `Deposit` | Foo's account received 12,000 DAI from a swap          |
| Pool changed                | `PoolUsdSet`                                                              | The pool changed from $1.0M to $1.2M                   |
| Withdrawn / brought back    | `InitiativeWithdrawn`                                                     | Foo was withdrawn from the vote / brought back         |
| Tier settled                | The tier's cutoff passed (no transaction)                                 | S-Tier settled                                         |

Details:

- **Donor.** The sender of the transfer. A block with transfers from several senders to the same
  initiative says "donations of $X" with no address. The address links to the transaction.
- **Donation amount.** The drop in the initiative's ask at that block: what the round counted.
- **Pledge name.** The `company` of the site's pledge row whose `pledgeChainId(id)` equals the log's
  `pledgeId`. No row found (a test pledge, a pledge signed outside the site): "a pledge of $X".
- **Swaps and TWAPs are not donations.** A Safe may wrap its ETH and sell it through CoW in parts,
  an hour or more apart. The round does not count WETH, so the ask goes up by all of it at the wrap
  and down again as each part's DAI arrives; the results follow the chain and say so. The wrap is
  found by WETH's `Deposit` log for the account: "Foo's account wrapped 8 ETH, which the round
  doesn't count". A part is a transaction that moves a token out of the account and a counted
  currency in: "Foo's account received 12,000 DAI from a swap". A swap between two counted
  currencies says what the ask moved by. None names a donor, and the settlement contract is never
  one. The test for a swap is the donation feed's (`ownSwap` in `api/chain/verify.ts`), so the feed
  and the change log never disagree: a CoW `Trade` whose owner is the account, or a transaction the
  Safe ran itself that also sends a token out before its execution ends, sends ETH in its own call
  (or its MultiSend's) or unwraps WETH. A donor's own CoW order that pays the account is a donation,
  and so is a claim the Safe runs that sends nothing out. The initiative's page shows one row per
  swap among its donations, a TWAP's parts as one (`shared/swaps.ts`), and counts none of them.
- **Several causes in one block** are all listed, in the order above.
- **An ask change with no log to explain it keeps the kind `ask`**: never a donation or a pledge.

### Prices

Neither the replay nor this job watches price feeds. The replay reads each ask at the blocks it
samples for other reasons, at whatever the price is there. If a price move tips an initiative, the
move shows at the next block where something happened and is announced with that block's causes. The
site's "last change" note already behaves this way.

### Config that cannot move anything

Not a cause, because none of it can change who is on the ballot during the vote: `registerCurrency`,
`setCurrency`, `setIndependentTiers` and `setSchedule` (frozen at opening); `setInitiativeGroups`,
the `rfp` flag, `addGroup` and `setGroupName` (they apply only to ballots sent later); `mint` and
`addInitiative` (nothing until a ballot uses them); `setDates` (changes when a tier settles, not who
is in it).

## How it works

### The changes (`shared/vote/changes.ts`, pure)

`changesSince(checkpoint, input, now, picture)` goes forward from the checkpoint (below) through the
moments after the log's last entry (a receipt, an ask-side event block, a settlement). At each it
compares the ballot with the picture before it, starting from `picture` (the ballot after the log's
last entry), and returns one entry per moment that differs: the block, the causes, the moves, the
initiatives whose award changed and the picture after. It is one forward pass: no moment is replayed
from the beginning. It reuses `ballotOf`, `diff` and `causesAt` from `last-change.ts`. The site's
"last change" note is found by the same pass instead of up to 24 replays.

Comparing with the stored picture, not with a replay a second earlier, is what makes the entries
chain: each one starts where the previous one ended, so no move is recorded twice or lost.

### Resuming the replay

The replay goes through the chain in order, so its state at a finalized block F can be kept and the
next run can start at F + 1.

- **One engine.** `replay()` is split into `advance(checkpoint, input, time)`, which applies
  ballots, ask events and cutoffs, and `view(checkpoint, head)`, which computes the live tally.
  `replay()` is the two from an empty checkpoint.
- **Finalized blocks only.** A checkpoint holds what blocks up to F decide: every time before F's
  timestamp + 1. Blocks after F are replayed from it in memory on each run that replays, and never
  saved in it, so a reorg never undoes a checkpoint.
- **What it holds.** F's number and hash; the accepted ballots, nonces, lengths, roll and
  rejections; the settled tiers with their shares, inputs and valuations; the open tier, its window,
  its baseline and whether it is quiet so far; the transcript's running hash, count, legacy flag and
  each badge's last hash and nonce; the badges whose last receipt is a burn; the ballot each badge's
  last burn took; the wallet each badge whose last move is a burn was burned from; the ballot's
  picture, the last sampled state and the last change.
- **F is a cursor, never a tally.** No state is sampled at F because it is F. Otherwise the result
  would depend on when the job ran.
- **Reads start at F + 1**: logs, balances and states. The transcript goes on from the saved hash
  and is still compared with the contract's. `rulesHistory()` needs its own saved prefix.
- **When it starts.** At the first finalized block where the pool is initialized.
- **Its key** is the contract, the schedule, the number of initiatives, `configRevision` and an
  engine version. Any difference starts again from the beginning. A fixture test fails when results
  change and the engine version didn't.
- **Storage.** Split into chunks under a generation id (a KV value holds 64 KiB at most); the
  pointer moves last.
- **Who writes it.** The job, under its lock. `/api/vote/round` reads it, and replays from the
  beginning when there is none or F's hash is not canonical.

### The full replay

A checkpoint is a saved result that later results are built on, so it is checked against a replay
from the beginning, when something happened that could change the vote:

- **Not before S-Tier's first tally.** Until then nothing settles and no full check runs.
- **From then on**, a full replay runs when newly finalized blocks hold a tally (a tier's first
  tally or a window's cutoff) or an event that can change the voting (a row of the causes table).
  All that became final together is checked by one full replay. Nothing new: no full replay.
- It runs in the job, on finalized blocks, before the new checkpoint is saved. Only a checkpoint
  that equals it is saved.
- **A settled tier shows as confirmed only after** the full replay that covers its cutoff.
- **On a mismatch** the checkpoint is dropped, an error is logged, the round is served from a full
  replay and the log's entries after the last block that agreed are written again.
- `scripts/vote-replay.ts` always replays from the beginning and reads no checkpoint.

The comment in `api/routes/vote.ts` that stored results never select a settlement is rewritten to
this rule.

### When nothing is new

Each run first checks whether the last result still stands. It does when all of these hold:

1. the head block of the last check is still canonical (one block hash covers every block before
   it);
2. no event in the blocks since, and the same ETH balances (below);
3. no tally time passed since: opening, a first tally or a window's cutoff;
4. the checkpoint's key is the same;
5. the log has reached the head (it is not still filling from the opening).

Events are found from logs, never by reading balances block by block:

- any log of the round contract;
- ERC-20 `Transfer` logs of the round's currencies, to or from an initiative's account;
- a burn or a mint on the badge contract (a `Transfer` to or from the zero address; its other
  transfers change nothing);
- any log emitted by an initiative's account: a Safe emits `SafeReceived` when ETH arrives (internal
  transfers too), and `ExecutionSuccess` or `ExecutionFromModuleSuccess` when it sends.

One more read, a multicall of the accounts' ETH balances at the new head, is compared with the same
read at the last checked block. A difference with no log makes the job replay. It covers ETH that
arrives without running the account's code (a validator withdrawal, a `selfdestruct`), Safes older
than v1.3.0, and a test round's placeholder accounts, which are not Safes.

A replay finds its ETH blocks the same way (`nativeChanges` in `vote-chain.ts`): balances compared
around the accounts' logs, with any unexplained difference halved down to its blocks.

When all five hold, the head is not replayed: the log's head stays and the checked block moves to
the new head.

F is judged apart. An event already counted at the head may become final in a quiet minute, so F
moves with the same state only when the blocks that became final since hold no event and no tally
and the ETH balances at both blocks are equal. Otherwise the checkpoint advances over them, with the
full replay if one is due. The marking of entries up to the checkpoint still runs. A failed read is
not "no events": the run stops and the next one starts from the same block.

Prices are not an event (see Prices): the log's last result stands until the next one. A tally
always reads the asks at its own block. The live amounts in `/api/vote/round` keep reading the head.

### Event blocks before the first tally

`chainStates` samples donation, pledge and pool blocks only inside a tier's span (from its first
tally). Before S-Tier's first tally those changes show only at the head, so a donation there would
be logged with the next ballot. The job asks `chainStates` for event blocks from `opensAt` too (a
new option, off by default). The replay's settlements don't read those states, so results are
unchanged. The balance scan for that period is cached in KV by chunk once final, like today's.

### The causes (`api/services/vote-changes.ts`)

For each change, the job reads the round contract's logs and the transfers into the initiatives'
accounts in that block, and turns each `ask` cause into one of the rows in the table above. Pledge
names come from the site's pledge rows. The causes are stored in the log entry, so a reader never
reads the chain for them again.

### The change log

One KV entry per change, under `["vote_log", environment, chainId, contract, "changes", moment]` (a
prefix of its own: the dataset keeps versions of everything under `"vote"`, and the log is derived).
The moment (unix seconds) is the entry's id and its place in the order; there is one change per
moment.

An entry holds:

- `at` and `block` (number and hash);
- `causes`: as in `live.lastChange`, with each ask cause resolved (donation with donor and
  transaction, pledge with name, goal change, account change, money out) and amounts in micro-USD;
- `moved`: each initiative with the tier it left and the tier it entered (null: no tier);
- `covered`: those of `moved` that left the tiers because they ask $0 (covered by donations, pledges
  or a lower goal), not because they lost their place; in the JSON, `covered: true` on the move.
  Covering one that is in no tier moves nothing, and is no entry;
- `amounts`: the initiatives whose award changed in the same tier;
- `final`: whether its block is final and the entry was compared with a replay since ("The job").

Alongside, in one key: the head of the log (the last moment, the picture after it, the block last
checked and `rewrites`).

**Final entries.** An entry is marked final once its block is final and a replay read after that
confirmed it: with a checkpoint, when the checkpoint has passed it (compared with the walk over the
blocks that became final, after the full replay where one is due); with none, when a full replay
confirmed the log. From then on only a repair writes it again: a dropped checkpoint or changed
rules, where a full replay tells it otherwise. `rewrites` counts those: it goes up in the same write
that takes a final entry out. A reorg never takes one out.

The log starts at the round's opening: the first runs fill it from there, within a time budget per
run (25 seconds, like the donation scan), until it reaches the head. It stays once the round closes.

`GET /api/vote/changes` (and `/api/vote-test/changes`) serves it, oldest first:

- `?after=<moment>` and `?limit=` (100 by default, 500 at most) page through it; the answer carries
  the last moment to pass as the next `after`.
- Initiatives are named by slug and amounts are decimal strings, as in `/api/vote/round`.
- `causes` is not always all that is stored. An ask change no log explains (`ask`) is left out where
  the entry has another cause, unless its initiative is one that moved; where all its causes are
  `ask`, they stay. `more` says how many causes an entry couldn't hold (at most 100 are stored); it
  is absent when none.
- A swap's `amount` is in the base units of its `token`, with `decimals` (null: unknown).
- `head` is always there: `{ moment, checkedAt, block, rewrites }`. `checkedAt` (unix seconds) and
  `block` are null while nothing is checked: before the first run, while the log fills, and after
  entries were taken out.
- Access follows `/api/vote/round` for that environment, with the same `no-store`. An answer is a
  few seconds old at most: a page read is kept for 5 seconds in the server's memory.
- An entry that is not final may still change or go, and another may come before it. **A reader that
  keeps entries reads on from the last final one it holds** (`?after=` its moment), and replaces
  what it holds after it. If `rewrites` is not what it was, or `head.moment` is before that entry,
  it reads again from the start.

### The job

`Deno.cron("log-vote-changes", "* * * * *")` in `server.ts`, on the production timeline only and
never in maintenance mode. Each run, per environment that has a round:

1. Take the KV lock (`vote_changes`, like the donation scan's). Another run holds it: stop.
2. Check that the blocks of the entries not final yet are still canonical. If one is gone, remove
   the entries from the oldest such block on and set the head back to before it. Mark as final the
   entries up to the checkpoint's block (a run cut short may have left them).
3. Check whether the last result still stands ("When nothing is new") and nothing was removed in
   step 2. If so, move the checked block and skip step 4. (An entry the checkpoint would pass over
   was never compared: then it replays.)
4. Replay from the checkpoint, call `changesSince` from the log's head, resolve the causes and
   append the entries. Each entry and the new head go in one atomic KV write.
5. Advance the checkpoint to the newest finalized block, with the full replay first when one is due
   ("The full replay"), and the log's entries up to it compared. Then mark them final.

A round that closed is left alone: one with a checkpoint when all three tiers are settled in it and
every entry is final; one whose pool was never initialized when it was looked at with a finalized
block past its end. `VOTE_CHANGES_JOB=off` stops the job for both votes; the log is still served.

## Tests

- Final entries: what a reader once saw as final is never changed or preceded by a new entry unless
  `rewrites` went up, looked at after every run and between any two writes.
- `changes.test.ts`: fixtures for each cause; several changes between two runs; a moment with only
  tier-to-tier moves; a donation before S-Tier's first tally; a price drift folded into the next
  moment; the chain of pictures (the moves of all entries add up to first versus last).
- Resuming: each fixture cut at every block and resumed equals the full replay, mid-window and right
  at a cutoff included; where F fell never changes a result; a changed key starts over; chunks over
  64 KiB; a half-written generation is never read.
- The full replay: none before S-Tier's first tally; one per batch of finalized blocks with a tally
  or an event; none without; a wrong checkpoint is dropped; a tier is confirmed only after its
  check.
- Nothing new: no replay; an event that becomes final in a quiet minute is still in the next
  checkpoint; an ERC-20 donation, a `SafeReceived`, ETH leaving a Safe, a balance change with no
  log, a cutoff passing with no event, a reorg of the checked block and a config change each make it
  replay; a failed read moves nothing.
- The log with a fake KV: entries appended in order with their causes; filling from the opening over
  several runs within the budget; entries marked final; a reorg removes the tail and writes it
  again; two runs at once.
- `/api/vote/changes`: paging with `after` and `limit`; slugs and decimal strings; the test
  environment's access; an empty log.

## Out of scope

- The Telegram channel, `thedao-support` and the sentences for a cause (`change-words.ts`, with the
  timeline).
- A heads-up when a pool change is proposed (`PoolUpdateProposed`) before it takes effect.
- The change log in the agent feeds (`/vote/llms.txt`).
- A trigger right after a relayed ballot, to log in seconds; added only if a minute feels slow.
