# Vote change log API (#155) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** `GET /api/vote/changes` serves every change to TheDAO's ballot with its cause, from a log
a minute-by-minute job writes by resuming the replay instead of starting over.

**Architecture:** `replay()` becomes a resumable fold (`advance`) plus a view of the live tally
(`view`); its state at a finalized block is a checkpoint in KV. The job replays from it, walks the
new moments forward, resolves causes from the block's logs and appends entries. A replay from the
beginning checks each new checkpoint when something happened.

**Tech Stack:** Deno, Hono, Deno KV, viem, `deno test` (api/), vitest (shared/).

**Spec:** `docs/superpowers/specs/2026-12-01-vote-change-log-design.md`

## Global Constraints

- Out: Telegram, `thedao-support`, `change-words.ts`, the timeline page.
- The vote runs now: S-Tier's first tally is Dec 3, 2026 21:00 UTC. Nothing here may change a
  result. Tasks 1-4 must leave `/api/vote/round` byte-identical on every fixture; Task 9 is the
  first that changes what production reads.
- Only finalized blocks go in a checkpoint. F is a cursor: no state is sampled because it is F.
- No full check before S-Tier's first tally.
- Amounts are micro-USD bigints in code, decimal strings in JSON. Slugs in JSON, project indices in
  code.
- KV: prefix `["vote_log", ...]` (not a dataset prefix); a value is at most 64 KiB, an atomic write
  at most 100 checks; chunk at 60,000 bytes.
- `scripts/vote-replay.ts` always replays from the beginning.
- Log filters name at most 10 addresses (`LOG_ADDRESSES`).
- Tiers in prose and test names: S-Tier, A-Tier, B-Tier. `deno task test:api`, `deno task test`,
  `deno task typecheck`, `deno task check:api`, `deno task lint` green before each commit.
  `deno fmt` only on touched files, never on `shared/` wholesale.

## Review Focus

1. The process dies between chunks of a checkpoint: the previous one is still read, whole. Task 5.
2. A block finalizes between two reads of one run: the checkpoint and its full check use the same F.
   Task 9.
3. A round admin replaces the active round (Admin → Vote): the new round's log starts empty and the
   old one's stays readable only under its own key. Task 8.
4. Two events in one block, one before and one after in log order (a pledge raised then cancelled):
   one entry, with the net move, both causes. Task 7.
5. A caller passes `after`/`limit` that is negative, fractional, huge or text: 400, no KV read.
   Task 8.

## Files

| File                                                                          | What it holds                                         |
| ----------------------------------------------------------------------------- | ----------------------------------------------------- |
| `shared/vote/quiet-ending.ts`                                                 | `genesis`, `advance`, `view`; `replay` from them      |
| `shared/vote/checkpoint.ts` (new)                                             | `ENGINE_VERSION`, the checkpoint's JSON form, its key |
| `shared/vote/transcript.ts`                                                   | transcript resumable from a state                     |
| `shared/vote/chain-states.ts`, `api/services/vote-chain.ts`, `vote-pinned.ts` | reads from a block on; activity reads                 |
| `shared/vote/replay-round.ts`                                                 | `replayRound` from a resume point                     |
| `shared/vote/changes.ts` (new)                                                | `changesSince`                                        |
| `api/services/vote-checkpoint.ts` (new)                                       | checkpoint in KV                                      |
| `api/services/vote-changes.ts` (new)                                          | causes; the log in KV; its JSON page                  |
| `api/services/vote-changes-job.ts` (new)                                      | one run of the job                                    |
| `api/routes/vote.ts`, `server.ts`                                             | the route; the cron                                   |

---

### Task 1: The replay as a fold

**Files:** Modify `shared/vote/quiet-ending.ts:158-430`; test `shared/vote/resume.test.ts` (new).

**Interfaces (produces):**

