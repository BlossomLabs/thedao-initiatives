import type { RaiseState } from "@shared/raise";
import type { Card, PageRaise } from "~/lib/api-types";

/** An invented raise as the board gets it (tests). */
export const boardRaise = (over: Partial<PageRaise> = {}): PageRaise => ({
  marks: [
    { usd: 1_000_000, label: "Minimum" },
    { usd: 3_000_000, label: "Our target" },
    { usd: 6_000_000, label: "Our target" },
    { usd: 9_000_000, label: "Maximum" },
  ],
  closesAt: Date.UTC(2028, 2, 20, 18) / 1000,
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

/** Its minimum confirmed. */
export const confirmed = (state: RaiseState = "reached", over: Partial<PageRaise> = {}) =>
  boardRaise({ minimumReachedAt: 1, topMark: 0, state, ...over });

/** Its card at a total. */
export const raiseCard = (raise: PageRaise, total: number, over: Partial<Card> = {}): Card => ({
  initiative: {
    id: "raise-1",
    slug: "example-raise",
    rootPath: true,
    title: "Example raise",
    summary: "New lamps for every harbour.",
    goalUsd: 9_000_000,
    status: "approved",
    type: "raise",
    sortRank: null,
    safeAddress: "0x" + "1".repeat(40),
    categories: ["opsec", "defi"],
    recipientTeam: "",
    createdAt: 0,
    approvedAt: null,
  },
  summary: {
    pledged: total,
    received: 0,
    donated: 0,
    total,
    live: true,
    ledger: 0,
    paidOut: 0,
  },
  pct: Math.min(100, Math.round((1000 * total) / 9_000_000) / 10),
  backers: 2,
  donations: 0,
  ledger: null,
  logos: [],
  funded: false,
  donationsEnabled: raise.state === "open" || raise.state === "reached",
  raise,
  ...over,
});
