/** Donor withdrawals (vote/contracts/DonorClaims.sol): what the API serves, the message a
 * donor signs to give a donation to the team, and how an initiative's donation stands. No
 * chain library here: every initiative page loads this. */

/** One claim leaf of the wallet's. */
export interface WithdrawalToken {
  /** The tree on the contract, and the leaf in it. */
  id: number;
  index: number;
  symbol: string;
  decimals: number;
  /** Raw token units. */
  amount: string;
  proof: `0x${string}`[];
  /** At today's price; null when it can't be priced now. */
  usd: number | null;
  /** "open": not paid yet. "withdrawn": paid to the wallet. "given": TheDAO used it for the
   * team the donor gave it to. "moved": TheDAO paid it to another address, or while `paid` is
   * null, paid to an address not known yet. "swept": it was
   * not withdrawn in time and went to TheDAO. */
  status: "open" | "withdrawn" | "given" | "moved" | "swept";
  /** The initiative's Safe holds and has approved enough to pay it. */
  ready: boolean;
  /** ETH was donated and WETH comes back: all of this tree, some of it, or none. */
  wrapped: "all" | "some" | "none";
  /** The payment, once the chain's log has been read. */
  paid: { tx: string; at: number; to: string; safe: boolean } | null;
}

export interface Withdrawal {
  slug: string;
  /** Its page has an address of its own (initiativePath). */
  rootPath?: boolean;
  title: string;
  /** The team it can be given to; "" when there is none (an RFP): then it is TheDAO
   * (giftTo). */
  team: string;
  tokens: WithdrawalToken[];
  /** The donor gave these leaves to this team, or to TheDAO when it is "" (unix seconds). */
  gift: { signedAt: number; team: string; leaves: LeafRef[] } | null;
}

export type LeafRef = { id: number; index: number };

export interface Withdrawals {
  /** The claims contract; null until there is one, and then nothing else here means much. */
  contract: `0x${string}` | null;
  /** Unix seconds: from then on nothing can be withdrawn. */
  deadline: number;
  paused: boolean;
  items: Withdrawal[];
}

/** Admin → Donor withdrawals: every initiative with trees on-chain. */
export interface WithdrawalsOverview {
  contract: `0x${string}` | null;
  deadline: number;
  paused: boolean;
  initiatives: {
    id: string;
    slug: string;
    rootPath?: boolean;
    title: string;
    /** Donors see the withdrawal box, and it takes no more donations or pledges. */
    open: boolean;
    tokens: {
      symbol: string;
      decimals: number;
      /** Raw units not paid yet, for `left` of its `donors`. */
      owed: string;
      left: number;
      donors: number;
      /** The part of that its donors gave to the team, and how many of them did. */
      given: { amount: string; donors: number };
      /** The same for TheDAO: it needs no payment, only the sweep after the deadline. */
      kept: { amount: string; donors: number };
      /** The Safe holds and has approved all that is owed. */
      ready: boolean;
      /** What was left went to TheDAO: nothing here can be paid any more. */
      swept: boolean;
    }[];
  }[];
}

export const sameLeaf = (a: LeafRef, b: LeafRef) => a.id === b.id && a.index === b.index;

/** How a wallet's donation to one initiative stands, and the tokens that are so. */
export type Standing = {
  state: "open" | "queued" | "withdrawn" | "given" | "moved" | "closed";
  tokens: WithdrawalToken[];
};

/** What still needs a decision comes first: an initiative with one token left to withdraw is
 * open, whatever happened to the others. */
export function standing(w: Withdrawal, deadline: number, now: number): Standing {
  const closed = now >= deadline;
  const gifted = (t: WithdrawalToken) => Boolean(w.gift?.leaves.some((l) => sameLeaf(l, t)));
  const unpaid = w.tokens.filter((t) => t.status === "open");
  const open = closed ? [] : unpaid.filter((t) => !gifted(t));
  if (open.length) return { state: "open", tokens: open };
  if (!closed && unpaid.length) return { state: "queued", tokens: unpaid };
  for (const state of ["withdrawn", "given", "moved"] as const) {
    const tokens = w.tokens.filter((t) => t.status === state);
    if (tokens.length) return { state, tokens };
  }
  // Given to TheDAO: nobody pays it, what is left at the deadline goes there.
  const kept = w.gift && !w.gift.team ? w.tokens.filter(gifted) : [];
  if (kept.length) return { state: "given", tokens: kept };
  return { state: "closed", tokens: w.tokens };
}

