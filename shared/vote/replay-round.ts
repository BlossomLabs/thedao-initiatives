/** The round replayed from the chain, the one way everyone does it: the site's server
 * (api/routes/vote.ts) and the standalone script anyone can run against an archive node
 * (scripts/vote-replay.ts). The ballots are read and checked against what the contract
 * committed to (its transcript, record count and each badge's ballot hash), then the
 * chain states are read at the blocks the replay needs (./chain-states.ts), then the
 * quiet ending is replayed (./quiet-ending.ts). It can go on from a checkpoint
 * (./checkpoint.ts) instead of the beginning, and makes the next one. Nothing here knows
 * about viem's transports, KV or env: browser and Deno. */
import { type Hex, hexToBytes, zeroAddress } from "viem";
import {
  chainStates,
  finalizedBlock,
  judgedAt,
  type StateCache,
  type StateSource,
} from "./chain-states.ts";
import { changesSince } from "./changes.ts";
import { type Checkpoint, ResumeError } from "./checkpoint.ts";
import { ballotOf, type LastChange, lastChange, type LastChangeMemo } from "./last-change.ts";
import { liveInputsJson } from "./live-inputs.ts";
import type { VoteManifest } from "./manifest.ts";
import {
  advance,
  type ChainState,
  genesis,
  type Receipt,
  type ReplayInput,
  type RoundState,
  type TierState,
  type ValuationEvidence,
  view,
  windowEnds,
} from "./quiet-ending.ts";
import { type TranscriptEvent, transcriptOf } from "./transcript.ts";

/** In chain order; `block` and `nonce` let the quiet ending group a block's receipts. */
export type BallotEvent =
  | {
    tokenId: string;
    ballot: Hex;
    voter: Hex;
    nonce: number;
    timestamp: number;
    block?: number;
    logIndex?: number;
  }
  | { tokenId: string; revoked: true; timestamp: number; block?: number };

/** A badge burned (a Transfer to zero) or minted (one from zero) on its own contract. The
 * round's contract never hears of it, so it is no part of the transcript. */
export type BadgeMove = {
  tokenId: string;
  from: Hex;
  to: Hex;
  timestamp: number;
  block: number;
  logIndex: number;
};

export type RulesHistory = {
  addedAt: ({ block: number; logIndex: number } | null)[];
  pool: { block: number; logIndex: number; poolUsd: bigint }[];
};

/** Everything a replay reads from the chain: the ballots, what the contract committed to,
 * the projects added on-chain, and the chain states. */
export interface RoundSource extends StateSource {
  /** Every BallotRecorded and RegistrationRevoked since the deploy block, in chain order,
   * up to the pinned `block` (what `committed` must be read at). `badgeMoves`:
   * the badge contract's burns and mints, over the same blocks, in chain order; absent
   * when the badges are the round's own. `after`: only those past that block, and nothing
   * earlier is read. `exactFrom`: from what head time on each event and move carries its
   * own block's time (default S-Tier's first tally); read at an earlier head, all may
   * carry the head's. */
  ballots(
    after?: number,
    exactFrom?: number,
  ): Promise<{ events: BallotEvent[]; badgeMoves?: BadgeMove[]; block: bigint }>;
  /** What the contract committed to at `block`: its running transcript hash, its record
   * count, and each token's current ballot hash (zero when revoked). `exists`: whether
   * each token has an owner then, when the badges are another contract's. */
  committed(
    block: bigint,
    tokenIds: bigint[],
  ): Promise<{ transcript: Hex; recordCount: bigint; hashes: Hex[]; exists?: boolean[] }>;
  /** When each project joined and every PoolUsdSet (rounds with the ballot rules).
   * `after`: only what happened past that block. `addedAt` keeps its shape (its index is
   * the project id), so a project that joined earlier is an empty slot, or its first
   * correction past the block: only the ids past those known at the block were added. */
  rulesHistory(after?: number): Promise<RulesHistory>;
}

/** Why a replay has no result, apart from a failed read (which is thrown as it is). */
export class ReplayError extends Error {
  constructor(
    readonly code: "transcript_mismatch" | "burns_mismatch" | "round_out_of_date" | "no_head",
    message: string,
  ) {
    super(message);
    this.name = "ReplayError";
  }
}

