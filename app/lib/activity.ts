/**
 * Whether anyone is looking: React Query's "focused", which every polling query obeys
 * (a `refetchInterval` tick is skipped while it is false). A tab is active while it is
 * visible and either has focus or saw input (pointer, keys, wheel, touch, scroll) in the
 * last IDLE_MS. A focused window that nobody touches (a projected vote results page)
 * stays active; a tab left open behind other windows stops polling after a few minutes,
 * and moving the pointer over it starts it again.
 */
import { focusManager, type QueryClient } from "@tanstack/react-query";

export const IDLE_MS = 5 * 60_000;
const INPUT = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart", "scroll"];

export function isActive(
  doc: Pick<Document, "visibilityState" | "hasFocus">,
  lastInput: number,
  now: number,
): boolean {
  return doc.visibilityState !== "hidden" && (doc.hasFocus() || now - lastInput < IDLE_MS);
}

/** Install the rule on React Query; returning to a page refetches what it polls. Returns
 * the uninstall. */
export function watchActivity(
  qc: QueryClient,
  win: Window = globalThis as unknown as Window,
  clock: () => number = Date.now,
): () => void {
  const doc = win.document;
  let lastInput = clock();
  let active = isActive(doc, lastInput, clock());
  let tell: ((focused: boolean) => void) | undefined;
  const update = () => {
    const now = isActive(doc, lastInput, clock());
    if (now === active) return;
    active = now;
    tell?.(now);
    if (now) {
      void qc.refetchQueries({
        type: "active",
        predicate: (q) => q.observers.some((o) => Boolean(o.options.refetchInterval)),
      });
    }
  };
  const input = () => {
    lastInput = clock();
    if (!active) update();
  };
  focusManager.setEventListener((setFocused) => {
    tell = setFocused;
    setFocused(active);
    return () => (tell = undefined);
  });
  for (const e of INPUT) win.addEventListener(e, input, { passive: true, capture: true });
  win.addEventListener("focus", update);
  win.addEventListener("blur", update);
  doc.addEventListener("visibilitychange", update);
  const timer = setInterval(update, 30_000);
  return () => {
    clearInterval(timer);
    for (const e of INPUT) win.removeEventListener(e, input, { capture: true });
    win.removeEventListener("focus", update);
    win.removeEventListener("blur", update);
    doc.removeEventListener("visibilitychange", update);
    // Back to React Query's own rule (visibility).
    focusManager.setEventListener((setFocused) => {
      const l = () => setFocused();
      doc.addEventListener("visibilitychange", l);
      return () => doc.removeEventListener("visibilitychange", l);
    });
  };
}

/** For timers outside React Query (the session check): the same answer. */
export const pageActive = () => focusManager.isFocused();
