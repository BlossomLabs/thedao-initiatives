/** A chain the vote's change log job runs against: blocks every 12 s, a settable head and
 * finalized block, reorganisations by hash, every kind of input, prices that drift, reads
 * that fail, and a count of every read. The state at a block is folded from its events. */
import { assert, assertEquals } from "@std/assert";
import { type Hex, keccak256, pad, toHex, zeroAddress, zeroHash } from "viem";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import type { BadgeMove, BallotEvent } from "../../shared/vote/replay-round.ts";
import { type TranscriptEvent, transcriptOf } from "../../shared/vote/transcript.ts";
import { TOKENS } from "../config.ts";
import type { changeLog, Entry } from "../services/vote-change-log.ts";
import type { BlockSource, ProjectConfig, Transfer } from "../services/vote-block-source.ts";
import type { VoteRound } from "../services/vote-chain.ts";
import type { RoundLog } from "../services/vote-pinned.ts";

export const usd = (n: number) => BigInt(Math.round(n * 1e6));
export const ETHER = 10n ** 18n;
const addr = (n: number): Hex => pad(toHex(n), { size: 20 });
export const account = (project: number) => addr(0xacc0 + project);
export const donor = (n: number) => addr(0xd000 + n);
export const VOTER = addr(0x7071);
export const BADGE = addr(0xbad6e);
const USDC = TOKENS.USDC[0] as Hex;

export type Ev =
  | { k: "ballot"; token: string; ballot: Hex }
  | { k: "burn"; token: string }
  /** `to`: another wallet than VOTER. */
  | { k: "mint"; token: string; to?: Hex }
  /** USDC: a Transfer log. */
  | { k: "donate"; project: number; usd: bigint; by?: number }
  /** `silent`: no log (a validator withdrawal). */
  | { k: "ethIn"; project: number; wei: bigint; silent?: boolean }
  | { k: "ethOut"; project: number; wei: bigint }
  /** A log of an account's that changes nothing. */
  | { k: "safeLog"; project: number }
  | { k: "pledge"; id: Hex; project: number; usd: bigint }
  | { k: "goal"; project: number; usd: bigint }
  | { k: "pool"; usd: bigint }
  | { k: "withdraw"; project: number; on: boolean };
type State = {
  goals: bigint[];
  usdc: bigint[];
  wei: bigint[];
  pledges: Map<Hex, { project: number; usd: bigint }>;
  pool: bigint | null;
  withdrawn: boolean[];
  nonces: Map<string, number>;
  burned: Set<string>;
  /** Corrections so far, and the block of the last. */
  revision: number;
  anchor: number;
};
export type Block = { n: number; ts: number; hash: Hex; events: Ev[]; state: State };

export const M = 4;
const START = 1_000_000;
export const SLOT = 12;
/** When block `n` is, while no slot is missed. */
export const at = (n: number) => START + SLOT * n;

export type Rules = {
  /** S-Tier's, A-Tier's and B-Tier's first tallies, and the first window's length. */
  first: [number, number, number];
  window: number;
  drift: boolean;
};
export class FakeChain {
  blocks: Block[] = [];
  final = 1;
  /** Every read, by name. */
  counts: Record<string, number> = {};
  calls = 0;
  /** The read to fail at, counted over the newest round's only. */
  failIn = Infinity;
  #newest?: unknown;
  /** Run before each read answers. */
  onCall?: (name: string, call: number) => unknown;
  /** Blocks (by hash) whose donations and other ask-side logs the node doesn't give until
   * they are final, though the state at them is there. */
  hidden = new Set<Hex>();
  /** The node doesn't have the transactions yet. */
  noReceipts = false;
  #salt = 0;

  constructor(readonly rules: Rules) {
    this.add([]);
    this.add([{ k: "pool", usd: usd(400) }]);
  }

  get head(): Block {
    return this.blocks.at(-1)!;
  }

  /** A block more; `skip`: the slots missed before it. */
  add(events: Ev[] = [], skip = 0): Block {
    const n = this.blocks.length;
    const ts = n ? this.head.ts + SLOT * (1 + skip) : START;
    const hash = keccak256(toHex(`${n}:${++this.#salt}`));
    const state = apply(n ? this.head.state : null, n, events);
    this.blocks.push({ n, ts, hash, events, state });
    return this.head;
  }
  /** Empty blocks up to `n`. */
  to(n: number): this {
    while (this.head.n < n) this.add();
    return this;
  }
  /** The last `depth` blocks are gone. */
  drop(depth: number) {
    if (this.head.n - depth < this.final) throw new Error("final blocks stay");
    this.blocks.length -= depth;
  }
  finalize(n = this.head.n) {
    this.final = Math.max(this.final, n);
  }
  /** Reads since the last call of this. */
  taken(): Record<string, number> {
    const out = this.counts;
    this.counts = {};
    return out;
  }

