/** The log of every change to TheDAO's ballot (the spec's "The change log"), one per round
 * in KV: an entry per change under its moment, and a head beside them (the last moment, the
 * ballot after it and the block last checked). The head decides what is in the log: an
 * entry past it is never shown. Every write is an atomic that checks the head it read, so
 * of two writers (a job whose lock expired) one is refused and nothing of the other's is
 * lost. Not a dataset key (api/db/dataset.ts): it is rebuilt from the chain. */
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
  final: boolean;
};
/** The block the last job run looked at, and what it compares the next one with. */
export type Checked = { block: number; hash: Hex; time: number; eth: string; key: string };
export type LogHead = { moment: number; picture: Picture; checked: Checked | null };

/** As stored: with what the entry made of each project it names (null: off the ballot). */
type Stored = Entry & { after: Map<number, { tier: Tier; award: bigint } | null> };
/** As stored. `stray`: entries past `moment` are still being deleted. */
type StoredHead = LogHead & { stray: boolean };
type HeadEntry = { key: Deno.KvKey; versionstamp: string | null; value: StoredHead };

const VALUE_BYTES = 60_000; // a KV value is at most 64 KiB
const LIST = 500; // the most KV reads at once
const DELETES = 100;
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

const entryOf = ({ after: _, ...e }: Stored): Entry => e;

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
    if (!done.ok) throw new Error("change log: the head moved; another writer came first");
    return done.versionstamp;
  };
  const writeHead = async (read: HeadEntry, value: StoredHead): Promise<HeadEntry> => {
    const bytes = encode(value);
    return { ...read, value, versionstamp: await commit(read, (op) => op.set(headKey, bytes)) };
  };
  /** The entries stamped from `from` to `to`, both included. */
  const list = (from: number, to: number, opts: Deno.KvListOptions = {}) =>
    from > to ? [] : kv.list<Uint8Array>(
      { start: keyOf(from), end: keyOf(to + 1) },
      { batchSize: LIST, ...opts },
    );

  /** The head, after the entries a truncation left past it are gone. Newest first, so a
   * reader that still has the old head sees no gap. */
  const tidyHead = async (): Promise<HeadEntry> => {
    const head = await readHead();
    if (!head.value.stray) return head;
    const gone: Deno.KvKey[] = [];
    const past = { prefix: entries, start: keyOf(head.value.moment + 1) };
    for await (const e of kv.list(past, { batchSize: LIST, reverse: true })) gone.push(e.key);
    for (let i = 0; i < gone.length; i += DELETES) {
      await commit(
        head,
        (op) => gone.slice(i, i + DELETES).reduce((o, key) => o.delete(key), op),
      );
    }
    return await writeHead(head, { ...head.value, stray: false });
  };

  /** The entries not final yet, oldest first. */
  const openOnes = async ({ value }: HeadEntry) => {
    const out: { key: Deno.KvKey; value: Stored }[] = [];
    for await (const e of list(1, value.moment, { reverse: true, batchSize: 100 })) {
      const stored = decode<Stored>(e.value);
      if (stored.final) break;
      out.push({ key: e.key, value: stored });
    }
    return out.reverse();
  };
  const logHead = ({ value: { stray: _, ...head } }: HeadEntry): LogHead => head;

  return {
    async head(): Promise<LogHead> {
      return logHead(await readHead());
    },

    /** The entry and the head after it, `picture` being the ballot then. Refused (throws)
     * unless it follows the head: a later moment, whose moves and amounts are exactly what
     * takes the head's picture to this one. */
    async append(e: Entry, picture: Picture): Promise<void> {
      const head = await tidyHead();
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
      const projects = [...moved.map((x) => x.project), ...amounts];
      const { at, block, causes, final } = e;
      const entry = encode({
        ...{ moment: e.moment, at, block, causes, moved, amounts, final },
        after: new Map(projects.map((p) => [p, picture.get(p) ?? null])),
      });
      const next = encode({ ...head.value, moment: e.moment, picture });
      await commit(head, (op) => op.set(keyOf(e.moment), entry).set(headKey, next));
    },

    /** Takes out the entries from `moment` on. The head goes back first, in one write, so
     * a run cut short leaves only entries nobody is shown, deleted by the next writer. */
    async truncateFrom(moment: number): Promise<void> {
      const head = await tidyHead();
      const ballot: Stored["after"] = new Map();
      let last = 0;
      for await (const e of list(1, moment - 1)) {
        const stored = decode<Stored>(e.value);
        for (const [p, x] of stored.after) ballot.set(p, x);
        last = stored.moment;
      }
      const picture: Picture = new Map(
        [...ballot].flatMap(([p, x]) => x ? [[p, x] as const] : []).sort(([a], [b]) => a - b),
      );
      await writeHead(head, { moment: last, picture, checked: null, stray: true });
      await tidyHead();
    },

    /** Marks the entries whose block is at or before `upTo` final, oldest first. */
    async finalize(upTo: number): Promise<void> {
      const head = await readHead();
      const open = await openOnes(head);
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

    async unfinal(): Promise<Entry[]> {
      return (await openOnes(await readHead())).map((e) => entryOf(e.value));
    },

    async setChecked(checked: Checked | null): Promise<void> {
      const head = await readHead();
      await writeHead(head, { ...head.value, checked });
    },

    /** Up to `limit` (500 at most: one read, so all of one state) entries after a moment,
     * oldest first, with the head they were read under. */
    async page(after: number, limit: number): Promise<
      { entries: Entry[]; next: number | null; head: LogHead }
    > {
      const head = await readHead();
      const { moment } = head.value;
      const out: Entry[] = [];
      for await (const e of list(after + 1, moment, { limit, batchSize: limit })) {
        out.push(entryOf(decode<Stored>(e.value)));
      }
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
      throw new Error(`change log: unknown cause ${JSON.stringify(x satisfies never)}`);
  }
}
