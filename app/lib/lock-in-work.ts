/** Shared worker/fallback task. Tier amounts are returned exactly; full coverage
 * rounds up to a whole dollar, which still guarantees direct funding. */
import { liveInputsFrom, type LiveInputsJson } from "../../shared/vote/live-inputs";
import { lockInAsync, type LockInUsd, lockInUsd } from "../../shared/vote/lock-in";

export type { LockInUsd };
export type LockInView =
  | { status: "idle" | "checking" | "unavailable" }
  | { status: "ready"; value: LockInUsd };
export type LockInRequest = { key: string; c: number; inputs: LiveInputsJson };
export type LockInReply = { key: string; c: number; value?: LockInUsd };

export async function runLockIn(
  inputs: LiveInputsJson,
  c: number,
  signal?: AbortSignal,
): Promise<LockInUsd | undefined> {
  const { inp, first } = liveInputsFrom(inputs);
  return lockInUsd(await lockInAsync(inp, first, c, { signal, sliceMs: 8 }));
}
