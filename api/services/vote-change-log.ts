/** The log of every change to TheDAO's ballot (the spec's "The change log"), one per round
 * in KV: an entry per change under its moment, and a head beside them (the last moment, the
 * ballot after it and the block last checked). The head decides what is in the log: an
 * entry past it is never shown. A write is made from a head that was read earlier (its
 * token) and lands only while the log is still at it, so of two writers (a job whose lock
 * expired) one is refused and nothing of the other's is lost. Not a dataset key (api/db/dataset.ts): it is rebuilt from the chain. */
import type { Hex } from "viem";
import type { Tier } from "../../shared/vote/ballot.ts";
import type { Change } from "../../shared/vote/changes.ts";
import { fromText, type Picture, toText } from "../../shared/vote/checkpoint.ts";
import { diff } from "../../shared/vote/last-change.ts";
import type { VoteManifest } from "../../shared/vote/manifest.ts";
import type { LoggedCause } from "./vote-changes.ts";
import { roundPrefix } from "./vote-checkpoint.ts";

export type Entry = Omit<Change, "picture" | "block" | "causes"> & {
  block: { block: number; hash: Hex };
  causes: LoggedCause[];
  /** How many causes were left out, where an entry couldn't hold them all. */
  left?: number;
  final: boolean;
};
/** The block the last job run looked at, and what it compares the next one with. */
export type Checked = { block: number; hash: Hex; time: number; eth: string; key: string };
/** The head as it was read: what a write made from it is checked against. Opaque. */
export type Token = string | null;
/** The log is not at the token a writer had. */
export class HeadMoved extends Error {}
/** A truncation's deletion isn't finished: `tidy` first. */
export class StrayEntries extends Error {}
/** The log kept changing under a reader. */
export class LogBusy extends Error {}
export type LogHead = { moment: number; picture: Picture; checked: Checked | null };

/** As stored: with what the entry made of each project it names (null: off the ballot). */
type Stored = Entry & { after: Map<number, { tier: Tier; award: bigint } | null> };
/** As stored. `stray`: entries past `moment` are still being deleted. */
type StoredHead = LogHead & { stray: boolean };
type HeadEntry = { key: Deno.KvKey; versionstamp: string | null; value: StoredHead };

const VALUE_BYTES = 60_000; // a KV value is at most 64 KiB
const LIST = 500; // the most KV reads at once
const DELETES = 100;
const READS = 5; // how often a reader tries
const MARKS = 10; // whole entries, and an atomic holds 800 KB

const EMPTY: StoredHead = { moment: 0, picture: new Map(), checked: null, stray: false };

