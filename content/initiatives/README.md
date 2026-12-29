# Initiatives as files

Every `.md` file in this folder (except this README) becomes an initiative
on the board. Publishing is: add or edit a file, push, sync.

An admin can also upload one file and its logos on the site: Admin, More, "Upload
initiative". It says what will change before it does, and follows the same rules.

## How it reaches the live site

1. Commit + push the file to the repo.
2. The server picks it up either way:
   - automatically at the next app restart, or
   - instantly via the admin dashboard button **"Sync content files"**
     (run after the server has pulled; no restart needed).

## Format

The **filename is the permanent slug** (`vyper-formal-verification.md` lives
at `/initiative/vyper-formal-verification`). Renaming a file makes a NEW
initiative, so pick the name once.

```markdown
---
title: Vyper compiler formal verification
goal: 600000
summary: A machine-checked proof that Vyper compilation preserves the
  meaning of source programs, plus the infrastructure to re-verify
  every future release.
forum: https://forum.example.org/t/vyper-verification/123
---
Full initiative details go here, in markdown: headings, **bold**, lists,
tables, and - [ ] checklists all render on the public page.
```

Frontmatter keys:

- `title` (required, max 140 chars)
- `goal` (required, USD number; `600000` or `$600,000` both work)
- `summary` (recommended, the board-card text; long values may wrap onto
  indented continuation lines as shown above)
- `forum` (optional, the discussion link: a Discourse topic, or a Telegram
  group as a `t.me` link; the page labels each accordingly)
- `status` (optional, `approved` or `pending`; only used when the file is
  first created, default `approved`)
- `pin` (optional, board position 1 = top; sets the admin pin)
- `affiliations` (grants only, optional, comma-separated, e.g. `Seal`): projects that
  share one count as one for the vote's S-Tier rules. Never shown on the site;
  without the line, the admin's affiliations stay.
- `videos` (optional, on IPFS: one indented `- name CID` line per format, at most 8).
  Without the key, the admin's videos stay; with no lines under it, they are cleared.

  ```markdown
  videos:
    - 1080p WEBM bafybeia4e22smdnjxaspzd2i6ef6p4dv5yx7eq6i6yz6b2fkibyloj3pee
    - 720p MP4 bafybeidsxxaxcmweah6sghw4nioao3erqc7qzqmaluwvzvzuoo54dappci
  ```

