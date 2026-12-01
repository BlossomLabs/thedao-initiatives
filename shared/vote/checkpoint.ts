/** A saved replay: the fold up to a finalized block, with what the next run needs to go
 * on from the block after it (the spec's "Resuming the replay"). It has a JSON form
 * (bigints, Maps and Sets tagged), an identity key, and a decoder that checks what
 * it reads: a stored checkpoint is data, never trusted. Browser and Deno. */
import type { ChainInputs } from "./chain.ts";
import type { Tier } from "./ballot.ts";
import type { LastChange } from "./last-change.ts";
import type { VoteManifest } from "./manifest.ts";
import type {
  ChainState,
  Fold,
  Look,
  Rejection,
  Settled,
  ValuationEvidence,
} from "./quiet-ending.ts";
import type { TranscriptState } from "./transcript.ts";

type Hex = `0x${string}`;

/** Bumped whenever the replay's results change (a pinned-hash test says when). */
export const ENGINE_VERSION = 1;

/** TheDAO's ballot as one picture: each initiative's tier and award. */
export type Picture = Map<number, { tier: Tier; award: bigint }>;

/** `fold` holds only for the same `schedule` and `m`: `checkpointKey` guarantees that. */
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
  /** The wallet (in lower case) each badge whose last move is a burn was burned from: a
   * mint back to it returns its ballot. */
  burnedFrom: Map<string, string>;
};

/** A checkpoint that can't be gone on from, whatever is read again: replay from the
 * beginning. */
export class ResumeError extends Error {}

/** What makes a checkpoint usable for a round: any difference starts the replay again. */
export function checkpointKey(m: VoteManifest): string {
  const s = m.schedule;
  return JSON.stringify([
    m.contract.toLowerCase(),
    [s.opensAt, ...s.firstTallyAt, s.initialWindow, s.maxWindows],
    m.slugs.length,
    m.configRevision ?? null,
    m.configAnchor?.hash.toLowerCase() ?? null,
    ENGINE_VERSION,
  ]);
}

const VERSION = 1;

// ---- text form: plain JSON plus tags for what JSON lacks ----

/** Keys sorted, so equal checkpoints are equal text; Maps and Sets keep their order. */
function tag(x: unknown): unknown {
  if (typeof x === "bigint") return { $bigint: x.toString() };
  if (x instanceof Map) return { $map: [...x].map(([k, v]) => [tag(k), tag(v)]) };
  if (x instanceof Set) return { $set: [...x].map(tag) };
  if (Array.isArray(x)) return x.map(tag);
  if (x && typeof x === "object") {
    return Object.fromEntries(
      Object.entries(x).filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, tag(v)]),
    );
  }
  return x;
}

const bad = (what: string): never => {
  throw new Error(`checkpoint: ${what}`);
};

function untag(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(untag);
  if (x === null || typeof x !== "object") return x;
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 1 && keys[0].startsWith("$")) {
    const v = o[keys[0]];
    switch (keys[0]) {
      case "$bigint":
        if (typeof v !== "string" || !/^-?\d+$/.test(v)) return bad("a bigint is not decimal");
        return BigInt(v);
      case "$map":
        if (!Array.isArray(v) || v.some((e) => !Array.isArray(e) || e.length !== 2)) {
          return bad("a map is not entries");
        }
        return new Map(v.map(([k, val]) => [untag(k), untag(val)]));
      case "$set":
        if (!Array.isArray(v)) return bad("a set is not a list");
        return new Set(v.map(untag));
      default:
        return bad(`unknown tag ${keys[0]}`);
    }
  }
  return Object.fromEntries(Object.entries(o).map(([k, val]) => [k, untag(val)]));
}

/** Equal values give equal text. The text back is unchecked: the caller says its shape. */
export const toText = (x: unknown): string => JSON.stringify(tag(x));
export const fromText = (text: string): unknown => untag(JSON.parse(text));

// ---- checks: each returns its input typed, or throws ----

type Check<T> = (x: unknown) => T;
const isObj = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x) && !(x instanceof Map) &&
  !(x instanceof Set);
const num: Check<number> = (x) =>
  typeof x === "number" && Number.isFinite(x) ? x : bad("expected a number");
const str: Check<string> = (x) => typeof x === "string" ? x : bad("expected a string");
const bool: Check<boolean> = (x) => typeof x === "boolean" ? x : bad("expected a boolean");
const big: Check<bigint> = (x) => typeof x === "bigint" ? x : bad("expected a bigint");
const hex: Check<Hex> = (x) =>
  typeof x === "string" && /^0x[0-9a-fA-F]*$/.test(x) ? x as Hex : bad("expected hex");
const wallet: Check<string> = (x) =>
  typeof x === "string" && /^0x[0-9a-f]{40}$/.test(x) ? x : bad("expected a wallet");
const oneOf = <T extends string | number>(...vs: T[]): Check<T> => (x) =>
  vs.includes(x as T) ? x as T : bad(`expected one of ${vs.join(", ")}`);
const list = <T>(c: Check<T>): Check<T[]> => (x) =>
  Array.isArray(x) ? x.map(c) : bad("expected a list");
const map = <K, V>(k: Check<K>, v: Check<V>): Check<Map<K, V>> => (x) =>
  x instanceof Map ? new Map([...x].map(([a, b]) => [k(a), v(b)])) : bad("expected a map");
const set = <T>(c: Check<T>): Check<Set<T>> => (x) =>
  x instanceof Set ? new Set([...x].map(c)) : bad("expected a set");