```ts
export type ReplayInput = {
  schedule: Schedule;
  m: number;
  states: ChainState[];
  receipts: Receipt[];
};
export type Fold = {
  time: number; // everything stamped before it is applied
  accepted: Map<string, number[]>;
  acceptedNonces: Map<string, number>;
  acceptedLengths: Map<string, number>;
  roll: Set<string>;
  rejected: Rejection[];
  settled: Settled[];
  settleInputs: (ChainInputs | null)[];
  open: { tier: 0 | 1 | 2; window: number; baseline: Look | null; quiet: boolean } | null; // null: closed
};
export function genesis(): Fold;
/** Applies input stamped in [fold.time, time) and the tally times in (fold.time, time]. Never mutates `fold`. */
export function advance(fold: Fold, input: ReplayInput, time: number): Fold;
export function view(fold: Fold, input: ReplayInput, now: number): RoundState; // advances a copy to now
```

`Look` is exported. `replay(input, now)` is `view(genesis(), input, now)`; its signature and output
do not change. `baseline` is null until the open tier's first tally passes.

- [ ] **Step 1: Failing tests.** For every fixture in `fixtures/scheduled-replay.json` and the
      rounds built in `quiet-ending.test.ts`, for **every** block `b` with `b.timestamp + 1 <= now`:
  - `cut at every block and resumed equals the full replay`:
    `view(advance(genesis(), upTo(b), b.timestamp + 1), after(b), now)` deep-equals
    `replay(input, now)`; `after(b)` drops receipts and states at or before `b`, and `upTo(b)` those
    after it.
  - `advancing in two steps equals one`, `advance leaves its fold unchanged` (deep-freeze it),
    `a cut inside a window keeps its baseline and quiet`,
    `a cut at the second before, at and after a cutoff`, `a revocation after the cut`,
    `a withdrawal undone after the cut`, `a ballot that lists fewer projects than m`.
  - `with states only up to the first tally, view before it equals replay`.
- [ ] **Step 2:** `deno run -A npm:vitest run shared/vote/resume.test.ts` — FAIL, no export
      `genesis`.
- [ ] **Step 3: Implement.** Move the closure's `let`/`const` state into `Fold`. `rollClosesAt`
      reads `poolInitialized` of the last state before `time`; the contract refuses initializing
      after S-Tier's first tally. The tier loop becomes resumable at `open`.
- [ ] **Step 4:** PASS; `deno task test` green with **no existing test edited**.
- [ ] **Step 5:** Commit `refactor(vote): the replay is a fold that can resume`.

### Task 2: The checkpoint's form

**Files:** Create `shared/vote/checkpoint.ts`, `shared/vote/checkpoint.test.ts`; modify
`shared/vote/transcript.ts`.

**Interfaces:** Consumes `Fold`. **Produces:**

```ts
export const ENGINE_VERSION = 1;
export type TranscriptState = {
  transcript: Hex;
  count: number;
  lastHash: Map<string, Hex>;
  nonces: Map<string, bigint>;
};
export function transcriptOf(
  events: TranscriptEvent[],
  legacy?: boolean,
  from?: TranscriptState,
): TranscriptState;
export type Picture = Map<number, { tier: Tier; award: bigint }>;
export type Checkpoint = {
  block: { block: number; timestamp: number; hash: Hex };
  fold: Fold;
  transcript: TranscriptState;
  legacy: boolean;
  projects: number; // projects: addedAt.length
  lastState: ChainState;
  settlementValuations: Record<string, ValuationEvidence>;
  picture: Picture;
  lastChange: LastChange | null; // as of `block`
};
export function checkpointKey(m: VoteManifest): string; // contract, schedule, slugs.length, configRevision, configAnchor hash, ENGINE_VERSION
export function encodeCheckpoint(c: Checkpoint): string;
export function decodeCheckpoint(text: string): Checkpoint; // throws on a shape it doesn't know
export function sameCheckpoint(a: Checkpoint, b: Checkpoint): boolean; // encoded forms equal, lastChange left out
```