/** The replay, with what the rules judge by now (the pool and each project's ask at the
 * head state; asks absent when the head has fewer projects than the manifest), the
 * transcript check it passed and the head state it read. */
export type Round = RoundState & {
  poolUsd: bigint;
  asks?: bigint[];
  valuation?: ValuationEvidence;
  settlementValuations: Record<string, ValuationEvidence>;
  /** The contract's withdrawn flags at the head, by project index, a settled project's
   * too: what the ballot rules count (`live.withdrawn` leaves settled ones out). */
  withdrawnFlags?: number[];
  transcript: { block: bigint; records: number; hash: Hex; legacy: boolean };
  head: { block: number; timestamp: number };
  finalized: { block: number; timestamp: number; hash?: `0x${string}` } | null;
  /** What caused the last change to TheDAO's ballot while the round is open (#118); null
   * when none was found in the last few inputs, absent once closed. */
  lastChange?: LastChange | null;
  /** Replayed from a checkpoint, not from the beginning. */
  resumed: boolean;
  /** What was replayed: everything, or resumed, the checkpoint's last state and what came
   * after its block. */
  input: ReplayInput;
  /** The rest a checkpoint of this replay needs (`checkpointAt`). */
  basis: {
    from?: Checkpoint;
    /** The records read, in chain order, each with its receipt's block. (The receipts
     * hold the burns and the mints back too.) */
    events: { block: number; event: TranscriptEvent }[];
    badgeMoves: BadgeMove[];
    addedAt: RulesHistory["addedAt"];
    eventsFrom?: number;
    /** Every ballot carries its own block's time (`RoundSource.ballots`). */
    exact: boolean;
  };
};

/** An error for a log or a terminal, with URLs cut out: viem's messages name the RPC's
 * URL, and an archive RPC's URL may carry its API key. */
export const errorText = (e: unknown): string =>
  String(e instanceof Error ? e.message : e).replace(/\b(?:https?|wss?):\/\/\S+/g, "<rpc>");

/** `receipts` and the burns and returns of badges that had voted, each in its place in the
 * chain: a burn takes back the ballots before it, and a mint back to the wallet the badge
 * was burned from returns them. Another wallet's mint returns nothing (the holder may be
 * someone else), and other badges' moves change nothing. `burnedFrom`: the wallet each badge
 * whose last move is a burn was burned from. With `from`, the receipts and moves are those
 * after the checkpoint and the result is the full replay's after it. That holds for a round
 * with revocations (the badges are its own) or moves (they are another contract's); the
 * contract makes no round with both, where what is done to a revocation here depends on
 * whether any move was read. */
function withMoves(receipts: Receipt[], moves: BadgeMove[], from?: Checkpoint) {
  const burnedFrom = new Map<string, string>(from?.burnedFrom);
  if (!moves.length) return { receipts, burnedFrom };
  const out = [
    ...receipts,
    ...moves.flatMap(({ tokenId, from, to, block, logIndex, timestamp }): Receipt[] => {
      const r = { tokenId, block, logIndex, timestamp, nonce: 0, ballot: null };
      if (to === zeroAddress) {
        burnedFrom.set(tokenId, from.toLowerCase());
        return [r];
      }
      const back = burnedFrom.get(tokenId) === to.toLowerCase();
      burnedFrom.delete(tokenId);
      return back ? [{ ...r, back: true }] : [];
    }),
  ].sort((a, b) => a.block - b.block || (a.logIndex ?? 0) - (b.logIndex ?? 0));
  const voted = new Set(from?.fold.firstBallots.keys());
  const kept = out.filter((r) => {
    if (r.ballot !== null) voted.add(r.tokenId);
    return voted.has(r.tokenId);
  });
  return { receipts: kept, burnedFrom };
}

/** The round at `now`, replayed from `src`. Throws a ReplayError when the ballots read
 * don't match the contract or the chain has a project the manifest lacks, and the read
 * error itself when any read fails: never a partial result. `states` replaces the plain
 * chain-states read (the server waits for it a bounded time and shares one read).
 *
 * With `from`, a checkpoint whose block the caller knows is canonical, only what came after
 * that block is read (and `states` must give only that), and the result is the one a replay
 * from the beginning gives, except that a tier settled since isn't `confirmed` and that
 * `lastChange` has no limit on how far back it looks. A checkpoint that can't be gone on
 * from is a ResumeError: replay from the beginning. */
