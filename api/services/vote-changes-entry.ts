/** A change as the log's entry: its block named by its hash, checked against the run's
 * pinned head, and its causes resolved and cut to what an entry can hold. */
import type { Hex } from "viem";
import type { Change } from "../../shared/vote/changes.ts";
import { pledgeChainId } from "../../shared/vote/typed-data.ts";
import type { Pledge } from "../db/types.ts";
import type { Deps } from "../middleware/context.ts";
import { type Entry, entryFits } from "./vote-change-log.ts";
import { resolveCauses } from "./vote-changes.ts";
import { type JobSource, MAX_CAUSES, type Pinned } from "./vote-changes-checks.ts";
import type { BlockSource } from "./vote-block-source.ts";
import type { VoteRound } from "./vote-chain.ts";

export function entryWriter(
  { db }: Pick<Deps, "db">,
  d: VoteRound,
  src: JobSource,
  /** `marks`: an entry of a final block is final at once. */
  o: {
    final: Pinned;
    marks: boolean;
    confirm: () => Promise<void>;
    say: (e: unknown) => void;
    /** `tellsFunded` for a change: whether these asks would fund others there. */
    tellsFunded?: (c: Change, asks: Map<number, bigint>) => boolean;
  },
) {
  const blocks = (): BlockSource => {
    if (!d.blocks) throw new Error("no block source");
    return d.blocks;
  };
  /** The site's pledge rows by their on-chain id: read once, when a change may need them. */
  let names: Promise<Map<Hex, string>> | undefined;
  const pledgeNames = async () => {
    const out = new Map<Hex, string>();
    for await (const { value } of db.kv.list<Pledge>({ prefix: ["pledge"] })) {
      if (value.company) out.set(pledgeChainId(value.id), value.company);
    }
    return out;
  };

  return async (c: Change): Promise<Entry> => {
    const { block, timestamp, hash } = await src.blockAt(c.block);
    // At its own moment for an input; before it for a settlement alone.
    if (!hash || (c.at < c.moment ? timestamp !== c.at : timestamp >= c.moment)) {
      throw new Error(`block ${c.block} isn't the one replayed`);
    }
    const asks = c.causes.some((x) => x.kind === "ask");
    const known = asks ? await (names ??= pledgeNames()) : undefined;
    const since = asks && c.since !== undefined ? await src.blockAt(c.since) : undefined;
    if (since && !since.hash) throw new Error(`block ${c.since} has no hash`);
    const causes = await resolveCauses(c, {
      source: asks ? blocks() : undefined as never,
      m: d.manifest,
      pledges: (id) => known?.get(id) ?? null,
      block: { block, hash },
      ...(since ? { since: { block: since.block, hash: since.hash! } } : {}),
      ...(o.tellsFunded ? { tellsFunded: (asks) => o.tellsFunded!(c, asks) } : {}),
    });
    const { moment, at, moved, amounts, covered } = c;
    const final = moment <= o.final.timestamp + 1;
    const entry: Entry = {
      ...{ moment, at, moved, amounts },
      ...(covered ? { covered } : {}),
      block: { block, hash },
      causes: [...causes],
      final: final && o.marks,
    };
    const fits = () => entry.causes.length <= MAX_CAUSES && entryFits(entry, c.picture);
    while (entry.causes.length && !fits()) {
      entry.causes.pop();
      entry.left = causes.length - entry.causes.length;
    }
    if (entry.left) {
      o.say(`the entry at ${moment} leaves out ${entry.left} causes of ${causes.length}`);
    }
    // A block that isn't final was read by its number.
    if (!final) await o.confirm();
    return entry;
  };
}
