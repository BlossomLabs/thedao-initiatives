import type { AdminInitiativePage, PageRaise } from "~/lib/api-types";
import { structuredRow } from "../../../../test/fixtures";

export const CLOSES = Date.UTC(2028, 2, 20, 18) / 1000;

export const pageRaise = (over: Partial<PageRaise> = {}): PageRaise => ({
  marks: [
    { usd: 1_000_000, label: "Minimum" },
    { usd: 3_000_000, label: "Our target" },
    { usd: 9_000_000, label: "Maximum" },
  ],
  closesAt: CLOSES,
  draft: "",
  notes: {
    goal: "",
    goalReached: "",
    pledge: "",
    pledgeReached: "",
    donate: "",
    donateReached: "",
  },
  minimumReachedAt: null,
  topMark: -1,
  final: null,
  state: "open",
  ...over,
});

/** The admin page of an invented raise: $1.1M, most of it pledged. */
export const raisePage = (
  raise: Partial<PageRaise> = {},
  row: Partial<AdminInitiativePage["initiative"]> = {},
  over: Partial<AdminInitiativePage> = {},
): AdminInitiativePage => ({
  initiative: {
    ...structuredRow(),
    title: "Example raise",
    slug: "example-raise",
    rootPath: true,
    type: "raise",
    status: "approved",
    goalUsd: 9_000_000,
    safeAddress: "0x" + "77".repeat(20),
    pendingRevision: null,
    ...row,
  },
  revisions: [],
  summary: {
    pledged: 900_000,
    received: 0,
    donated: 200_000.75,
    total: 1_100_000.75,
    live: true,
    ledger: 0,
    paidOut: 0,
  },
  pledges: [],
  awaitingPledges: [],
  donations: [],
  safeSync: null,
  signers: { ok: true, detail: "ok", list: [], threshold: 3 },
  raise: pageRaise(raise),
  possibleDoubles: [],
  previewPassword: null,
  ...over,
});