export async function replayRound(
  m: VoteManifest,
  src: RoundSource,
  opts: {
    now: number;
    cache?: StateCache;
    states?: (receiptBlocks: number[]) => Promise<ChainState[]>;
    log?: (msg: string) => void;
    /** Kept by the caller across replays: the last change is found again only after a
     * new input. */
    lastChangeMemo?: LastChangeMemo;
    from?: Checkpoint;
    /** As for `chainStates`; with `states`, what that read used. */
    eventsFrom?: number;
  },
): Promise<Round> {
  const { now, from } = opts;
  const after = from?.block.block;
  if (from) {
    const { accepted, taken, settleInputs } = from.fold;
    const ballots = [...accepted.values(), ...[...taken.values()].map((x) => x.ballot)];
    const m0 = ballots.find((b) => b.length !== m.slugs.length)?.length ??
      settleInputs.find((x) => x && x.m !== m.slugs.length)?.m;
    if (m0 !== undefined) {
      throw new ResumeError(`the checkpoint has ${m0} projects, the manifest ${m.slugs.length}`);
    }
  }
  // Cut at a block, or at each change, every ballot must carry its own block's time.
  const exactFrom = from || opts.eventsFrom !== undefined ? 0 : undefined;
  const behind = (head: number | bigint) =>
    new Error(`the head ${head} is before the checkpoint's block ${after}`);
  // The projects' history doesn't depend on the ballots: read alongside them.
  const history = m.ballotRules ? src.rulesHistory(after) : undefined;
  history?.catch(() => {}); // Awaited below; a failed ballot read must not leave it unhandled.
  const { events, badgeMoves = [], block: readAt } =
    await (exactFrom === undefined ? src.ballots() : src.ballots(after, exactFrom));
  if (after !== undefined && readAt < BigInt(after)) throw behind(readAt);
  // The replay counts only what the contract committed to: the events read must hash
  // to its transcript, and each token's last ballot to its stored hash, at that block.
  const read: TranscriptEvent[] = events.map((b) =>
    "revoked" in b
      ? { tokenId: b.tokenId, revoked: true as const }
      : { tokenId: b.tokenId, voter: b.voter, nonce: BigInt(b.nonce), ballot: b.ballot }
  );
  let legacy = from?.legacy ?? false;
  let proof = transcriptOf(read, legacy, from?.transcript);
  const tokenIds = [...proof.lastHash.keys()];
  const onChain = await src.committed(readAt, tokenIds.map(BigInt));
  // A round deployed before Nov 14 hashes a sixth, zero word into each entry.
  // A checkpoint with records knows which; one without can't.
  if (onChain.transcript !== proof.transcript && !from?.transcript.count) {
    const old = transcriptOf(read, true, from?.transcript);
    if (onChain.transcript === old.transcript) [proof, legacy] = [old, true];
  }
  if (
    onChain.transcript !== proof.transcript ||
    onChain.recordCount !== BigInt(proof.count) ||
    tokenIds.some((id, i) => onChain.hashes[i] !== proof.lastHash.get(id))
  ) {
    throw new ReplayError(
      "transcript_mismatch",
      `transcript_mismatch: the ${events.length} ballot events read don't match what the contract committed to at block ${readAt}`,
    );
  }
  const { receipts, burnedFrom } = withMoves(
    events.map((b, i): Receipt => ({
      tokenId: b.tokenId,
      nonce: "revoked" in b ? 0 : b.nonce,
      ballot: "revoked" in b ? null : hexToBytes(b.ballot),
      block: b.block ?? i + 1,
      ...("logIndex" in b && b.logIndex !== undefined ? { logIndex: b.logIndex } : {}),
      timestamp: b.timestamp,
    })),
    badgeMoves,
    from,
  );
  if (exactFrom !== undefined) checkTimes(receipts, from?.fold.time);
  // The transcript says nothing of burns and mints: a voter's badge that no longer exists
  // must have a burn after its last ballot and return, and one that exists no burn as its
  // last move, or one was missed. `gone` (the last receipt is a burn) and `burnedFrom` (the
  // last move is one) say all of it: a ballot and a return are judged alike. Without a burn
  // after it, either is missed if the badge is gone; with the badge there, only a return
  // whose last move is a burn could differ, and the moves being in chain order, that burn
  // is itself the last receipt.
  const gone = new Set(from?.fold.gone);
  for (const r of receipts) {
    if (r.ballot === null && !r.back) gone.add(r.tokenId);
    else gone.delete(r.tokenId);
  }
  const missed = tokenIds.filter((id, i) => {
    if (onChain.exists?.[i] === false) return !gone.has(id);
    return onChain.exists?.[i] === true && gone.has(id) && burnedFrom.has(id);
  });
  if (missed.length) {
    throw new ReplayError(
      "burns_mismatch",
      `burns_mismatch: badges ${
        missed.join(", ")
      } don't match the burns and mints read up to block ${readAt}`,
    );
  }
  // Rounds deployed with the ballot rules: the projects added on-chain since the deploy.
  // One the manifest doesn't have yet: its ballots can't be read, so hold the round
  // rather than refuse them (or settle without them).
  // (A correction past the checkpoint fills the slot of a project it already counts.)
  const addedAt = history ? (await history).addedAt : [];
  const projects = Math.max(from?.projects ?? 0, addedAt.length);
  if (history && projects > m.slugs.length) {
    throw new ReplayError(
      "round_out_of_date",
      `round_out_of_date: the contract has ${projects} projects, the manifest ${m.slugs.length}`,
    );
  }
  const eventBlocks = events.flatMap((b) => (b.block === undefined ? [] : [b.block]));
  const receiptBlocks = badgeMoves.length ? receipts.map((r) => r.block) : eventBlocks;
  // Finality read alongside the states (it is checked against the head after them).
  const early = src.finalized && src.blockAt ? src.finalized() : undefined;
  early?.catch(() => {});
  const sampled = opts.states ? await opts.states(receiptBlocks) : await chainStates(m, src, {
    now,
    receiptBlocks,
    cache: opts.cache,
    after: from?.block,
    eventsFrom: opts.eventsFrom,
  });
  if (from && (sampled.at(-1)?.block ?? -1) < from.block.block) {
    throw behind(sampled.at(-1)?.block ?? -1);
  }
  // Judged at the newest block's time (never past `now`): a tally time counts as passed
  // only once the chain has every block before it. The states end at the node's head.
  const tip = sampled.filter((x) => x.timestamp < now).at(-1);
  const at = tip ? judgedAt(now, tip.timestamp) : now;
  const states = from ? await statesFrom(m, src, from, sampled, at) : sampled;
  // The head: what the live tally, the page and the relay judge by.
  const head = states.filter((x) => x.timestamp < at).at(-1);
  if (!head) throw new ReplayError("no_head", "no_head: no chain state before now");
  let asks: bigint[] | undefined = head.asks;
  if (asks.length !== m.slugs.length) {
    opts.log?.(`vote asks: ${asks.length} at the head for ${m.slugs.length} projects`);
    asks = undefined;
  }
  const finalized = await finalizedBlock(
    src,
    { block: head.block, timestamp: head.timestamp },
    early,
  );
  const input = { schedule: m.schedule, m: m.slugs.length, states, receipts };
  const st = from ? resumedView(from, input, at) : view(genesis(), input, at);
  const settledBefore = new Set(from?.fold.settled.map((t) => t.tier));
  return Object.assign(st, {
    ...(st.closed ? {} : {
      lastChange: from
        ? changeSince(from, input, at)
        : lastChange(input, at, st, undefined, opts.lastChangeMemo),
    }),
    finalized,
    ...(head.valuation ? { valuation: head.valuation } : {}),
    settlementValuations: {
      ...from?.settlementValuations,
      ...Object.fromEntries(st.tiers.flatMap((t) => {
        if (t.status !== "settled" || settledBefore.has(t.tier)) return [];
        const state = states.filter((x) => x.timestamp < t.at).at(-1);
        return state?.valuation ? [[t.tier, state.valuation]] : [];
      })),
    },
    poolUsd: head.poolUsd,
    ...(asks ? { asks } : {}),
    withdrawnFlags: [...Array(m.slugs.length).keys()].filter((i) => head.withdrawn?.[i] === true),
    transcript: { block: readAt, records: proof.count, hash: proof.transcript, legacy },
    head: { block: head.block, timestamp: head.timestamp },
    resumed: from !== undefined,
    input,
    basis: {
      from,
      events: read.map((event, i) => ({ block: events[i].block ?? i + 1, event })),
      badgeMoves,
      addedAt,
      eventsFrom: opts.eventsFrom,
      // Not asked for: exact where the ballots' head is past S-Tier's first tally.
      exact: exactFrom !== undefined ||
        head.timestamp >= m.schedule.firstTallyAt[0] && readAt >= BigInt(head.block),
    },
  });
}

