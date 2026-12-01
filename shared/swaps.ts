/** An initiative's own swaps, one group per swap: the parts of a CoW TWAP are one. Parts
 * sell exactly the same amount of the same pair, and their orders expire at even steps
 * (a part that never filled leaves a gap of more than one). Browser and Deno. */
export type Swap = {
  /** What the Safe sold: a token's address, "native", or "" when unknown. */
  soldToken: string;
  soldRaw: string;
  block: number;
  /** A CoW order's expiry (unix seconds). */
  validTo?: number;
};
export type SwapRow = { txHash: string; tokenAddress: string; swap: Swap };

/** Newest group first (by its last part); the parts of a group in order. */
export function groupSwaps<T extends SwapRow>(rows: T[]): T[][] {
  const alone: T[][] = [];
  const alike = new Map<string, T[]>();
  for (const r of [...rows].sort((a, b) => a.swap.block - b.swap.block)) {
    const { soldToken, soldRaw, validTo } = r.swap;
    if (!soldRaw || validTo === undefined) {
      alone.push([r]);
      continue;
    }
    const key = [soldToken, r.tokenAddress, soldRaw].join().toLowerCase();
    alike.set(key, [...alike.get(key) ?? [], r]);
  }
  const groups = [...alike.values()].flatMap(schedules);
  return [...alone, ...groups].sort((a, b) => b.at(-1)!.swap.block - a.at(-1)!.swap.block);
}

/** Splits orders of one pair and amount into the ones on one even schedule and the rest. */
function schedules<T extends SwapRow>(rows: T[]): T[][] {
  const out: T[][] = [];
  let left = rows;
  while (left.length) {
    const [first, ...rest] = left;
    const at = (r: T) => r.swap.validTo! - first.swap.validTo!;
    let best: T[] = [];
    let bestStep = 0;
    // The step that covers most orders; the widest of those (a short one covers by chance).
    const gaps = rest.map((r, i) => at(r) - (i ? at(rest[i - 1]) : 0));
    for (const step of new Set([...rest.map(at), ...gaps])) {
      if (step <= 0) continue;
      const on = rest.filter((r) => at(r) > 0 && at(r) % step === 0);
      if (on.length > best.length || (on.length === best.length && step > bestStep)) {
        [best, bestStep] = [on, step];
      }
    }
    const group = [first, ...best];
    out.push(group);
    left = left.filter((r) => !group.includes(r));
  }
  return out;
}