- [ ] **Step 1: Failing tests:** `encode then decode is the same checkpoint` (bigints, Maps in
      insertion order, `Uint8Array`s, a null baseline, a closed round);
      `decode refuses another shape`; `transcriptOf from a state equals from the start` at every
      split of a 20-event list with revocations, both `legacy` values;
      `each part of the key changes it`; `sameCheckpoint sees one changed share`;
      **`the engine's results for the fixtures hash to a pinned value`** — the failure text is
      `"The replay's results changed: bump ENGINE_VERSION, then update this hash."`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. `transcriptOf`'s existing callers keep working
      (`lastHash`, `count` unchanged). **Step 4:** PASS, suites green.
- [ ] **Step 5:** Commit `feat(vote): a checkpoint of the replay`.

### Task 3: Reading only the tail

**Files:** Modify `shared/vote/chain-states.ts`, `api/services/vote-chain.ts`,
`api/services/vote-pinned.ts`, `shared/vote/replay-round.ts` (`RoundSource`); test
`shared/vote/chain-states.test.ts`, `api/tests/vote-pinned.test.ts`,
`api/tests/vote-chain-states.test.ts`.

**Interfaces (produces):**

- `chainStates(m, src, { now, receiptBlocks, cache?, after?: ChainBlock, eventsFrom?: number })`:
  `after` leaves out every point, receipt and event at or before that block (the head always stays);
  `eventsFrom` widens the event spans to start at that time.
- `RoundSource.ballots(after?: number)`, `rulesHistory(after?: number)`: only logs past that block;
  `rulesHistory` from a block counts added projects past it.
- `StateSource.activity?(from: number, to: number): Promise<boolean>`: any round log, any `Transfer`
  of a round currency to or from an account, any log of an account.
- `StateSource.ethBalances?(block: number): Promise<string>`: the accounts' balances as one string.

- [ ] **Step 1: Failing tests:**
      `after a block: the same states as the whole read, less those up to it` at every block of the
      existing fake chain; `the head is read even when nothing came after`;
      `eventsFrom: a donation before S-Tier's first tally is an event state; without it the result is as before`;
      `eventsFrom changes no settlement`; pinned:
      `ballots after a block ask getLogs from the next block and reach no earlier`;
      `an account correction before the block is still known` (`accountHistory` keeps reading from
      the deploy block; its prefix is cached in KV, key `accounts:<contract>`, finalized only);
      `activity` true for each of the five log kinds and false for an unrelated token;
      `ten addresses a filter`.
- [ ] **Steps 2-4:** FAIL, implement, PASS; suites green.
- [ ] **Step 5:** Commit `feat(vote): chain reads from a block on`.

### Task 4: `replayRound` from a resume point

**Files:** Modify `shared/vote/replay-round.ts:102-215`; test `shared/vote/replay-round.test.ts`.

**Interfaces:** Consumes Tasks 1-3. **Produces:** `replayRound(m, src, { …, from?: Checkpoint })`;
`Round` gains `resumed: boolean` and `input: ReplayInput` (not in `roundJson`).
`checkpointAt(m, src, round: Round, block): Promise<Checkpoint>` builds one at a finalized block
from a replay that covers it. With `from`: the transcript continues and is compared with the
contract as today; `settlementValuations` are the checkpoint's plus the tail's. `confirmed` in
`roundJson`: as now, and when `resumed`, only for a tier settled in the checkpoint itself.

- [ ] **Step 1: Failing tests:**
      `from a checkpoint at every finalized block: roundJson equals the full replay's` except
      `confirmed` of a tier settled in the tail;
      `a tail whose ballots don't match the contract is a transcript_mismatch`;
      `a project added after the checkpoint and not in the manifest is round_out_of_date`;
      `without from nothing changes` (snapshot of `roundJson` on the fixtures before the change);
      `a tier settled in the tail isn't confirmed though its cutoff is final`.