function encode(value: Stored | StoredHead): Uint8Array {
  const bytes = new TextEncoder().encode(toText(value));
  if (bytes.length > VALUE_BYTES) {
    throw new Error(`change log: ${bytes.length} bytes in one value, over ${VALUE_BYTES}`);
  }
  return bytes;
}
const decode = <T>(bytes: Uint8Array) =>
  fromText(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as T;

const moved = () => new HeadMoved("change log: the head moved; another writer came first");

const entryOf = ({ after: _, ...e }: Stored): Entry => e;

/** An entry as stored, `picture` being the ballot after it. */
const storedOf = (e: Entry, picture: Picture): Stored => ({
  ...{ moment: e.moment, at: e.at, block: e.block, causes: e.causes },
  ...{ moved: e.moved, amounts: e.amounts, final: e.final },
  ...(e.left ? { left: e.left } : {}),
  after: new Map(
    [...e.moved.map((x) => x.project), ...e.amounts].map((p) => [p, picture.get(p) ?? null]),
  ),
});
/** Whether a KV value can hold the entry. */
export const entryFits = (e: Entry, picture: Picture): boolean =>
  new TextEncoder().encode(toText(storedOf(e, picture))).length <= VALUE_BYTES;

export function changeLog(kv: Deno.Kv, m: VoteManifest) {
  const headKey = [...roundPrefix(m), "changes_head"];
  const entries = [...roundPrefix(m), "changes"];
  const keyOf = (moment: number) => [...entries, moment];

  const readHead = async (): Promise<HeadEntry> => {
    const e = await kv.get<Uint8Array>(headKey);
    return {
      key: headKey,
      versionstamp: e.versionstamp,
      value: e.value === null ? EMPTY : decode<StoredHead>(e.value),
    };
  };
  const commit = async (
    read: HeadEntry,
    write: (op: Deno.AtomicOperation) => Deno.AtomicOperation,
  ) => {
    const done = await write(kv.atomic().check(read)).commit();
    if (!done.ok) throw moved();
    return done.versionstamp;
  };
  /** `gone`: keys deleted in the same write. */
  const writeHead = async (
    read: HeadEntry,
    value: StoredHead,
    gone: Deno.KvKey[] = [],
  ): Promise<HeadEntry> => {
    const bytes = encode(value);
    const versionstamp = await commit(
      read,
      (op) => gone.reduce((o, key) => o.delete(key), op.set(headKey, bytes)),
    );
    return { ...read, value, versionstamp };
  };
  /** The entries stamped from `from` to `to`, both included. */
  const list = (from: number, to: number, opts: Deno.KvListOptions = {}) =>
    from > to ? [] : kv.list<Uint8Array>(
      { start: keyOf(from), end: keyOf(to + 1) },
      { batchSize: LIST, ...opts },
    );

  /** The head a writer's token names. */
  const headAt = async (token: Token): Promise<HeadEntry> => {
    const head = await readHead();
    if (head.versionstamp !== token) throw moved();
    if (head.value.stray) {
      throw new StrayEntries("change log: entries past the head are still to be deleted");
    }
    return head;
  };
  /** Deletes the entries a truncation left past its head. */
  const tidyFrom = async (head: HeadEntry): Promise<Token> => {
    if (!head.value.stray) return head.versionstamp;
    const gone: Deno.KvKey[] = [];
    const past = { prefix: entries, start: keyOf(head.value.moment + 1) };
    for await (const e of kv.list(past, { batchSize: LIST })) gone.push(e.key);
    for (let i = 0; i < gone.length; i += DELETES) {
      await commit(
        head,
        (op) => gone.slice(i, i + DELETES).reduce((o, key) => o.delete(key), op),
      );
    }
    return (await writeHead(head, { ...head.value, stray: false })).versionstamp;
  };
  /** What a list reads under one head: the head is the same before and after it. */
  const reading = async <T>(read: (head: StoredHead) => Promise<T>) => {
    for (let i = 0; i < READS; i++) {
      const head = await readHead();
      const value = await read(head.value);
      if ((await readHead()).versionstamp === head.versionstamp) return { head, value };
    }
    throw new LogBusy("change log: it kept changing while it was read");
  };

  /** The ballot after the entries up to `moment`, and the last one's moment (0: none). */
  const ballotAt = async (moment: number): Promise<{ last: number; picture: Picture }> => {
    const ballot: Stored["after"] = new Map();
    let last = 0;
    for await (const e of list(1, moment)) {
      const stored = decode<Stored>(e.value);
      for (const [p, x] of stored.after) ballot.set(p, x);
      last = stored.moment;
    }
    const picture: Picture = new Map(
      [...ballot].flatMap(([p, x]) => x ? [[p, x] as const] : []).sort(([a], [b]) => a - b),
    );
    return { last, picture };
  };

  /** The entries not final yet, oldest first. */
  const openOnes = async ({ moment }: StoredHead) => {
    const out: { key: Deno.KvKey; value: Stored }[] = [];
    for await (const e of list(1, moment, { reverse: true, batchSize: 100 })) {
      const stored = decode<Stored>(e.value);
      if (stored.final) break;
      out.push({ key: e.key, value: stored });
    }
    return out.reverse();
  };
  const logHead = ({ value: { stray: _, ...head }, versionstamp }: HeadEntry) => ({
    ...head,
    token: versionstamp,
  });

  return {
    async head(): Promise<LogHead & { token: Token }> {
      return logHead(await readHead());
    },

    /** What another write checks, to land only while the log is at `token`. */
    at: (token: Token): Deno.AtomicCheck => ({ key: headKey, versionstamp: token }),

    /** The ballot after the last entry at or before `moment`. */
    async pictureAt(moment: number): Promise<{ picture: Picture; token: Token }> {
      const { head, value } = await reading((h) => ballotAt(Math.min(moment, h.moment)));
      return { picture: value.picture, token: head.versionstamp };
    },

    /** Finishes a truncation that was cut short. A run begins with it: until then every
     * write is refused (`StrayEntries`). */
    async tidy(): Promise<Token> {
      return await tidyFrom(await readHead());
    },

    /** The entry and the head after it, `picture` being the ballot then. Refused (throws)
     * unless it follows the head: a later moment, whose moves and amounts are exactly what
     * takes the head's picture to this one. */
    async append(e: Entry, picture: Picture, token: Token): Promise<Token> {
      const head = await headAt(token);
      const { moment, picture: before } = head.value;
      if (!Number.isSafeInteger(e.moment) || e.moment <= moment) {
        throw new Error(`change log: ${e.moment} is not after the head, ${moment}`);
      }
      const { moved, amounts } = diff(before, picture);
      if (toText({ moved, amounts }) !== toText({ moved: e.moved, amounts: e.amounts })) {
        throw new Error(`change log: ${e.moment} doesn't start from the head's ballot`);
      }
      // Final entries stay a prefix.
      if (e.final && moment) {
        const last = await kv.get<Uint8Array>(keyOf(moment));
        if (!last.value || !decode<Stored>(last.value).final) {
          throw new Error(`change log: ${e.moment} is final before ${moment} is`);
        }
      }
      const entry = encode(storedOf(e, picture));
      const next = encode({ ...head.value, moment: e.moment, picture });
      return await commit(head, (op) => op.set(keyOf(e.moment), entry).set(headKey, next));
    },

    /** Takes out the entries from `moment` on. The head goes back first, in one write: a
     * run cut short leaves only entries nobody is shown, for `tidy`. `gone`: keys deleted
     * in that one write (what must not outlive the entries). */
    async truncateFrom(moment: number, token: Token, gone: Deno.KvKey[] = []): Promise<Token> {
      const head = await headAt(token);
      if (moment > head.value.moment) return token;
      const { last, picture } = await ballotAt(moment - 1);
      return await tidyFrom(
        await writeHead(head, { moment: last, picture, checked: null, stray: true }, gone),
      );
    },

    /** Marks the entries whose block is at or before `upTo` final, oldest first. */
    async finalize(upTo: number, token: Token): Promise<void> {
      const head = await headAt(token);
      const open = await openOnes(head.value);
      const first = open.findIndex((e) => e.value.block.block > upTo);
      const now = first < 0 ? open : open.slice(0, first);
      for (let i = 0; i < now.length; i += MARKS) {
        await commit(head, (op) =>
          now.slice(i, i + MARKS).reduce(
            (o, e) => o.set(e.key, encode({ ...e.value, final: true })),
            op,
          ));
      }
    },

    async unfinal(): Promise<{ entries: Entry[]; token: Token }> {
      const { head, value } = await reading(openOnes);
      return { entries: value.map((e) => entryOf(e.value)), token: head.versionstamp };
    },

    async setChecked(checked: Checked | null, token: Token): Promise<Token> {
      const head = await headAt(token);
      return (await writeHead(head, { ...head.value, checked })).versionstamp;
    },

    /** Up to `limit` (500 at most) entries after a moment, oldest first, with the head
     * they were read under. */
    async page(after: number, limit: number): Promise<
      { entries: Entry[]; next: number | null; head: LogHead & { token: Token } }
    > {
      const { head, value: out } = await reading(async ({ moment }) => {
        const got: Entry[] = [];
        for await (const e of list(after + 1, moment, { limit, batchSize: limit })) {
          got.push(entryOf(decode<Stored>(e.value)));
        }
        return got;
      });
      const { moment } = head.value;
      const last = out.at(-1)?.moment;
      return {
        entries: out,
        next: last !== undefined && last < moment ? last : null,
        head: logHead(head),
      };
    },
  };
}

/** An entry as JSON: slugs for projects, decimal strings for amounts, no token ids. What
 * names a project the round doesn't have is left out. */
export function changeJson(e: Entry, slugs: string[]) {
  const known = (project: number) => slugs[project] !== undefined;
  return {
    moment: e.moment,
    at: e.at,
    block: { number: e.block.block, hash: e.block.hash },
    causes: e.causes.filter((x) => !("project" in x) || known(x.project))
      .map((x) => causeJson(x, slugs)),
    moved: e.moved.filter((x) => known(x.project))
      .map((x) => ({ slug: slugs[x.project], from: x.from, to: x.to })),
    amounts: e.amounts.filter(known).map((x) => slugs[x]),
    final: e.final,
  };
}

function causeJson(x: LoggedCause, slugs: string[]) {
  switch (x.kind) {
    case "ballot":
      return { kind: x.kind, first: x.first };
    case "revoked":
    case "back":
      return { kind: x.kind };
    case "donation":
      return {
        kind: x.kind,
        slug: slugs[x.project],
        usd: x.usd.toString(),
        donor: x.donor,
        tx: x.tx,
      };
    case "pledge":
      return {
        kind: x.kind,
        slug: slugs[x.project],
        usd: x.usd.toString(),
        from: x.from.toString(),
        name: x.name,
      };
    case "goal":
    case "ask":
      return {
        kind: x.kind,
        slug: slugs[x.project],
        from: x.from.toString(),
        to: x.to.toString(),
      };
    case "account":
      return { kind: x.kind, slug: slugs[x.project] };
    case "moneyOut":
      return { kind: x.kind, slug: slugs[x.project], usd: x.usd.toString() };
    case "swap":
      return {
        kind: x.kind,
        slug: slugs[x.project],
        change: x.change.toString(),
        token: x.token,
        amount: x.amount === null ? null : x.amount.toString(),
        tx: x.tx,
      };
    case "wrap":
      return { kind: x.kind, slug: slugs[x.project], wei: x.wei.toString(), tx: x.tx };
    case "pool":
      return { kind: x.kind, from: x.from.toString(), to: x.to.toString() };
    case "withdrawn":
      return { kind: x.kind, slug: slugs[x.project], withdrawn: x.withdrawn };
    case "settled":
      return { kind: x.kind, tier: x.tier };
    default:
      throw new Error(`change log: unknown cause ${(x satisfies never as LoggedCause).kind}`);
  }
}
