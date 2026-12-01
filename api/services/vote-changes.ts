/** What caused each change to TheDAO's ballot: the replay knows that an initiative's ask
 * moved (an `ask` cause, shared/vote/last-change.ts); the logs of the block it moved in
 * tell why. Only blocks with an `ask` cause are read, each by its hash, so a node that
 * lacks the block or has reorganised it away fails instead of answering empty. */
import { getAddress, type Hex, isAddressEqual, zeroAddress } from "viem";
import type { Change } from "../../shared/vote/changes.ts";
import type { ChangeCause } from "../../shared/vote/last-change.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import { COW_SETTLEMENT, MIN_ETH_DONATION, MIN_TOKEN_DONATION, TOKENS } from "../config.ts";
import {
  type BlockSource,
  enabled,
  type PledgeRecord,
  type ProjectConfig,
  type Transfer,
  wethOf,
} from "./vote-block-source.ts";
import { NATIVE } from "./vote-chain.ts";
import type { RoundLog } from "./vote-pinned.ts";

/** A cause with its `ask` resolved. USD amounts are micro-USD. */
export type LoggedCause =
  | Exclude<ChangeCause, { kind: "ask" }>
  /** `usd`: what the round counted. `donor` null: several senders, or none to name. */
  | { kind: "donation"; project: number; usd: bigint; donor: Hex | null; tx: Hex | null }
  /** `usd` 0n: cancelled; below `from`: lowered. `name` null: no site row for it. */
  | { kind: "pledge"; project: number; usd: bigint; from: bigint; name: string | null }
  | { kind: "goal"; project: number; from: bigint; to: bigint }
  | { kind: "account"; project: number }
  | { kind: "moneyOut"; project: number; usd: bigint }
  /** `change`: what the ask moved by. `token` and `amount` (the symbol, and its raw
   * units): what came in, when it was one listed token. */
  | {
    kind: "swap";
    project: number;
    change: bigint;
    token: string | null;
    amount: bigint | null;
    tx: Hex;
  }
  /** ETH wrapped into WETH, which the round doesn't count. */
  | { kind: "wrap"; project: number; wei: bigint; tx: Hex }
  /** No log explains it. */
  | { kind: "ask"; project: number; from: bigint; to: bigint };

type Ask = Extract<ChangeCause, { kind: "ask" }>;
/** A cause and the log it was read from. */
type Listed = { cause: LoggedCause; logIndex: number };

/** The order of the spec's table (an ask no log explains comes after the rows that do). */
const ORDER: LoggedCause["kind"][] = [
  "ballot",
  "revoked",
  "donation",
  "pledge",
  "goal",
  "account",
  "moneyOut",
  "swap",
  "wrap",
  "ask",
  "pool",
  "withdrawn",
  "settled",
];
const row = (c: LoggedCause) =>
  // New voters before changed ballots; a swap and a wrap share their row.
  c.kind === "ballot" && c.first ? -1 : ORDER.indexOf(c.kind === "wrap" ? "swap" : c.kind);
const projectOf = (c: LoggedCause) => "project" in c ? c.project : -1;

/** A change's causes, each `ask` turned into what the logs of its block (`d.block`, the
 * change's) say happened. Rejects when a read fails: the caller tries again. */
export async function resolveCauses(
  c: Change,
  d: {
    source: BlockSource;
    m: VoteManifest;
    /** The company of the site's pledge row with this on-chain id. */
    pledges: (id: Hex) => string | null;
    block: { block: number; hash: Hex };
  },
): Promise<LoggedCause[]> {
  const asks = c.causes.filter((x): x is Ask => x.kind === "ask");
  const listed: Listed[] = c.causes.flatMap((x) =>
    x.kind === "ask" ? [] : [{ cause: x, logIndex: 0 }]
  );
  if (asks.length) {
    const { source, block: { hash } } = d;
    const [read, moves, configs] = await Promise.all([
      source.roundLogs(hash),
      source.transfers(hash),
      source.configs(hash),
    ]);
    const logs = read.toSorted((a, b) => a.logIndex - b.logIndex);
    const pledged = await pledgeCauses(d, logs);
    for (const ask of asks) {
      listed.push(...await askCauses(d, ask, { logs, moves, configs, pledged }));
    }
  }
  return listed.sort((a, b) =>
    row(a.cause) - row(b.cause) || projectOf(a.cause) - projectOf(b.cause) ||
    a.logIndex - b.logIndex
  ).map((x) => x.cause);
}

type Deps = Parameters<typeof resolveCauses>[1];
type PledgeCause = {
  cause: Extract<LoggedCause, { kind: "pledge" }>;
  logIndex: number;
};

