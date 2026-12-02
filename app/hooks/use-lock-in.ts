/** Certify the open proposal first, then the displayed green rows and the rest, a few at
 * once in a small pool of workers (a proof takes from milliseconds to about a second).
 * Cache on the complete input snapshot; a short hash alone cannot identify a certificate.
 *
 * `values` are the certificates for the current inputs only (donation buttons use them).
 * `shown` are the row figures: a whole batch at once, like the red gaps. When the inputs
 * change, the last batch stays until every row has its new figure, then all change
 * together. `seed`: figures already worked out on exactly these inputs (the server's):
 * taken as they are, nothing worked out again. */
import { useEffect, useMemo, useRef, useState } from "react";
import type { LiveInputsJson } from "../../shared/vote/live-inputs";
import {
  type LockInReply,
  type LockInRequest,
  type LockInUsd,
  type LockInView,
  runLockIn,
} from "../lib/lock-in-work";

/** Proofs run side by side: one each, up to this many, leaving a core for the page. */
const MAX_PARALLEL = 4;
const parallel = () => {
  const cores = typeof navigator === "undefined" ? 1 : navigator.hardwareConcurrency ?? 1;
  return Math.max(1, Math.min(MAX_PARALLEL, cores - 1));
};

type Task = { ctl: AbortController; worker?: Worker };
type Values = ReadonlyMap<number, LockInUsd | undefined>;

export function useLockIn(args: {
  key?: string;
  inputs?: LiveInputsJson;
  subject?: number;
  /** Background work in priority order, after the open proposal. */
  subjects?: number[];
  enabled?: boolean;
  /** Certificates for exactly these inputs, already worked out. */
  seed?: Values;
}): LockInView & { values: Values; shown: Values } {
  const { key, inputs, subject, subjects = [], enabled = true, seed } = args;
  const fingerprint = useMemo(() => inputs && `${key ?? ""}:${JSON.stringify(inputs)}`, [
    key,
    inputs,
  ]);
  const cache = useRef<{ key?: string; at: Map<number, LockInUsd | undefined> }>({ at: new Map() });
  if (cache.current.key !== fingerprint) cache.current = { key: fingerprint, at: new Map() };
  if (enabled && seed && fingerprint !== undefined) {
    const missing = [...seed].filter(([c]) => !cache.current.at.has(c));
    if (missing.length) cache.current.at = new Map([...cache.current.at, ...missing]);
  }
  const shown = useRef<Values>(NONE);
  const [, refresh] = useState(0);
  const [hidden, setHidden] = useState(false);
  const running = useRef(new Map<number, Task>());
  const idle = useRef<Worker[]>([]);
  const order = [subject, ...subjects].filter((c, i, all): c is number =>
    c !== undefined && all.indexOf(c) === i
  );
  const wanted = order.filter((c) => !cache.current.at.has(c));
  const orderKey = wanted.join(",");

  // A batch is shown once every row it covers is certified on these inputs.
  const all = [...new Set(subjects)];
  if (
    enabled && fingerprint !== undefined && all.length > 0 &&
    all.every((c) => cache.current.at.has(c))
  ) {
    const next = new Map(all.map((c) => [c, cache.current.at.get(c)] as const));
    if (!sameValues(next, shown.current)) shown.current = next;
  }

  useEffect(() => {
    const visibility = () => setHidden(document.hidden);
    visibility();
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);

  const stop = (c: number) => {
    const task = running.current.get(c);
    if (!task) return;
    running.current.delete(c);
    task.ctl.abort(new DOMException("Lock-in work no longer wanted", "AbortError"));
    task.worker?.terminate();
  };

  // A new snapshot: none of the work on the old one is wanted.
  useEffect(() => {
    for (const c of [...running.current.keys()]) stop(c);
  }, [fingerprint]);

  useEffect(() => {
    const slots = enabled && !hidden && inputs && fingerprint !== undefined
      ? wanted.slice(0, parallel())
      : [];
    for (const c of [...running.current.keys()]) if (!slots.includes(c)) stop(c);
    for (const c of slots) {
      if (running.current.has(c)) continue;
      const ctl = new AbortController();
      const task: Task = { ctl };
      running.current.set(c, task);
      let localStarted = false;
      const finish = (value?: LockInUsd) => {
        if (ctl.signal.aborted || running.current.get(c) !== task) return;
        running.current.delete(c);
        if (task.worker) idle.current.push(task.worker);
        if (cache.current.key !== fingerprint) return;
        cache.current.at = new Map(cache.current.at).set(c, value);
        refresh((n) => n + 1);
      };
      const local = () => {
        if (localStarted || ctl.signal.aborted) return;
        localStarted = true;
        task.worker?.terminate();
        task.worker = undefined;
        runLockIn(inputs!, c, ctl.signal).then(finish, () => finish());
      };
      if (typeof Worker === "undefined") {
        local();
        continue;
      }
      try {
        const worker = idle.current.pop() ??
          new Worker(new URL("../workers/lock-in.worker.ts", import.meta.url), { type: "module" });
        task.worker = worker;
        worker.onmessage = (ev: MessageEvent<LockInReply>) => {
          if (ev.data.key === fingerprint && ev.data.c === c) finish(ev.data.value);
        };
        worker.onerror = local;
        const request: LockInRequest = { key: fingerprint!, c, inputs: inputs! };
        worker.postMessage(request);
      } catch {
        local();
      }
    }
  }, [fingerprint, orderKey, enabled, hidden]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    for (const c of [...running.current.keys()]) stop(c);
    for (const w of idle.current) w.terminate();
    idle.current = [];
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const values = enabled && cache.current.key === fingerprint ? cache.current.at : NONE;
  const out = { values, shown: shown.current };
  if (!enabled || !inputs || fingerprint === undefined || subject === undefined) {
    return { status: "idle", ...out };
  }
  if (!values.has(subject)) return { status: "checking", ...out };
  const value = values.get(subject);
  return value ? { status: "ready", value, ...out } : { status: "unavailable", ...out };
}

const sameValues = (a: Values, b: Values) =>
  a.size === b.size &&
  [...a].every(([c, v]) => {
    const w = b.get(c);
    return b.has(c) && v?.kind === w?.kind && v?.usd === w?.usd;
  });

const NONE: Values = new Map();
