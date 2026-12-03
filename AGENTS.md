# Agents

## Writing the vote tiers

In prose, comments, docs, UI copy and test names, a tier is always written
**S-Tier**, **A-Tier** or **B-Tier**: a capital tier letter, a hyphen, then "Tier".
Several at once are spelled out in full: "S-Tier, A-Tier and B-Tier".

Never write "S tier", "S-tier", "s-tier", "tier S", "S-TIER", "Tier-S", "Tier-A",
"Tier-B", "S/A/B" or "S, A and B tiers".

The bare letter stands alone only where it is data or the tier table itself:
the `Tier` type (`"S" | "A" | "B"`), ballot bytes and fixtures, and the row
labels in the tier table. In code that renders a tier in running text, use
`tierName()` from `shared/vote/ballot.ts`.

## Writing dates

Dates read like "Nov 1, 14:00 CET": short month, day without a leading zero, a
24-hour clock, then the reader's time zone. No weekday, no seconds. Add the
year only when it isn't obvious: "Nov 1, 2026" for past records (`dt()`).

Times show in the reader's own time zone, and a time names it: "ET", "PT",
"CET", "CEST", "BST"… where the abbreviation means one place, else the offset,
"UTC+9" or "UTC+5:30" (`zoneName()`; never "CST" or "IST", which mean several).
In running text, a time near now says its day: "S-Tier settles today at 16:00
ET" ("tomorrow at", "yesterday at", else "Nov 4, 16:00 ET"), in lower case.
A date alone, with no time, takes no zone. Rows in a list of past records
(comments, submissions, the timeline's changes) may leave the zone out, where it
would repeat on every row.

Use the helpers in `app/lib/format.ts`: `dayTimeZone()` ("Nov 1, 14:00 CET"),
`clockZone()` ("14:00 CET"), `nearTime()` ("today at 14:00 CET"), `zoneName()`,
and the bare parts `dayTime()` ("Nov 1, 14:00"), `shortDay()` ("Nov 1"),
`clock()` ("14:00") and `dt()` ("Nov 1, 2026"). In JSX use `<When>` from
`app/components/vote/When.tsx`: `day="date"` for a label on its own, `"near"`
for running text, `"none"` under a heading that gives the day. UTC in full
appears only in its hover title. Feeds written for agents
(`api/services/vote-llms.ts`) keep their ISO-style UTC times.