/** Every pledge the block set, in log order: what it was, and what it became. A pledge
 * in a token is worth, before and after, what the round counts it as at this block. */
async function pledgeCauses(d: Deps, logs: RoundLog[]): Promise<PledgeCause[]> {
  const { source, block: { hash } } = d;
  const set = logs.filter((l) => l.eventName === "PledgeSet");
  if (!set.length) return [];
  const ids = [...new Set(set.map((l) => l.args.pledgeId as Hex))];
  const before = await source.pledgesBefore(hash, ids);
  const now = new Map(ids.map((id, i) => [id, before[i]]));
  const worth = async (p: PledgeRecord) =>
    p.currency === 0 || p.amount === 0n
      ? p.amount
      : await source.quoteUsd(hash, p.currency, p.amount);
  const out: PledgeCause[] = [];
  for (const { args, logIndex } of set) {
    const was = now.get(args.pledgeId) ?? null;
    const is: PledgeRecord = {
      project: Number(args.initiativeId),
      currency: Number(args.currencyId),
      amount: args.amount,
    };
    now.set(args.pledgeId, is);
    const [from, usd] = [was ? await worth(was) : 0n, await worth(is)];
    const name = d.pledges(args.pledgeId);
    const add = (project: number, from: bigint, usd: bigint) =>
      out.push({ cause: { kind: "pledge", project, usd, from, name }, logIndex });
    if (was && was.project !== is.project) {
      add(was.project, from, 0n);
      add(is.project, 0n, usd);
    } else add(is.project, from, usd);
  }
  return out;
}

/** What moved one project's ask in a block: every amount is the block's own, from the
 * round's figures at its parent and at it. The `ask` cause only says where to look, and is
 * the answer when nothing in the block explains it (a price that drifted). With an account
 * change, what the new account holds can't be told from what it was sent in the block: the
 * account change stands and no donation is named. */