/** The round at `time`, going on from a checkpoint: where its fold can't be, no read can help. */
function resumedView(from: Checkpoint, input: ReplayInput, time: number): RoundState {
  try {
    return view(from.fold, input, time);
  } catch (e) {
    throw new ResumeError((e as Error).message);
  }
}

/** Throws unless the receipts can carry their blocks' times: from `least` on, one time a
 * block, and a later block's later. */
function checkTimes(receipts: Receipt[], least = 0) {
  for (const [i, r] of receipts.entries()) {
    const p = receipts[i - 1];
    const ok = r.timestamp >= least &&
      (!p || (p.block === r.block ? p.timestamp === r.timestamp : p.timestamp < r.timestamp));
    if (!ok) {
      throw new (r.timestamp < least ? ResumeError : Error)(
        `the ballots' times aren't their blocks' at block ${r.block}`,
      );
    }
  }
}

/** Every tally time of the round: each tier's first tally and its windows' cutoffs. */
export const tallyTimes = (s: ReplayInput["schedule"]): number[] =>
  s.firstTallyAt.flatMap((start, t) => [start, ...windowEnds(s, t)]);

/** The states to go on with from a checkpoint: its last one, then those sampled after its
 * block. The block itself is sampled here only when a tally judged by `at` needs it, as a
 * replay from the beginning does: no block came between it and the tally. (The tail's
 * states hold the last block before every later tally, so none of them is missing.) */