/** A raw amount in full: "1,000", "0.01115747". `digits` cuts the decimals, for display. */
export function tokenAmount(raw: string, decimals: number, digits = decimals): string {
  const s = raw.padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals).replace(/\B(?=(\d{3})+$)/g, ",");
  const all = s.slice(s.length - decimals).replace(/0+$/, "");
  const cut = all.slice(0, digits).replace(/0+$/, "");
  // An amount too small for the cut is said in full rather than as 0.
  const frac = whole === "0" && !cut ? all : cut;
  return frac ? `${whole}.${frac}` : whole;
}

/** Who a gift to `team` goes to. */
export const giftTo = (team: string) => team || "TheDAO";

/** What the donor signs to give a donation to the team, or to TheDAO when there is none. The server and the admin's script
 * build it again from their own records: the signature covers these leaves and this team. */
export function giftMessage(g: {
  title: string;
  team: string;
  account: string;
  contract: string;
  signedAt: number;
  tokens: Pick<WithdrawalToken, "id" | "index" | "symbol" | "decimals" | "amount">[];
}): string {
  return [
    `Give my donation to ${giftTo(g.team)}`,
    "",
    `I donated to "${g.title}" on TheDAO Security Fund. ` +
    (g.team
      ? "Please pay my donation to the team instead of returning it to my wallet. I can still withdraw it until the team is paid."
      : "Please keep my donation for TheDAO instead of returning it to my wallet. I can still withdraw it until withdrawals close."),
    "",
    ...g.tokens.map((t) =>
      `Amount: ${tokenAmount(t.amount, t.decimals)} ${t.symbol} (donation ${t.id}-${t.index})`
    ),
    `Wallet: ${g.account.toLowerCase()}`,
    `Contract: ${g.contract.toLowerCase()} on Ethereum`,
    `Signed at: ${new Date(g.signedAt * 1000).toISOString()}`,
  ].join("\n");
}

/** A gift as it is kept: what was signed, so anyone can check it again. `team` is "" for
 * TheDAO. */
export interface Gift {
  slug: string;
  title: string;
  team: string;
  account: string;
  contract: string;
  signedAt: number;
  tokens: Pick<WithdrawalToken, "id" | "index" | "symbol" | "decimals" | "amount">[];
  signature: `0x${string}`;
}

export const WITHDRAW_ABI = [
  {
    type: "function",
    name: "claim",
    stateMutability: "nonpayable",
    inputs: [
      { name: "id", type: "uint256" },
      { name: "index", type: "uint256" },
      { name: "amount", type: "uint256" },
      { name: "proof", type: "bytes32[]" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "claimMany",
    stateMutability: "nonpayable",
    inputs: [{
      name: "claims",
      type: "tuple[]",
      components: [
        { name: "id", type: "uint256" },
        { name: "index", type: "uint256" },
        { name: "amount", type: "uint256" },
        { name: "proof", type: "bytes32[]" },
      ],
    }],
    outputs: [],
  },
  { type: "error", name: "ClaimsClosed", inputs: [] },
  { type: "error", name: "PairSwept", inputs: [] },
  { type: "error", name: "UnknownTree", inputs: [] },
  { type: "error", name: "AlreadyClaimed", inputs: [] },
  { type: "error", name: "InvalidProof", inputs: [] },
  { type: "error", name: "EnforcedPause", inputs: [] },
  {
    type: "error",
    name: "SanctionedRecipient",
    inputs: [{ name: "recipient", type: "address" }],
  },
  {
    type: "error",
    name: "SafeERC20FailedOperation",
    inputs: [{ name: "token", type: "address" }],
  },
] as const;