  asksAt(b: Block): bigint[] {
    return b.state.goals.map((goal, c) => {
      const left = goal - this.totalAt(b, c);
      return left > 0n ? left : 0n;
    });
  }
  /** Micro-USD an ether is worth at a block. */
  price(b: Block): bigint {
    return this.rules.drift ? usd(2000 + ((b.n * 7) % 11) * 60) : usd(2000);
  }
  totalAt(b: Block, c: number): bigint {
    const pledged = [...b.state.pledges.values()].reduce(
      (a, p) => a + (p.project === c ? p.usd : 0n),
      0n,
    );
    return b.state.usdc[c] + pledged + b.state.wei[c] * this.price(b) / ETHER;
  }

  manifest(): VoteManifest {
    const { first, window } = this.rules;
    const { state, n, ts, hash } = this.head;
    const schedule = { opensAt: at(5), firstTallyAt: first, initialWindow: window, maxWindows: 3 };
    const currency = (symbol: string, asset: Hex) => ({ symbol, asset, usdFeed: addr(0) });
    return {
      kind: "real",
      chainId: 1,
      badge: BADGE,
      contract: addr(0xc0),
      deployBlock: 1,
      opensAt: schedule.opensAt,
      closesAt: first[2] + 2 * window,
      schedule,
      poolUsd: "0",
      slugs: ["foo", "bar", "baz", "qux"],
      projects: state.goals.map((g) => ({ goalUsd: String(g), rfp: false, groups: [] })),
      groups: [],
      independentTiers: 1,
      ballotRules: true,
      currencies: [currency("USD", addr(0)), currency("ETH", addr(0)), currency("USDC", USDC)],
      accounts: state.goals.map((_, c) => account(c)),
      configRevision: String(state.revision),
      configAnchor: { block: state.anchor, hash: this.blocks[state.anchor].hash },
      readAt: { block: n, timestamp: ts, hash },
    };
  }