async function statesFrom(
  m: VoteManifest,
  src: StateSource,
  from: Checkpoint,
  sampled: ChainState[],
  at: number,
): Promise<ChainState[]> {
  const { block, timestamp, hash } = from.block;
  const last = { ...from.lastState, event: false };
  // The head is sampled whatever the block: at the checkpoint's own, it may be `last`.
  const tail = sampled.filter((x) => x.block > last.block);
  const judged = last.block < block &&
    tallyTimes(m.schedule).some((p) =>
      p > timestamp + 1 && p <= at && !tail.some((x) => x.timestamp < p)
    );
  if (!judged) return [last, ...tail];
  const x = await (src.stateAtHash ? src.stateAtHash(block, hash) : src.stateAt(block));
  if (x.timestamp !== timestamp) throw new ResumeError("the checkpoint's block changed");
  return [last, { block, ...x, event: false }, ...tail];
}

/** The last change to TheDAO's ballot at `time`, going on from a checkpoint. Its `moved` and
 * `amounts` are those at the change's own moment. `lastChange`, which looks back, compares
 * with the ballot just before the next input, or the head's after the newest: an ask that
 * drifted since may add an award to its list and not to this one. */
function changeSince(from: Checkpoint, input: ReplayInput, time: number): LastChange | null {
  const after = from.block.timestamp + 1;
  const { changes } = changesSince(from.fold, input, after, from.picture, time);
  const c = changes.filter((x) => x.moved.length || x.amounts.length).at(-1);
  return c ? { at: c.at, causes: c.causes, moved: c.moved, amounts: c.amounts } : from.lastChange;
}

/** The checkpoint at `block`, a finalized block `round` covers: at or before its head, and
 * at or after the checkpoint it resumed from. Only what blocks up to it decide goes in, so
 * every replay that covers it gives the same one (`sameCheckpoint`), wherever its head or
 * its own checkpoint was. Throws when no pool is known at the block. */
