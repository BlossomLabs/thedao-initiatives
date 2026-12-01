/** What the change log's job logs. */
import { BaseError } from "viem";
import type { VoteEnvironment } from "../../shared/vote/environment.ts";
import { errorText, ReplayError } from "../../shared/vote/replay-round.ts";

const MAX = 300;

/** One short line: never a request's body (an RPC error carries all of it: the badges asked
 * about, in its calldata), badge ids, long hex or a URL (an RPC's may hold its key). */
export function changesLine(env: VoteEnvironment, e: unknown): string {
  const said = e instanceof ReplayError
    ? e.code
    : e instanceof BaseError
    ? [e.shortMessage, e.details].filter(Boolean).join(" ")
    : e;
  const text = errorText(said).replace(/0x[0-9a-f]{16,}/gi, "0x…").replace(/\s+/g, " ").trim();
  return `vote changes (${env}): ${text}`.slice(0, MAX);
}