- `video_thumbnail` (optional, the IPFS CID of the videos' thumbnail). Without the key, the
  admin's stays; left empty, it is cleared.
- `completed` is written by the site: the milestones an admin marked completed. The sync
  ignores it, so the marks change only in Admin.

- `type` (optional, `rfp`, `grant` or `raise`, default `rfp`. A raise has its own
  format: see "Raises" below. An RFP is an open
  competitive bid with no preset vendor; a Grant means the team presenting
  the idea does the work)
- `duration` (recommended, whole months from funding to the last milestone;
  renders as "About N months" in the page header)
- `topup` (grants only, `true` when the work is already under way with
  another funder: the page shows the top-up rules panel and "raises the
  remaining" from the pledges)
- `reviewer` (top-ups only, who decides whether the remaining milestones pass)
- `backers` (optional, the pledges already committed: one indented line per
  backer, `Org | $amount | https://link | logo.png`, the link and the logo
  optional, at most 12). The logo is a file name in `content/initiatives/logos/` (png,
  jpg or webp, under 1 MB): the sync pins it to IPFS once and puts the
  picture on the pledge; the image never lives in the database as text.
  Escape a literal pipe as `\|` and a literal backslash as `\\` within a field.
  Exports apply this escaping automatically; extra unescaped columns are rejected.

  ```markdown
  backers:
    Ethereum Foundation | $100,000 | https://ethereum.foundation/ | ethereum-foundation.png
    Acme Security | 25000
  ```

The process rules are NOT part of the body any more: the site renders the
panel for the type from `content/boilerplate/*.md`. Do not paste a header
table, the proposal window, the milestones preamble, the disclosure sentence,
"Milestone review and acceptance", "Process" or the closing line; the sync
warns when a file still carries a Process or Milestone review heading.

## Raises

A raise is one large fundraise: a budget of ranges, goals up to a cap and a
closing time. Its file has other keys and headings, and the sync refuses any it
doesn't know.

```markdown
---
title: Example raise
type: raise
slug: example-raise
status: pending
summary: The board-card text.
categories: opsec, research-education
marks:
  1000000 | Minimum
  3000000 | Our target
  9000000 | Maximum
closes: 2028-03-20 18:00 UTC
safe: 0x839395e20bbB182fa440d08F850E6c7A8f6F0780
draft: A banner shown while the text isn't final.
goal_note: A sentence at the foot of the progress box until the minimum is reached.
goal_note_reached: Another one, until the last goal before the maximum is reached.
pledge_note: Shown by the pledge button until the minimum is reached.
pledge_note_reached: Shown there afterwards.
donate_note: The same for donations.
donate_note_reached: The same, afterwards.
---

## Summary

## Why fund this

## What we're funding

### Harbour crews | $120,000 to $700,000 | each

What this line is. `| each` means the range is per team. One amount works too: `| $120,000`.

Tags: North Pier, lamp.js

#### One thing it pays for

Its text, with a `Tags:` line of its own if it needs one.

### Lamp oil for later | above the minimum

Optional: a line for what comes above the minimum. It has a text and no amount.

### $6,000,000 | example

Optional: how a larger total could be spent. The page shows it in a second table, "If we
raise $6M (hypothetical)", with a * after each amount and this text under it, after a * of its
own. A line named "All of the above" gets no *. Every line from here to the note is part of it.

### Up to nine harbour crews | $200,000 to $900,000 | each

### Note

Optional: a note under the budget, before the example.

## How it works

## FAQ

### A question?

Its answer.
```

- `status: pending` is required. Only an admin can publish a raise.
- The page writes the raise's own minimum beside a line `above the minimum`: "Above $1M".
- `marks` are 2 to 6 amounts, lowest first: the first is the minimum, the last is
  the maximum and the goal. There is no `goal` key.
- `marks`, `closes`, `safe`, `slug` and `categories` are read only when the file
  creates the raise. `safe` only fills in the admin form, and a later sync corrects it
  until the raise has a Safe or is no longer pending. Later syncs change the
  title, `summary`, the text, `draft`, the notes, `forum`, `pin`, `videos` and
  `video_thumbnail`. Leaving out `pin`, `videos` or `video_thumbnail` keeps what is
  set on the site; leaving out `forum` clears it.
- `slug` gives the raise an address at the root of the site: `slug: example-raise` is
  `/example-raise`. Small letters, digits and single hyphens, 3 to 40 characters; a
  name the site uses, or one another initiative has or had, is a sync error. Without
  it the page is at `/initiative/<filename>`.
- `draft`, the notes, `safe`, `slug`, `forum`, `pin`, `videos` and
  `video_thumbnail` are optional. The notes and `draft` are at most 500 characters each.
- A tag's logo is `logos/<name>.png`, the name in lower case with a hyphen for
  everything but letters and digits: `lamp.js` is `logos/lamp-js.png`. A tag with
  no file shows its name alone. Deleting a file later doesn't take the logo away.
- An admin can also add a raise ("Suggest an initiative", type "Raise") and edit one on the
  site (Admin, "Edit initiative"). A later sync
  or upload of its file replaces those edits: export it from Admin first.
- `/initiative/<slug>.md` gives a published raise back in this format. Add `status: pending`
  to sync it again. The lines it adds (`url`, `funding_status`, `raise_state`, `raised`,
  `backer_count`, `chain_id`, `closed_at`, `pledged_by`, `proposer`, `contact`, `funders`, and
  the `_now` and `_when` lines of the notes) are ignored. `safe` is left out once the raise
  takes no more money.
- A raise can live outside this folder:
  `CONTENT_DIR=<folder> deno task sync-content`, with its logos in `<folder>/logos`.

## Safety rules (enforced by the app)

- Files own the **words and the goal**. The admin panel owns the
  **lifecycle**: editing a file never changes an initiative's status, its Safe,
  or any donation data.
- Pledges: a backer named in the file is created on the first sync and kept
  in step afterwards (amount, link, spelling), matched by organization name.
  Whether a pledge is received or withdrawn stays the admin's call, and
  removing a line withdraws nothing: mark it withdrawn in the admin panel.
  Pledges added in the admin panel that the file does not name are left alone.
- An archived initiative stays archived when its file syncs again (same
  filename, same slug). Bring it back with Unarchive in the admin panel.
- Deleting a file never deletes the initiative (archive it in the admin panel
  instead).
- A file with an error (missing title, bad goal) is skipped and reported in
  the sync result; it never blocks the others.