const orNull = <T>(c: Check<T>): Check<T | null> => (x) => x === null ? null : c(x);
/** An object of exactly these fields (optional ones may be absent). */
const shape =
  <T>(fields: { [K in keyof T]-?: Check<T[K]> }, optional: string[] = []): Check<T> => (x) => {
    if (!isObj(x)) return bad("expected an object");
    const out: Record<string, unknown> = {};
    for (const [k, c] of Object.entries(fields) as [string, Check<unknown>][]) {
      if (x[k] === undefined && optional.includes(k)) continue;
      out[k] = c(x[k]);
    }
    for (const k of Object.keys(x)) if (!(k in fields)) bad(`unknown field ${k}`);
    return out as T;
  };

const tier = oneOf<Tier>("S", "A", "B");
const ints = list(num);
const valuation = shape<ValuationEvidence>({
  available: bool,
  issues: list(shape({ project: num, currency: num, flags: num })),
});
const chainState = shape<ChainState>({
  block: num,
  timestamp: num,
  asks: list(big),
  poolUsd: big,
  poolInitialized: bool,
  valuation,
  withdrawn: list(bool),
  event: bool,
}, ["valuation"]);
const chainInputs = shape<ChainInputs>({
  m: num,
  costs: list(big),
  voters: list(str),
  weights: list(big),
  ranks: list(ints),
  ballots: list(ints),
  poolUsd: big,
  spent: big,
  done: set(num),
  withdrawn: set(num),
});
const look = shape<Look>({ funded: ints, covered: ints, withdrawn: ints });
const settled = shape<Settled>({
  tier,
  at: num,
  forced: bool,
  funded: ints,
  awards: map(num, big),
  shares: map(num, map(str, big)),
  covered: ints,
  withdrawn: ints,
});
const fold = shape<Fold>({
  time: num,
  accepted: map(str, ints),
  acceptedNonces: map(str, num),
  acceptedLengths: map(str, num),
  firstBallots: map(str, num),
  gone: set(str),
  taken: map(str, shape({ ballot: ints, nonce: num, length: num })),
  roll: set(str),
  rejected: list(shape<Rejection>({
    tokenId: str,
    nonce: num,
    reason: oneOf("tier_settled", "registration_closed", "invalid_ballot"),
  })),
  settled: list(settled),
  settleInputs: (x) => {
    const a = list(orNull(chainInputs))(x);
    return a.length === 3 ? a : bad("expected three tiers' inputs");
  },
  open: orNull(shape<NonNullable<Fold["open"]>>({
    tier: oneOf<0 | 1 | 2>(0, 1, 2),
    window: num,
    baseline: orNull(look),
    quiet: bool,
  })),
});
const cause = (x: unknown) => {
  const k = isObj(x) ? x.kind : undefined;
  switch (k) {
    case "ballot":
      return shape({ kind: oneOf("ballot"), tokenId: str, first: bool })(x);
    case "revoked":
      return shape({ kind: oneOf("revoked"), tokenId: str })(x);
    case "back":
      return shape({ kind: oneOf("back"), tokenId: str })(x);
    case "ask":
      return shape({ kind: oneOf("ask"), project: num, from: big, to: big })(x);
    case "pool":
      return shape({ kind: oneOf("pool"), from: big, to: big })(x);
    case "withdrawn":
      return shape({ kind: oneOf("withdrawn"), project: num, withdrawn: bool })(x);
    case "settled":
      return shape({ kind: oneOf("settled"), tier })(x);
  }
  return bad("unknown cause");
};
const lastChange = shape<LastChange>({
  at: num,
  causes: list(cause) as Check<LastChange["causes"]>,
  moved: list(shape({ project: num, from: orNull(tier), to: orNull(tier) })),
  amounts: ints,
});
const transcript = shape<TranscriptState>({
  transcript: hex,
  count: num,
  lastHash: map(str, hex),
  nonces: map(str, big),
});
const record = <T>(c: Check<T>): Check<Record<string, T>> => (x) =>
  isObj(x)
    ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, c(v)]))
    : bad("expected a record");
const checkpoint = shape<Checkpoint>({
  block: shape({ block: num, timestamp: num, hash: hex }),
  fold,
  transcript,
  legacy: bool,
  projects: num,
  lastState: chainState,
  settlementValuations: record(valuation),
  picture: map(num, shape({ tier, award: big })),
  lastChange: orNull(lastChange),
  burnedFrom: map(str, wallet),
});

/** The checkpoint as text (Maps and Sets in their order, so equal ones give equal text). */
export function encodeCheckpoint(c: Checkpoint): string {
  return toText({ version: VERSION, ...c });
}

/** Fresh objects sharing nothing with any other decode; throws on a shape it doesn't know. */
export function decodeCheckpoint(text: string): Checkpoint {
  const { version, ...rest } = shape<{ version: number } & Record<string, unknown>>({
    version: oneOf(VERSION),
    ...Object.fromEntries(
      [
        "block",
        "fold",
        "transcript",
        "legacy",
        "projects",
        "lastState",
        "settlementValuations",
        "picture",
        "lastChange",
        "burnedFrom",
      ].map((k) => [k, (x: unknown) => x]),
    ),
  })(fromText(text));
  void version;
  return checkpoint(rest);
}

/** Both are the same result so far: equal in every field but the change log. */
export function sameCheckpoint(a: Checkpoint, b: Checkpoint): boolean {
  return encodeCheckpoint({ ...a, lastChange: null }) ===
    encodeCheckpoint({ ...b, lastChange: null });
}