export function checkpointAt(round: Round, block: Checkpoint["block"]): Checkpoint {
  const { input, basis: { from, events, badgeMoves, addedAt, eventsFrom, exact } } = round;
  if (block.block > round.head.block || BigInt(block.block) > round.transcript.block) {
    throw new Error(`the replay doesn't reach block ${block.block}`);
  }
  if (from && block.block < from.block.block) {
    throw new ResumeError(`the replay starts after block ${block.block}, at ${from.block.block}`);
  }
  if (!exact) throw new Error("the ballots were read without exact times");
  const time = block.timestamp + 1;
  // The transcript is cut by block and the fold by time: at the same event, or not at all.
  const start = from?.fold.time ?? 0;
  if (
    input.receipts.some((r) =>
      r.timestamp < start || (r.block <= block.block) !== (r.timestamp < time)
    )
  ) {
    throw new (from ? ResumeError : Error)(
      `the ballots' blocks and times are cut apart at block ${block.block}`,
    );
  }
  const s = input.schedule;
  const receipts = input.receipts.filter((r) => r.block <= block.block);
  // The block's own state may be sampled for what comes after it (it is the head, or the
  // last block before a later tally): only one that its own events, its ballots in a tier's
  // span or a tally right after it ask for is in every replay.
  const end = windowEnds(s, s.firstTallyAt.length - 1).at(-1)!;
  const spans = [
    ...s.firstTallyAt.map((start, t) => [start, windowEnds(s, t).at(-1)!]),
    ...(eventsFrom === undefined ? [] : [[eventsFrom, end]]),
  ];
  const tallied = tallyTimes(s).includes(time) ||
    receipts.at(-1)?.block === block.block &&
      spans.some(([a, b]) => block.timestamp >= a && block.timestamp < b);
  const states = input.states.filter((x, i) =>
    x.block < block.block || x.block === block.block && (x.event || tallied || from && i === 0)
  );
  // Resumed, the first one is the checkpoint's with its event left out.
  const lastState = states.length === 1 && from ? from.lastState : states.at(-1);
  if (!lastState?.poolInitialized) {
    throw new (from ? ResumeError : Error)(`no pool at block ${block.block} yet`);
  }
  const upTo: ReplayInput = { ...input, states, receipts };
  const fold = advance(from?.fold ?? genesis(), upTo, time);
  const st = view(fold, upTo, time);
  const proof = transcriptOf(
    events.filter((e) => e.block <= block.block).map((e) => e.event),
    round.transcript.legacy,
    from?.transcript,
  );
  return {
    block,
    fold,
    transcript: proof,
    // Without a record, the two forms are the same.
    legacy: proof.count > 0 && round.transcript.legacy,
    projects: addedAt.reduce(
      (n, x, id) => x && x.block <= block.block ? Math.max(n, id + 1) : n,
      from?.projects ?? 0,
    ),
    lastState,
    settlementValuations: Object.fromEntries(
      fold.settled.flatMap(({ tier }) => {
        const v = round.settlementValuations[tier];
        return v ? [[tier, v]] : [];
      }),
    ),
    picture: ballotOf(st),
    lastChange: from ? changeSince(from, upTo, time) : lastChange(upTo, time, st),
    burnedFrom: withMoves([], badgeMoves.filter((x) => x.block <= block.block), from).burnedFrom,
  };
}

/** The round as JSON (what /api/vote/round serves, before its what-ifs): slugs for
 * initiatives, decimal strings for micro-USD. */
