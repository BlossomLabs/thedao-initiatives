/** An initiative's existing Safe, one the site did not deploy: read from the chain and
 * judged when an admin chooses it, and again whenever the initiative is approved. */
import type { Chain } from "../chain/mod.ts";
import type { Initiative } from "../db/types.ts";
import { isAddress } from "../chain/address.ts";
import {
  SafeCheckError,
  type SafeFacts,
  safeProblem,
  safeStateProblem,
} from "../chain/safe-facts.ts";
import { HttpError } from "../lib/errors.ts";

export const CONFIRM_FIRST = "Confirm the Safe first: this raise names one of its own.";

const OTHER_SIGNERS = "This initiative's Safe has other signers now than when it was added.";
export const CHANGED_AGAIN = "The Safe's signers changed since you checked it. Check it again.";

/** A raise that names a Safe and has none yet: it can't be approved, and none is deployed. */
export const needsSafe = (r: Pick<Initiative, "safeAddress" | "raise">): boolean =>
  !r.safeAddress && Boolean(r.raise?.proposedSafe);

export interface SafeCheck {
  facts: SafeFacts;
  /** Why the Safe is refused; null when it isn't. */
  problem: string | null;
}

/** 503 when the chain can't tell. */
const read = (chain: Chain, address: string, creation: boolean) =>
  chain.safeFacts(address, { creation }).catch((e) => {
    throw e instanceof SafeCheckError ? new HttpError(503, e.message) : e;
  });

/** Whether an admin can choose the Safe at this address. */
export async function checkSafe(chain: Chain, address: unknown): Promise<SafeCheck> {
  if (!isAddress(address)) throw new HttpError(400, "That is not an Ethereum address.");
  const facts = await read(chain, address, true);
  return { facts, problem: safeProblem(facts) };
}

/** Whether the existing Safe a row has is still good: its creation was verified when it was
 * chosen, and is not looked for again. */
export async function checkChosenSafe(
  chain: Chain,
  r: Pick<Initiative, "safeAddress" | "safe">,
): Promise<SafeCheck> {
  if (!r.safe) throw new HttpError(400, "This initiative has no existing Safe.");
  if (!r.safe.creationVerified) {
    throw new HttpError(409, "How this Safe was created was never checked. Confirm it again.");
  }
  const facts = await read(chain, r.safeAddress, false);
  return { facts, problem: safeStateProblem(facts) };
}

type Signers = { threshold: number; owners: string[] };

/** The same threshold and owners, in any order and any capitals. */
export function sameSigners(a: Signers, b: Signers): boolean {
  const [x, y] = [a, b].map((s) => new Set(s.owners.map((o) => o.toLowerCase())));
  return a.threshold === b.threshold && x.size === y.size && [...x].every((o) => y.has(o));
}

/** Throws unless the existing Safe of this row, if it has one, still passes with the signers
 * an admin confirmed. */
export async function assertSafeStands(
  chain: Chain,
  r: Pick<Initiative, "safeAddress" | "safe">,
): Promise<void> {
  if (!r.safe) return;
  const { facts, problem } = await checkChosenSafe(chain, r);
  if (problem) throw new HttpError(409, problem);
  if (!sameSigners(facts, r.safe)) {
    throw new HttpError(409, OTHER_SIGNERS);
  }
}

/** The signers an admin says a Safe has, as they were shown; 400 when they can't be read. */
export function readSigners(raw: unknown): Signers {
  const { threshold, owners } = (raw ?? {}) as Partial<Signers>;
  if (typeof threshold !== "number" || !Array.isArray(owners) || !owners.every(isAddress)) {
    throw new HttpError(400, "Send the threshold and the owners you checked.");
  }
  return { threshold, owners };
}

/** For an initiative approved before, on its way back from the archive. Its Safe's signers
 * may have changed since: then it comes back only with the ones it has now, confirmed by an
 * admin (`seen`), and they are what this answers, to be stored with the restore. Null when
 * they are still the stored ones. A 409 over the signers carries the current ones as `safe`. */
export async function confirmedSafe(
  chain: Chain,
  r: Pick<Initiative, "safeAddress" | "safe">,
  seen?: Signers,
): Promise<NonNullable<Initiative["safe"]> | null> {
  if (!r.safe) return null;
  const { facts, problem } = await checkChosenSafe(chain, r);
  if (problem) throw new HttpError(409, problem);
  const now = { version: facts.version!, threshold: facts.threshold, owners: facts.owners };
  if (seen && !sameSigners(facts, seen)) throw new HttpError(409, CHANGED_AGAIN, { safe: now });
  if (sameSigners(facts, r.safe)) return null;
  if (!seen) throw new HttpError(409, OTHER_SIGNERS, { safe: now });
  return { ...now, creationVerified: true };
}

/** Whether two reads of a row have the same Safe, confirmed with the same signers. */
export const sameSafe = (
  a: Pick<Initiative, "safeAddress" | "safe">,
  b: Pick<Initiative, "safeAddress" | "safe">,
): boolean =>
  a.safeAddress === b.safeAddress &&
  (a.safe && b.safe ? sameSigners(a.safe, b.safe) : !a.safe && !b.safe);