async function askCauses(
  d: Deps,
  ask: Ask,
  b: {
    logs: RoundLog[];
    moves: Transfer[];
    configs: { before: ProjectConfig[]; after: ProjectConfig[] };
    pledged: PledgeCause[];
  },
): Promise<Listed[]> {
  const { source, m, block: { hash } } = d;
  const { project } = ask;
  const currencies = enabled(m);
  const out: Listed[] = [];
  // Across the block alone, from its parent's figures (0n: added in it). The ask cause
  // also holds the price drift since the state the replay sampled before it.
  const from = askOf(b.configs.before[project]);
  const to = askOf(b.configs.after[project]);
  /** The drop in the ask that is not explained yet. */
  let left = from - to;

  const pledged = b.pledged.filter((p) => p.cause.project === project);
  for (const p of pledged) {
    left -= p.cause.usd - p.cause.from;
    if (p.cause.usd !== p.cause.from) out.push(p);
  }
  const logged = b.logs.filter((l) =>
    l.args.initiativeId !== undefined && Number(l.args.initiativeId) === project
  );
  let config: Omit<ProjectConfig, "totalUsd"> | undefined = b.configs.before[project];
  for (const { eventName, args, logIndex } of logged) {
    if (eventName !== "InitiativeConfigured") continue;
    // An initiative added in this block had no goal or account before.
    if (config && config.goalUsd !== args.goalUsd) {
      out.push({
        cause: { kind: "goal", project, from: config.goalUsd, to: args.goalUsd },
        logIndex,
      });
      left -= config.goalUsd - args.goalUsd;
    }
    if (config && !isAddressEqual(config.account, args.account)) {
      out.push({ cause: { kind: "account", project }, logIndex });
    }
    config = { account: args.account, goalUsd: args.goalUsd };
  }

  // The account before the block and the one after it, for all of the block.
  const accounts = new Set(
    [b.configs.before[project], b.configs.after[project]]
      .flatMap((x) => x ? [x.account.toLowerCase()] : []),
  );
  const own = (a: Hex) => accounts.has(a.toLowerCase());
  const currencyOf = (t: Transfer) =>
    currencies.find((c) =>
      t.kind === "eth" ? NATIVE.test(c.asset) : t.kind === "token" && same(c.asset, t.asset)
    );
  const worth = async (moves: Transfer[]) => {
    let usd = 0n;
    for (const t of moves) {
      const currency = currencyOf(t);
      if (currency) usd += await source.quoteUsd(hash, currency.id, t.value);
    }
    return usd;
  };
  const moves = b.moves.filter((t) => own(t.from) || own(t.to));
  const paid = moves.filter((t) => (t.kind === "token" || t.kind === "eth") && t.value > 0n);
  const incoming = paid.filter((t) => own(t.to) && !own(t.from));

  const weth = wethOf(m);
  const wraps = currencies.some((c) => weth && same(c.asset, weth))
    ? []
    : moves.filter((t) => t.kind === "wrap");
  const ether = currencies.find((c) => NATIVE.test(c.asset));
  for (const t of wraps) {
    out.push({ cause: { kind: "wrap", project, wei: t.value, tx: t.tx }, logIndex: t.logIndex });
    if (ether) left += await source.quoteUsd(hash, ether.id, t.value);
  }

  const swaps: Transfer[][] = [];
  const given: Transfer[] = [];
  for (const tx of new Set(incoming.map((t) => t.tx))) {
    const got = incoming.filter((t) => t.tx === tx);
    if (await source.isSwap(hash, tx, got[0].to)) swaps.push(got);
    else given.push(...withoutDust(got.filter(currencyOf)));
  }

  if (given.length && !out.some((x) => x.cause.kind === "account")) {
    // What is left of the drop, and no more than its transfers are worth. Beside a swap,
    // whose own part no log tells, what is left is only known where the goal got covered.
    const value = await worth(given);
    const usd = left < value && (!swaps.length || to === 0n) ? left : value;
    if (usd > 0n) {
      const senders = [...new Set(given.map((t) => getAddress(t.from)))];
      const txs = [...new Set(given.map((t) => t.tx))];
      const named = senders.length === 1 && !same(senders[0], COW_SETTLEMENT) &&
        senders[0] !== zeroAddress;
      out.push({
        cause: {
          kind: "donation",
          project,
          usd,
          donor: named ? senders[0] : null,
          tx: txs.length === 1 ? txs[0] : null,
        },
        logIndex: given[0].logIndex,
      });
      left -= usd;
    }
  }

  // The swaps have the rest, each by what came in for it.
  const values = await Promise.all(swaps.length > 1 ? swaps.map(worth) : []);
  const total = values.reduce((a, x) => a + x, 0n);
  let rest = -left;
  for (const [i, got] of swaps.entries()) {
    const change = i === swaps.length - 1
      ? rest
      : total
      ? -left * values[i] / total
      : -left / BigInt(swaps.length);
    rest -= change;
    const tokens = new Set(got.map((t) => t.asset.toLowerCase()));
    const token = tokens.size === 1 ? symbolOf(m, got[0]) : null;
    out.push({
      cause: {
        kind: "swap",
        project,
        change,
        token,
        amount: token ? got.reduce((a, t) => a + t.value, 0n) : null,
        tx: got[0].tx,
      },
      logIndex: got[0].logIndex,
    });
  }

  // Money that left shows in a log too: a price can raise an ask with no one moving any.
  const wentOut = moves.filter((t) =>
    t.kind === "run" || (paid.includes(t) && own(t.from) && !own(t.to) && currencyOf(t))
  );
  if (
    to > from && !logged.length && !pledged.length && !wraps.length && !swaps.length &&
    wentOut.length
  ) {
    out.push({
      cause: { kind: "moneyOut", project, usd: to - from },
      logIndex: wentOut[0].logIndex,
    });
  }
  return out.length ? out : [{ cause: ask, logIndex: 0 }];
}

/** One transaction's transfers without what a sender sent less of than the donation feed
 * credits (a token the site doesn't list has no minimum). */
function withoutDust(given: Transfer[]): Transfer[] {
  const sums = new Map<string, bigint>();
  const key = (t: Transfer) => `${t.from}${t.asset}`.toLowerCase();
  for (const t of given) sums.set(key(t), (sums.get(key(t)) ?? 0n) + t.value);
  return given.filter((t) => sums.get(key(t))! >= minimumOf(t));
}
function minimumOf(t: Transfer): bigint {
  const raw = (min: number, decimals: number) =>
    BigInt(Math.round(min * 1e6)) * 10n ** BigInt(decimals) / 1_000_000n;
  if (t.kind === "eth") return raw(MIN_ETH_DONATION, 18);
  const token = Object.entries(TOKENS).find(([, [a]]) => same(a, t.asset));
  return token ? raw(MIN_TOKEN_DONATION[token[0]] ?? 1, token[1][1]) : 0n;
}

const askOf = (x?: ProjectConfig) => x && x.goalUsd > x.totalUsd ? x.goalUsd - x.totalUsd : 0n;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const symbolOf = (m: VoteManifest, t: Transfer): string | null =>
  t.kind === "eth"
    ? "ETH"
    : (m.currencies ?? []).slice(1).find((c) => same(c.asset, t.asset))?.symbol ??
      Object.entries(TOKENS).find(([, [a]]) => same(a, t.asset))?.[0] ?? null;
