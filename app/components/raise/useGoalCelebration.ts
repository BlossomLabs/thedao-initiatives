import { type RefObject, useEffect, useState, useSyncExternalStore } from "react";
import { confettiBurst } from "~/components/donate/Celebration";

/** How long the bar takes to fill (`stage-fill` in app.css): the confetti waits for it. */
export const FILL_MS = 1100;
/** How long a goal is celebrated, the fill included, before the page goes on. */
export const CELEBRATE_MS = 3800;

const storageKey = (raiseId: string) => `raise-goal:${raiseId}`;
/** For a browser whose storage is off: once per page load. */
const seenHere = new Map<string, number>();

function lastSeen(raiseId: string): number {
  let stored = -1;
  try {
    const raw = localStorage.getItem(storageKey(raiseId));
    if (raw !== null && Number.isInteger(Number(raw))) stored = Number(raw);
  } catch { /* storage is off */ }
  return Math.max(stored, seenHere.get(raiseId) ?? -1);
}

function remember(raiseId: string, mark: number) {
  seenHere.set(raiseId, mark);
  try {
    localStorage.setItem(storageKey(raiseId), String(mark));
  } catch { /* storage is off */ }
}

const newGoal = (raiseId: string, topMark: number): number | null =>
  topMark > lastSeen(raiseId) ? topMark : null;

const onVisibility = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};
const isVisible = () => document.visibilityState !== "hidden";

/**
 * The goal to celebrate now, as a mark's index, null when there is none. Once per goal and
 * browser: on the first visit after it was reached (only the latest of several), or at once
 * on an open page, in a tab in view. A page left or hidden before the confetti has not
 * celebrated: it starts over next time. `topMark` is the highest mark reached, -1 for none or while nothing may
 * be celebrated. The confetti of a donation bursts out of `from` when the bar is full.
 */
export function useGoalCelebration(
  raiseId: string,
  topMark: number,
  from?: RefObject<Element | null>,
): number | null {
  const visible = useSyncExternalStore(onVisibility, isVisible, () => false);
  const [goal, setGoal] = useState(() => visible ? newGoal(raiseId, topMark) : null);
  useEffect(() => {
    if (!visible || topMark < 0) {
      setGoal((g) => g !== null && g > lastSeen(raiseId) ? null : g);
      return;
    }
    const reached = newGoal(raiseId, topMark);
    if (reached !== null) setGoal(reached);
  }, [raiseId, topMark, visible]);
  useEffect(() => {
    if (goal === null) return;
    const still = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (still) remember(raiseId, goal);
    const burst = still ? undefined : setTimeout(() => {
      remember(raiseId, goal);
      confettiBurst(from?.current);
    }, FILL_MS);
    const over = setTimeout(() => setGoal(null), CELEBRATE_MS);
    return () => {
      clearTimeout(burst);
      clearTimeout(over);
    };
  }, [raiseId, goal, from]);
  return goal;
}
