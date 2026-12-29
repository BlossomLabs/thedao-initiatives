/** An invented raise: its content file, its settings, and a stored row. */
import type { Initiative } from "../db/types.ts";
import type { InitiativeInput } from "../db/initiatives.ts";
import type { Raise } from "../../shared/raise.ts";
import { parseInitiativeFile } from "../services/content.ts";
import type { Harness } from "./app-helpers.ts";
import { SAFE } from "./helpers.ts";

export const EXAMPLE_FILE = `---
title: Example raise
type: raise
slug: example-raise
status: pending
summary: An invented raise for the tests. It pays for new lamps
  in every harbour of a made-up coast.
categories: opsec, research-education
marks:
  1000000 | Minimum
  3000000 | Our target
  6000000 | Our target
  9000000 | Maximum
closes: 2028-03-20 18:00 UTC
safe: ${SAFE}
draft: Two harbour masters are still on holiday.
goal_note: One million lights the first lamp.
goal_note_reached: The first lamp is lit, on to the next harbour.
pledge_note: Sign today, bring coins when the lamps arrive.
pledge_note_reached: The lamps are ordered: send your coins this month.
donate_note: Coins go in the box now. A small box buys candles.
donate_note_reached: Coins go in the box now, for lamps.
---

## Summary

Every harbour on the coast needs a new lamp before winter.

The first million buys lamps, the rest [spare parts](https://lamps.example/parts).

## Why fund this

- **Winter is close.** The old lamps [won't last](https://lamps.example/old).
- **Sailors get lost.** One dark harbour is enough for a wreck.

## What we're funding

### Harbour crews | $120,000 to $700,000 | each

Three crews look after the lamps.

Tags: North Pier, lamp.js

#### Fit the new lamps

Each crew swaps the old lamps for new ones.

#### Mend storm damage

Broken glass is swept up by morning.

### Night tests | $300,000 to $2,500,000

Boats sail past at night and report what they see.

#### Hire boats

A dozen boats for a month, one of them borrowed:

Tags: Blue Gull

### Spare parts | $0 to $1,250,000.50

Wicks, glass and a very long ladder.

### Lamp oil for later | above the minimum

The **harbour masters** look after it.

### $6,000,000 | example

Six million is a guess.

### Up to nine harbour crews | $200,000 to $900,000 | each

Tags: Blue Gull

### Lamp school | $1,000,000

### Note

Ladders are shared between harbours.

## How it works

1. Crews order the lamps in spring.
2. A keeper lights each one and signs the logbook.

## FAQ

### Why new lamps?

The old ones burn oil.

They are also dim.

### Who feeds the harbour cat?

The night keeper does.
`;

export const RAISE: Raise = {
  marks: [
    { usd: 1_000_000, label: "Minimum" },
    { usd: 3_000_000, label: "Our target" },
    { usd: 6_000_000, label: "Our target" },
    { usd: 9_000_000, label: "Maximum" },
  ],
  closesAt: Date.UTC(2028, 2, 20, 18) / 1000,
  draft: "Two harbour masters are still on holiday.",
  notes: {
    goal: "One million lights the first lamp.",
    goalReached: "The first lamp is lit, on to the next harbour.",
    pledge: "Sign today, bring coins when the lamps arrive.",
    pledgeReached: "The lamps are ordered: send your coins this month.",
    donate: "Coins go in the box now. A small box buys candles.",
    donateReached: "Coins go in the box now, for lamps.",
  },
  proposedSafe: SAFE,
  minimumReachedAt: null,
  topMark: -1,
  final: null,
};

/** The example raise as a stored row at /example-raise, pending unless `over` says otherwise. */
export function insertRaise(
  h: Pick<Harness, "db">,
  over: Partial<InitiativeInput> = {},
): Promise<Initiative> {
  return h.db.initiatives.insert(
    { ...parseInitiativeFile(EXAMPLE_FILE), rootPath: true, ...over },
    "example-raise",
    { author: "", source: "content" },
  );
}