  /** The round pinned at the head, as a node serves it from then on. */
  round(m = this.manifest()): VoteRound {
    const pin = { block: m.readAt!.block, timestamp: m.readAt!.timestamp, hash: m.readAt!.hash! };
    const me = this.#newest = {};
    const read = async <T>(name: string, of: () => T): Promise<T> => {
      const fails = me === this.#newest && --this.failIn === 0;
      this.counts[name] = (this.counts[name] ?? 0) + 1;
      const call = ++this.calls;
      await this.onCall?.(name, call);
      if (fails) {
        throw new Error(`HTTP request failed.\nURL: https://node.example/secret-key\n${name}`);
      }
      return of();
    };
    const block = (n: number): Block => {
      const b = this.blocks[n];
      if (!b) throw new Error(`no block ${n}`);
      return b;
    };
    const byHash = (hash: Hex): Block => {
      const b = this.blocks.find((x) => x.hash === hash);
      if (!b) throw new Error(`block ${hash} is not canonical`);
      return b;
    };
    const hides = (b: Block) => b.n > this.final && this.hidden.has(b.hash);
    const ref = (b: Block) => ({ block: b.n, timestamp: b.ts, hash: b.hash });
    const inRange = (from: number, to: number, ks: Ev["k"][]) =>
      this.blocks.slice(Math.max(0, from), to + 1)
        .filter((b) => !hides(b) && b.events.some((e) => ks.includes(e.k))).map((b) => b.n);
    const state = (b: Block) => ({
      timestamp: b.ts,
      asks: this.asksAt(b),
      poolUsd: b.state.pool ?? 0n,
      poolInitialized: b.state.pool !== null,
      withdrawn: [...b.state.withdrawn],
      valuation: { available: true, issues: [] },
    });
    /** Everything of one kind up to the pin, in chain order. */
    const records = (to: number) =>
      this.blocks.slice(0, to + 1).flatMap((b) =>
        b.events.map((e, logIndex) => ({ b, e, logIndex }))
      );
    const transcript = (to: number) => {
      const nonces = new Map<string, number>();
      return records(to).flatMap(({ e }): TranscriptEvent[] => {
        if (e.k !== "ballot") return [];
        const nonce = (nonces.get(e.token) ?? 0) + 1;
        nonces.set(e.token, nonce);
        return [{ tokenId: e.token, voter: VOTER, nonce: BigInt(nonce), ballot: e.ballot }];
      });
    };
    const atPin = () => {
      if (this.blocks[pin.block]?.hash !== pin.hash) throw new Error("the pin is not canonical");
    };
    const configsAt = (b: Block | undefined): ProjectConfig[] =>
      b
        ? b.state.goals.map((goalUsd, c) => ({
          account: account(c),
          goalUsd,
          totalUsd: this.totalAt(b, c),
        }))
        : [];
    const tx = (b: Block, i: number) => keccak256(toHex(`tx:${b.hash}:${i}`));

    const blocks: BlockSource = {
      roundLogs: (hash) =>
        read("roundLogs", () => {
          const b = byHash(hash);
          return b.events.flatMap((e, logIndex): RoundLog[] => {
            const log = (eventName: string, args: unknown) => [
              { eventName, args, block: b.n, blockHash: hash, logIndex },
            ];
            switch (e.k) {
              case "pledge":
                return log("PledgeSet", {
                  pledgeId: e.id,
                  initiativeId: BigInt(e.project),
                  currencyId: 0n,
                  amount: e.usd,
                });
              case "goal":
                return log("InitiativeConfigured", {
                  initiativeId: BigInt(e.project),
                  account: account(e.project),
                  goalUsd: e.usd,
                });
              case "pool":
                return log("PoolUsdSet", { amountUsd: e.usd });
              default:
                return [];
            }
          });
        }),
      transfers: (hash) =>
        read("transfers", () => {
          const b = byHash(hash);
          return b.events.flatMap((e, logIndex): Transfer[] => {
            const base = { tx: tx(b, logIndex), logIndex };
            switch (e.k) {
              case "donate":
                return [{
                  kind: "token",
                  asset: USDC,
                  from: donor(e.by ?? 1),
                  to: account(e.project),
                  value: e.usd,
                  ...base,
                }];
              case "ethIn":
                return e.silent ? [] : [{
                  kind: "eth",
                  asset: addr(0),
                  from: donor(2),
                  to: account(e.project),
                  value: e.wei,
                  ...base,
                }];
              case "ethOut":
              case "safeLog": {
                const a = account(e.project);
                return [{ kind: "run", asset: addr(0), from: a, to: a, value: 0n, ...base }];
              }
              default:
                return [];
            }
          });
        }),
      configs: (hash) =>
        read("configs", () => {
          const b = byHash(hash);
          return { before: configsAt(this.blocks[b.n - 1]), after: configsAt(b) };
        }),
      pledgesBefore: (hash, ids) =>
        read("pledgesBefore", () => {
          const before = this.blocks[byHash(hash).n - 1].state.pledges;
          return ids.map((id) => {
            const p = before.get(id);
            return p ? { project: p.project, currency: 0, amount: p.usd } : null;
          });
        }),
      quoteUsd: (hash, currency, amount) =>
        read(
          "quoteUsd",
          () => currency === 1 ? amount * this.price(byHash(hash)) / ETHER : amount,
        ),
      isSwap: (_hash, id) =>
        read("isSwap", () => {
          if (this.noReceipts) throw new Error(`no receipt yet for ${id}`);
          return false;
        }),
    };
    return {
      manifest: m,
      blocks,
      chain: {
        ballots: (after?: number, exactFrom?: number) =>
          read("ballots", () => {
            const exact = pin.timestamp >= (exactFrom ?? m.schedule.firstTallyAt[0]);
            const nonces = new Map<string, number>();
            const events: BallotEvent[] = [];
            const badgeMoves: BadgeMove[] = [];
            const holder = new Map<string, Hex>();
            for (const { b, e, logIndex } of records(pin.block)) {
              if (e.k === "ballot") nonces.set(e.token, (nonces.get(e.token) ?? 0) + 1);
              const held = "token" in e ? holder.get(e.token) ?? VOTER : VOTER;
              const to = e.k === "mint" ? e.to ?? VOTER : zeroAddress;
              if (e.k === "mint") holder.set(e.token, to);
              if (b.n <= (after ?? -1)) continue;
              const timestamp = exact ? b.ts : pin.timestamp;
              if (e.k === "burn" || e.k === "mint") {
                const from = e.k === "burn" ? held : zeroAddress;
                badgeMoves.push({ tokenId: e.token, from, to, timestamp, block: b.n, logIndex });
              }
              if (e.k !== "ballot") continue;
              events.push({
                tokenId: e.token,
                ballot: e.ballot,
                voter: VOTER,
                nonce: nonces.get(e.token)!,
                timestamp,
                block: b.n,
                logIndex,
              });
            }
            return { events, badgeMoves, block: BigInt(pin.block) };
          }),
        committed: (n: bigint, ids: bigint[]) =>
          read("committed", () => {
            atPin();
            const t = transcriptOf(transcript(Number(n)));
            const { burned } = block(Number(n)).state;
            return {
              transcript: t.transcript,
              recordCount: BigInt(t.count),
              hashes: ids.map((id) => t.lastHash.get(String(id)) ?? zeroHash),
              exists: ids.map((id) => !burned.has(String(id))),
            };
          }),
        rulesHistory: (after?: number) =>
          read("rulesHistory", () => {
            const addedAt: { block: number; logIndex: number }[] = [];
            if ((after ?? 0) < 1) {
              for (let c = 0; c < M; c++) addedAt[c] = { block: 1, logIndex: c };
            }
            for (const { b, e, logIndex } of records(pin.block)) {
              if (e.k === "goal" && b.n > (after ?? 0)) {
                addedAt[e.project] ??= { block: b.n, logIndex };
              }
            }
            return { addedAt, pool: [] };
          }),
      } as unknown as VoteRound["chain"],
      source: {
        head: () => Promise.resolve(pin),
        confirmHead: () =>
          read("confirmHead", () => {
            atPin();
            return pin;
          }),
        blockAt: (n) => read("blockAt", () => n === pin.block ? pin : ref(block(n))),
        finalized: () => read("finalized", () => ref(block(Math.min(this.final, pin.block)))),
        blockBefore: (time) =>
          read("blockBefore", () => {
            const b = this.blocks.slice(0, pin.block + 1).filter((x) => x.ts < time).at(-1);
            if (!b) throw new Error(`no block before ${time}`);
            return ref(b);
          }),
        stateAt: (n) => read("stateAt", () => state(block(n))),
        stateAtHash: (_n, hash) => read("stateAt", () => state(byHash(hash))),
        accountingEventBlocks: (from, to) =>
          read(
            "accountingEventBlocks",
            () => inRange(from, to, ["pledge", "pool", "withdraw", "goal"]),
          ),
        balanceChangeBlocks: (from, to) =>
          read("balanceChangeBlocks", () => inRange(from, to, ["donate", "ethIn", "ethOut"])),
        activity: (from, to) =>
          read("activity", () => {
            return this.blocks.slice(from, to + 1)
              .some((b) => !hides(b) && b.events.some((e) => !(e.k === "ethIn" && e.silent)));
          }),
        ethBalances: (n) => read("ethBalances", () => block(n).state.wei.join()),
      },
    };
  }
}