- [ ] **Steps 2-4:** FAIL, implement, PASS; suites green.
- [ ] **Step 5:** Commit `feat(vote): replayRound resumes from a checkpoint`.

### Task 5: The checkpoint in KV

**Files:** Create `api/services/vote-checkpoint.ts`, `api/tests/vote-checkpoint.test.ts`.

**Interfaces (produces):** `loadCheckpoint(kv, m): Promise<Checkpoint | null>` (null: none, another
key, a missing chunk or an unreadable one; never throws for those);
`saveCheckpoint(kv, m, c): Promise<void>`; `dropCheckpoint(kv, m)`. Keys under
`["vote_log", env, chainId, contract, "checkpoint"]`: pointer `{ key, generation, chunks }`; chunk
`[…, "checkpoint", generation, i]`. Order: chunks, then pointer, then the old generation's chunks
deleted.

- [ ] **Step 1: Failing tests:** `saved then loaded`; `one of 300 KB goes in chunks under 64 KiB`;
      **`a save cut short after any chunk leaves the previous one`** (a KV that throws on write _n_,
      for every _n_); `a changed configRevision reads as none`;
      `the old generation is gone after a save`; `production and test never share one`.
- [ ] **Steps 2-4:** FAIL, implement, PASS. **Step 5:** Commit
      `feat(vote): checkpoints are kept in KV`.

### Task 6: `changesSince`

**Files:** Create `shared/vote/changes.ts`, `shared/vote/changes.test.ts`; modify
`shared/vote/last-change.ts` (export `ballotOf`, `diff`, `causesAt`; `ballotOf` returns `Picture`).

**Interfaces (produces):**

```ts
export type Change = {
  moment: number;
  at: number;
  block: number;
  causes: ChangeCause[];
  moved: LastChange["moved"];
  amounts: number[];
  picture: Picture;
};
export function changesSince(
  fold: Fold,
  input: ReplayInput,
  after: number,
  picture: Picture,
  now: number,
  opts?: { until?: () => boolean; lastState?: ChainState },
): { changes: Change[]; reached: number };
```

Moments: `timestamp + 1` of each receipt and event state, and each settlement's cutoff, in
`(after, now]`. `block` is the last one stamped before the moment. `until` returning true stops
after the current moment; `reached` is the last moment looked at.

- [ ] **Step 1: Failing tests:** one per cause kind (ballot first, ballot revised, revoked, ask
      down, ask up, pool, withdrawn, brought back, settled);
      `several changes between two runs, oldest first`; `a moment with only tier-to-tier moves`;
      `a moment with only awards`; `nothing changed: no entry`;
      `a donation before S-Tier's first tally`;
      `a price drift shows at the next moment, not at the resume point`;
      `the chain of pictures: all moves in order turn the first picture into the last`;
      `split at any moment and resumed: the same changes`;
      `stopped by until and resumed: the same changes`;
      `a settlement and a ballot in the second before it are one entry with both causes`;
      `the last entry equals lastChange()` on every fixture.
- [ ] **Steps 2-4:** FAIL, implement (one `advance` per moment, one `view` at it), PASS.
      `lastChange` itself stays for replays without a checkpoint.
- [ ] **Step 5:** Commit `feat(vote): every change to the ballot, in one forward pass`.

### Task 7: Causes

**Files:** Create `api/services/vote-changes.ts` (causes part),
`api/tests/vote-changes-causes.test.ts`; modify `api/chain/verify.ts` (export `ownSwap`, `Sold`).

**Interfaces:** Consumes `ownSwap(rpc, txHash, logs, safe): Promise<Sold | false | null>`.
**Produces:**

