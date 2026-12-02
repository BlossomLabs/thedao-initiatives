/**
 * Counts what Deno Deploy bills for KV, on the span the work runs in (a request's server
 * span, a cron's `deno.cron` span): `kv.read_units` and `kv.write_units`, plus the keys
 * behind them (`kv.reads`, `kv.writes`). Honeycomb then says which route or job spends
 * the units, as the pricing page counts them: a read unit is a key read, one per 4 KiB
 * started; a write unit is a key written, one per 1 KiB started.
 *
 * Estimates: the size is the value's own size (bytes, string lengths, 8 per number), not
 * KV's serialised form; a missing key costs one read, a delete and an atomic check one
 * unit each, `sum`/`min`/`max` one write. The pricing page doesn't say more.
 */
import { type Span, trace } from "@opentelemetry/api";

export interface KvUse {
  reads: number;
  readUnits: number;
  writes: number;
  writeUnits: number;
}

/** `keys`: the keys behind `use`, for tests that ask which ones cost the units. */
export type KvMeter = (use: Partial<KvUse>, keys: readonly Deno.KvKey[]) => void;

const READ_UNIT = 4096;
const WRITE_UNIT = 1024;

/** Roughly how many bytes a KV value or key takes. */
export function approxBytes(v: unknown, seen = new Set<object>()): number {
  if (v === null || v === undefined) return 1;
  switch (typeof v) {
    case "string":
      return v.length;
    case "number":
    case "bigint":
      return 8;
    case "boolean":
      return 1;
    case "object":
      break;
    default:
      return 0;
  }
  if (ArrayBuffer.isView(v)) return v.byteLength;
  if (v instanceof ArrayBuffer) return v.byteLength;
  if (v instanceof Date) return 8;
  if (seen.has(v as object)) return 0;
  seen.add(v as object);
  let n = 2;
  if (Array.isArray(v)) {
    for (const x of v) n += approxBytes(x, seen) + 1;
  } else if (v instanceof Map) {
    for (const [k, x] of v) n += approxBytes(k, seen) + approxBytes(x, seen) + 2;
  } else if (v instanceof Set) {
    for (const x of v) n += approxBytes(x, seen) + 1;
  } else {
    for (const [k, x] of Object.entries(v as object)) n += k.length + approxBytes(x, seen) + 2;
  }
  return n;
}

const units = (bytes: number, unit: number) => Math.max(1, Math.ceil(bytes / unit));
export const readUnits = (key: Deno.KvKey, value: unknown) =>
  units(approxBytes(key) + (value === null ? 0 : approxBytes(value)), READ_UNIT);
export const writeUnits = (key: Deno.KvKey, value: unknown) =>
  units(approxBytes(key) + approxBytes(value), WRITE_UNIT);

const totals = new WeakMap<Span, KvUse>();

/** Adds to the active span's totals. Nothing to add to outside a span. */
export const spanMeter: KvMeter = (use) => {
  const span = trace.getActiveSpan();
  if (!span || !span.isRecording()) return;
  let t = totals.get(span);
  if (!t) totals.set(span, t = { reads: 0, readUnits: 0, writes: 0, writeUnits: 0 });
  t.reads += use.reads ?? 0;
  t.readUnits += use.readUnits ?? 0;
  t.writes += use.writes ?? 0;
  t.writeUnits += use.writeUnits ?? 0;
  span.setAttributes({
    "kv.reads": t.reads,
    "kv.read_units": t.readUnits,
    "kv.writes": t.writes,
    "kv.write_units": t.writeUnits,
  });
};

const read = (meter: KvMeter, entries: Deno.KvEntryMaybe<unknown>[]) =>
  meter({
    reads: entries.length,
    readUnits: entries.reduce((n, e) => n + readUnits(e.key, e.value), 0),
  }, entries.map((e) => e.key));

/** The same KV, every read and write counted by `meter`. */
export function meteredKv(kv: Deno.Kv, meter: KvMeter = spanMeter): Deno.Kv {
  const safe = (f: () => void) => {
    try {
      f();
    } catch {
      // Counting never breaks a read or a write.
    }
  };

  function atomic(op: Deno.AtomicOperation): Deno.AtomicOperation {
    const pending: KvUse = { reads: 0, readUnits: 0, writes: 0, writeUnits: 0 };
    const checked: Deno.KvKey[] = [];
    const written: Deno.KvKey[] = [];
    const write = (key: Deno.KvKey, value: unknown) =>
      safe(() => {
        written.push(key);
        pending.writes++;
        pending.writeUnits += writeUnits(key, value);
      });
    const w: Deno.AtomicOperation = new Proxy(op, {
      get(target, prop) {
        const f = Reflect.get(target, prop, target);
        if (typeof f !== "function") return f;
        return (...args: unknown[]) => {
          switch (prop) {
            case "check":
              pending.reads += args.length;
              pending.readUnits += args.length;
              for (const c of args as Deno.AtomicCheck[]) checked.push(c.key);
              break;
            case "set":
              write(args[0] as Deno.KvKey, args[1]);
              break;
            case "delete":
            case "sum":
            case "min":
            case "max":
              write(args[0] as Deno.KvKey, null);
              break;
            case "mutate":
              for (const m of args as Deno.KvMutation[]) {
                write(m.key, m.type === "set" ? m.value : null);
              }
              break;
            case "enqueue":
              write([], args[0]);
              break;
            case "commit":
              return (f.apply(target, args) as Promise<Deno.KvCommitResult | Deno.KvCommitError>)
                .then((r) => {
                  // A failed check writes nothing.
                  safe(() =>
                    r.ok
                      ? meter(pending, [...checked, ...written])
                      : meter({ ...pending, writes: 0, writeUnits: 0 }, checked)
                  );
                  return r;
                });
          }
          f.apply(target, args);
          return w;
        };
      },
    });
    return w;
  }

  function list<T>(
    selector: Deno.KvListSelector,
    options?: Deno.KvListOptions,
  ): Deno.KvListIterator<T> {
    const inner = kv.list<T>(selector, options);
    const iter = {
      get cursor() {
        return inner.cursor;
      },
      async next(): Promise<IteratorResult<Deno.KvEntry<T>, undefined>> {
        const r = await inner.next();
        if (!r.done) safe(() => read(meter, [r.value]));
        return r;
      },
      [Symbol.asyncIterator]() {
        return iter;
      },
    };
    return iter as unknown as Deno.KvListIterator<T>;
  }

  return new Proxy(kv, {
    get(target, prop) {
      switch (prop) {
        case "get":
          return (key: Deno.KvKey, options?: { consistency?: Deno.KvConsistencyLevel }) =>
            target.get(key, options).then((e) => {
              safe(() => read(meter, [e]));
              return e;
            });
        case "getMany":
          return (
            keys: readonly Deno.KvKey[],
            options?: { consistency?: Deno.KvConsistencyLevel },
          ) =>
            target.getMany(keys, options).then((es) => {
              safe(() => read(meter, es));
              return es;
            });
        case "set":
          return (key: Deno.KvKey, value: unknown, options?: { expireIn?: number }) =>
            target.set(key, value, options).then((r) => {
              safe(() => meter({ writes: 1, writeUnits: writeUnits(key, value) }, [key]));
              return r;
            });
        case "delete":
          return (key: Deno.KvKey) =>
            target.delete(key).then(() => safe(() => meter({ writes: 1, writeUnits: 1 }, [key])));
        case "list":
          return list;
        case "atomic":
          return () => atomic(target.atomic());
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