function apply(before: State | null, n: number, events: Ev[]): State {
  const s: State = before
    ? {
      goals: [...before.goals],
      usdc: [...before.usdc],
      wei: [...before.wei],
      pledges: new Map(before.pledges),
      pool: before.pool,
      withdrawn: [...before.withdrawn],
      nonces: new Map(before.nonces),
      burned: new Set(before.burned),
      revision: before.revision,
      anchor: before.anchor,
    }
    : {
      goals: Array(M).fill(usd(150)),
      usdc: Array(M).fill(0n),
      wei: Array(M).fill(0n),
      pledges: new Map(),
      pool: null,
      withdrawn: Array(M).fill(false),
      nonces: new Map(),
      burned: new Set(),
      revision: 0,
      anchor: 0,
    };
  for (const e of events) {
    switch (e.k) {
      case "ballot":
        s.nonces.set(e.token, (s.nonces.get(e.token) ?? 0) + 1);
        break;
      case "burn":
        s.burned.add(e.token);
        break;
      case "mint":
        s.burned.delete(e.token);
        break;
      case "donate":
        s.usdc[e.project] += e.usd;
        break;
      case "ethIn":
        s.wei[e.project] += e.wei;
        break;
      case "ethOut":
        s.wei[e.project] -= e.wei;
        break;
      case "pledge":
        s.pledges.set(e.id, { project: e.project, usd: e.usd });
        break;
      case "goal":
        s.goals[e.project] = e.usd;
        s.revision++;
        s.anchor = n;
        break;
      case "pool":
        s.pool = e.usd;
        break;
      case "withdraw":
        s.withdrawn[e.project] = e.on;
        break;
      case "safeLog":
        break;
    }
  }
  return s;
}

/** What a reader who looks at any time sees of an entry that was ever final. */
export function finalReader() {
  let held: Entry[] = [];
  let rewrites = 0;
  return {
    get rewrites() {
      return rewrites;
    },
    get held() {
      return held.length;
    },
    async look(log: ReturnType<typeof changeLog>, why = "") {
      const { entries, head } = await log.page(0, 500);
      assert(head.rewrites >= rewrites, `${why}: rewrites went down`);
      if (head.rewrites === rewrites) {
        assertEquals(entries.slice(0, held.length), held, `${why}: a final entry changed`);
      }
      const first = entries.findIndex((e) => !e.final);
      held = first < 0 ? entries : entries.slice(0, first);
      assert(entries.slice(held.length).every((e) => !e.final), `${why}: not a prefix`);
      rewrites = head.rewrites;
    },
  };
}