```ts
export type LoggedCause =
  | Exclude<ChangeCause, { kind: "ask" }>
  | { kind: "donation"; project: number; usd: bigint; donor: Hex | null; tx: Hex | null }
  | { kind: "pledge"; project: number; usd: bigint; from: bigint; name: string | null } // usd 0n: cancelled; < from: lowered
  | { kind: "goal"; project: number; from: bigint; to: bigint }
  | { kind: "account"; project: number }
  | { kind: "moneyOut"; project: number; usd: bigint }
  | {
    kind: "swap";
    project: number;
    change: bigint;
    token: string | null;
    amount: bigint | null;
    tx: Hex;
  }
  | { kind: "wrap"; project: number; wei: bigint; tx: Hex }
  | { kind: "ask"; project: number; from: bigint; to: bigint }; // no log explains it
export function resolveCauses(
  c: Change,
  d: { source: BlockSource; m: VoteManifest; pledges: (id: Hex) => string | null },
): Promise<LoggedCause[]>;
export interface BlockSource {
  roundLogs(block: number): Promise<RoundLog[]>;
  transfers(block: number): Promise<Transfer[]>;
  isSwap(tx: Hex, account: Hex): Promise<boolean>;
}
```

`Transfer` covers ERC-20 in and out, `SafeReceived` and WETH `Deposit`. Order of causes: the spec's
table. Only blocks with an `ask` cause are read. `isSwap` null (the node has no transaction yet)
throws, so the run retries.

- [ ] **Step 1: Failing tests:** one per row of the spec's table;
      `donations from two senders: no donor, summed`;
      `a donation's amount is the ask's drop, not the transfer`;
      `a wrap then two TWAP parts: wrap, swap, swap, never moneyOut or donation`;
      `a donor's own CoW order is a donation`; `a pledge with no site row has no name`;
      **`a pledge raised and cancelled in one block: both causes, one entry`**;
      `an ask change with no log stays ask`; `a block with no ask cause reads no chain`.
- [ ] **Steps 2-4:** FAIL, implement, PASS. **Step 5:** Commit
      `feat(vote): what caused each change`.

### Task 8: The log and its route

**Files:** Modify `api/services/vote-changes.ts`, `api/routes/vote.ts` (after `/round`, line 849);
test `api/tests/vote-changes-log.test.ts`.

**Interfaces (produces):**

```ts
export type Entry = Omit<Change, "picture" | "block" | "causes"> & {
  block: { block: number; hash: Hex };
  causes: LoggedCause[];
  final: boolean;
};
export function changeLog(kv: Deno.Kv, m: VoteManifest): {
  head(): Promise<{ moment: number; picture: Picture; checked: Checked | null }>;
  append(e: Entry, picture: Picture): Promise<void>; // entry and head, one atomic write, head checked
  truncateFrom(moment: number): Promise<void>; // head's picture rebuilt by running the moves left
  finalize(upTo: number): Promise<void>;
  unfinal(): Promise<Entry[]>;
  page(after: number, limit: number): Promise<{ entries: Entry[]; next: number | null }>;
};
export type Checked = { block: number; hash: Hex; time: number; eth: string; key: string };
```

Entry key `["vote_log", env, chainId, contract, "changes", moment]`. Route:
`GET /changes?after=&limit=` →
`{ changes: [{ moment, at, block, causes, moved, amounts, final }], next }`, oldest first; `limit`
100 by default, 500 at most; the same access as `/round` (`dc()`), same cache header.

- [ ] **Step 1: Failing tests:** `paging by after and limit; next is null at the end`;
      `slugs and decimal strings; no bigint, index or token id in a body` (a ballot cause is
      `{ kind: "ballot", first }`);
      **`after or limit negative, fractional, over 500 or text: 400`**; `an empty log`;
      `no round: 503 off`; `the test vote's gate`;
      **`another active round starts empty; going back finds the old log`**;
      `append is refused when the head moved`;
      `truncateFrom then append gives the log that was never wrong`; `truncate to empty`;
      `an entry of 90 moves fits`.
