import { addrEq } from "../chain/address.ts";
import { DAO_PAYER } from "../config.ts";
import type { Donation } from "../db/types.ts";

/** One payment from TheDAO's Safe: its worth then, and when it was recorded. `held`: the
 * balance it is read with was read after that, so it is in it. */
export type DaoPayment = { usd: number; at: number; held?: boolean };

export const isDaoPayment = (d: Pick<Donation, "donor" | "status">) =>
  d.status === "confirmed" && Boolean(d.donor) && addrEq(d.donor, DAO_PAYER);

export const daoPayments = (rows: Donation[]): DaoPayment[] =>
  rows.filter(isDaoPayment).map((d) => ({ usd: d.amountUsd, at: d.confirmedAt ?? d.createdAt }));