export function roundJson(st: Round, slugs: string[]) {
  const named = (cs: number[]) => cs.map((c) => slugs[c]);
  const money = (m: Map<number, bigint>) =>
    Object.fromEntries([...m].map(([c, v]) => [slugs[c], v.toString()]));
  /** tokenId → slug → what that badge paid for it (only what it paid). */
  const paidBy = (shares: Map<number, Map<string, bigint>>) => {
    const out: Record<string, Record<string, string>> = {};
    for (const [c, byBadge] of shares) {
      for (const [t, v] of byBadge) if (v > 0n) (out[t] ??= {})[slugs[c]] = v.toString();
    }
    return out;
  };
  const tier = (t: TierState) =>
    t.status === "settled"
      ? {
        tier: t.tier,
        status: t.status,
        at: t.at,
        forced: t.forced,
        // Settled since the checkpoint: not yet checked by a replay from the beginning.
        confirmed: st.finalized !== null && st.finalized.timestamp >= t.at &&
          (!st.basis.from || st.basis.from.fold.settled.some((x) => x.tier === t.tier)),
        ...(st.settlementValuations[t.tier] ? { valuation: st.settlementValuations[t.tier] } : {}),
        funded: named(t.funded),
        covered: named(t.covered),
        withdrawn: named(t.withdrawn),
        awards: money(t.awards),
        paid: paidBy(t.shares),
      }
      : t.status === "settling"
      ? {
        ...t,
        funded: named(t.funded),
        covered: named(t.covered),
        withdrawn: named(t.withdrawn),
      }
      : t;
  return {
    /** The newest block the round was judged at: nothing after it has happened yet. */
    head: st.head,
    finalized: st.finalized,
    ...(st.valuation ? { valuation: st.valuation } : {}),
    settlementCoverage: Object.fromEntries(
      st.tiers.flatMap((t) =>
        t.status !== "settled" ? [] : [...t.funded, ...t.covered].flatMap((i) => {
          const ask = st.asks?.[i];
          if (ask === undefined) return [];
          const award = t.awards.get(i) ?? 0n;
          return [[slugs[i], {
            awardUsd: award.toString(),
            askUsd: ask.toString(),
            shortfallUsd: (ask > award ? ask - award : 0n).toString(),
            excessAwardUsd: (award > ask ? award - ask : 0n).toString(),
          }]];
        })
      ),
    ),
    poolInitialized: st.poolInitialized,
    registrationClosesAt: st.registrationClosesAt,
    closed: st.closed,
    share: st.share.toString(),
    /** The pool on-chain now (micro-USD): what a new ballot's size is judged against. */
    poolUsd: st.poolUsd.toString(),
    /** Each initiative's ask on-chain now (micro-USD, manifest order): the head state's,
     * the same the live tally and the relay use; absent when the head has fewer projects
     * than the manifest. */
    ...(st.asks ? { asks: st.asks.map(String) } : {}),
    /** The contract's withdrawn flags at the head (slugs), a settled project's too: what
     * the ballot rules count. For display, `live.withdrawn`. */
    withdrawnFlags: named(st.withdrawnFlags ?? []),
    tiers: st.tiers.map(tier),
    accepted: Object.fromEntries(
      [...st.accepted].map((
        [t, b],
      ) => [t, `0x${[...b].map((x) => x.toString(16).padStart(2, "0")).join("")}`]),
    ),
    acceptedNonces: Object.fromEntries(st.acceptedNonces),
    /** tokenId → how many projects its ballot listed as sent (later ones are new to it). */
    acceptedLengths: Object.fromEntries(st.acceptedLengths),
    rejected: st.rejected,
    live: {
      funded: named(st.live.order),
      awards: money(st.live.awards),
      tiers: Object.fromEntries([...st.live.tiers].map(([c, t]) => [slugs[c], t])),
      paid: paidBy(st.live.shares),
      /** Asking $0 now: covered by donations, in no tier. */
      covered: named(st.live.covered),
      /** Withdrawn now: in no tier, and not covered. */
      withdrawn: named(st.live.withdrawn),
      ...(st.lastChange !== undefined
        ? { lastChange: st.lastChange && lastChangeJson(st.lastChange, slugs) }
        : {}),
      // The live tally's inputs, so a donation's preview re-runs it in the browser.
      ...(st.liveInputs ? { inputs: liveInputsJson(st.liveInputs, st.firstOpen) } : {}),
    },
  };
}

/** The last change as JSON: slugs for projects, decimal strings for micro-USD. */
export function lastChangeJson(c: LastChange, slugs: string[]) {
  return {
    at: c.at,
    causes: c.causes.map((x) =>
      x.kind === "ask"
        ? { kind: x.kind, slug: slugs[x.project], from: x.from.toString(), to: x.to.toString() }
        : x.kind === "pool"
        ? { kind: x.kind, from: x.from.toString(), to: x.to.toString() }
        : x.kind === "withdrawn"
        ? { kind: x.kind, slug: slugs[x.project], withdrawn: x.withdrawn }
        : x
    ),
    moved: c.moved.map((x) => ({ slug: slugs[x.project], from: x.from, to: x.to })),
    amounts: c.amounts.map((x) => slugs[x]),
  };
}
export type LastChangeJson = ReturnType<typeof lastChangeJson>;