- [ ] **Steps 2-4:** FAIL, implement, PASS. **Step 5:** Commit `feat(vote): GET /api/vote/changes`.

### Task 9: The job, shadow first

**Files:** Create `api/services/vote-changes-job.ts`, `api/tests/vote-changes-job.test.ts`; modify
`server.ts`.

**Interfaces (produces):**
`runVoteChanges(deps, d: VoteRound, opts?: { budgetMs?: number }): Promise<"locked" | "quiet" | "replayed" | "stopped">`.
Cron `Deno.cron("log-vote-changes", "* * * * *")`: production timeline, not in maintenance, inside
`withDataset`, per environment with a round. Lock `vote_changes:<env>`, 90 s; budget 25,000 ms.
Steps 1-5 of the spec's job, in that order. Head and F are read **once**, at the start of the run.
Until Task 10, `/api/vote/round` does not read checkpoints: the job writes and checks them in
production with nothing depending on them.

- [ ] **Step 1: Failing tests** (fake chain with settable head, finalized block and reorgs; a
      counting source):
  - Quiet: `nothing new: no replay, no state read, checked block moves`; each of
    `an ERC-20 donation`, `SafeReceived`, `ETH leaving a Safe`, `a balance change with no log`,
    `a cutoff passing with no event`, `a config change`, `a reorg of the checked block`,
    `a log still filling` makes it replay; `a failed read moves nothing`.
  - Finality: `an event that becomes final in a quiet minute is in the next checkpoint`;
    **`a block finalizing during the run: the checkpoint and its check use the F read at the start`**;
    `F moves with the same state only with equal balances`.
  - Full check: `none before S-Tier's first tally`;
    `one per batch of final blocks with a tally or an event`; `none without`;
    `a checkpoint that differs is not saved, the old one is dropped, an error is logged, entries past the last agreed block are written again`.
  - Log: `filled from the opening over several runs within the budget`; `marked final`;
    `a reorg removes the tail and writes it again`; `two runs at once: one works`;
    `a transaction the node doesn't have yet: stopped, retried`.
- [ ] **Steps 2-4:** FAIL, implement, PASS; suites green.
- [ ] **Step 5:** Commit `feat(vote): a job writes the change log`.

### Task 10: `/api/vote/round` resumes

**Files:** Modify `api/routes/vote.ts:352-398` (`roundState`, `statesFor`; its comment at "Every
settlement is derived again"); test `api/tests/vote-round-resume.test.ts`.

- [ ] **Step 1: Failing tests:** `with a checkpoint the body equals the one without` (but
      `confirmed` in the tail); `a checkpoint whose hash isn't canonical: from the beginning`;
      `an unreadable checkpoint: from the beginning`;
      `a cold instance with a checkpoint reads no log before it` (counting source);
      `scripts/vote-replay.ts reads no checkpoint`.
- [ ] **Steps 2-4:** FAIL; implement; replace the comment with: "A replay resumes from a checkpoint
      of finalized blocks, saved only when it equals a replay from the beginning
      (api/services/vote-changes-job.ts)."; PASS; suites green.
- [ ] **Step 5:** Commit `perf(vote): results resume from the checkpoint`.

### Task 11: Rehearsal and rollout

- [ ] **Step 1:** Sepolia round with `deno task vote-sim` and TestUSD donations through S-Tier
      settling: `/api/vote-test/changes` matches what the sim did;
      `deno task vote:replay --environment test` gives the same round.
- [ ] **Step 2:** Push Tasks 1-9 by tested SHA. In production: the log fills from the opening (Nov
      17, 2026), no mismatch is logged, `/api/vote/round` p50 unchanged.
- [ ] **Step 3:** After at least 24 hours that include a settled tier with no mismatch, push
      Task 10.

Not before Dec 3, 2026 21:00 UTC: the job should not be new code during S-Tier's first window. The
log fills from the opening whenever it starts, so nothing is lost by waiting.
