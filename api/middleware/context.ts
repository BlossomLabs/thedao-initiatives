import type { Context } from "hono";
import type { Db, Session } from "../db/mod.ts";
import type { Chain } from "../chain/mod.ts";
import type { Config } from "../config.ts";
import type { Ai } from "../services/ai.ts";
import type { Ens } from "../services/ens.ts";
import type { Pinata } from "../services/pinata.ts";
import type { resolvePublicIps } from "../lib/validate.ts";
import type { Funding } from "../services/funding.ts";
import type { Admins } from "../services/admins.ts";
import type { Maintenance } from "../services/maintenance.ts";
import type { VoteRound } from "../services/vote-chain.ts";
import type { ActiveVoteOptions } from "../services/vote-active.ts";

/** The round admins set, re-read every few seconds (services/vote-active.ts). */
export type VoteRoundResolver =
  & ((opts?: ActiveVoteOptions) => Promise<VoteRound | undefined>)
  & { forget?: () => void };

export interface Deps {
  db: Db;
  chain: Chain;
  config: Config;
  fetch: typeof fetch;
  now: () => number;
  ai: Ai;
  ens: Ens;
  pinata: Pinata;
  log: (msg: string) => void;
  /** DNS -> public IPs check for user-supplied hosts (injectable for tests). */
  resolve?: typeof resolvePublicIps;
  /** Live funding from Safe balances (services/funding.ts). */
  funding: Funding;
  /** The admin list: ADMIN_ADDRESSES plus dashboard additions (services/admins.ts). */
  admins: Admins;
  /** The write freeze admins toggle from the dashboard (services/maintenance.ts). */
  maintenance: Maintenance;
  /** A fixed vote round (tests); absent until a contract is deployed (routes answer 503). */
  vote?: VoteRound;
  voteEnvironment?: import("../../shared/vote/environment.ts").VoteEnvironment;
  testVoteRound?: VoteRoundResolver;
  /** The rounds as the change log's job reads them (services/vote-changes-job.ts): through
   * reads of its own, so that no request waits for its reads or fails with them. */
  changesRounds?: Record<
    import("../../shared/vote/environment.ts").VoteEnvironment,
    () => Promise<VoteRound | undefined>
  >;
  /** Production resolver, or the environment resolver in a scoped request.
   * Wins over the fixed test dependency `vote`; use `currentVote(deps)`. */
  voteRound?: VoteRoundResolver;
  /** The refund contract and its trees (services/withdrawals.ts); absent until deployed. */
  withdrawals?: import("../services/withdrawals.ts").WithdrawalsData | null;
  /** Handed work a request starts but doesn't wait for (the vote's gap to the next
   * tier). Absent, it just runs; tests collect it so they can wait for it. */
  background?: (work: Promise<unknown>) => void;
  /** The production round's standing per slot (#149): withdrawn, and the tier it settled
   * in. Null when no real round runs or its replay can't be read. Set by createApp. */
  ballotStanding?: () => Promise<BallotStanding[] | null>;
}

export type BallotStanding = { withdrawn: boolean; settledIn: "S" | "A" | "B" | null };

export type Vars = {
  Variables: {
    user: Session | null;
    token: string;
    ip: string | null;
    /** Set by the maintenance gate on a refused write, so the audit does not
     * count it as a server failure. */
    maintenance?: boolean;
  };
};

export type Ctx = Context<Vars>;
