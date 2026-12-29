# TheDAO Security Fund — API

JSON API for the initiatives board, on Deno + Hono + Deno KV. It replaced the Flask app that lived
at the repository root until 2026-09-15 (see `docs/v1-to-v2.md`). `../server.ts` starts a single
Hono app serving `/api` and the built SPA; `../deno.json` holds the tasks and imports. `app.ts`
applies shared headers and the preview lock once. API middleware is scoped to API, health and
Markdown routes, and `site.ts` handles static files and SPA fallbacks. `main.ts` starts the same app
without static files for API-only development.

## Run it (from the repository root)

ENS resolution disables server-side CCIP-Read. Resolver-supplied gateway URLs are never fetched;
ordinary on-chain records use the configured RPC endpoints, with the fixed `api.ensdata.net`
fallback for failed/unsupported lookups. Adding offchain gateway support requires a separate vetted
egress policy and request/resource limits.

    cp .env.example .env      # fill in what you have
    deno task dev:api         # http://localhost:8000 on its own, local KV in ../.kv

    deno task test:api        # in-memory KV, no network
    deno task check:api       # type-check api + server + scripts
    deno task lint && deno task fmt

## How it differs from the Python MVP (v1, removed on 2026-09-15)

- **Sign-In with Ethereum** (EIP-4361) is the only auth. EOA signatures are recovered locally; when
  that fails the message address is asked via EIP-1271 (one `eth_call`), so Safes and smart wallets
  can sign in too. `GET /api/auth/nonce`, sign the message, `POST /api/auth/verify` → a session
  token, either as an HttpOnly cookie (the browser sends `cookie: true`) or in the JSON body as a
  bearer (scripts). One signature per session instead of one per comment/vote/nickname. A session
  whose address is in `ADMIN_ADDRESSES` is an admin session. No password. The cookies are the
  session (`lib/session-cookie.ts`) and the private-preview unlock (below). `POST /api/auth/cookie`
  (bearer in, same session back as the cookie) migrates records stored before 2026-09-15; remove it,
  `app/lib/session-migration.ts` and its call in `app/context/session.tsx` a week after that deploy.
- **"Raised" is the Safe's balance.** `services/funding.ts` reads every accepted token's `balanceOf`
  and the ETH balance of an initiative's Safe over RPC, prices them with the Chainlink feeds, adds
  the admin-entered `paidOutUsd`, and saves balances in shared KV for two minutes per Safe. Normal
  board/initiative GETs return that snapshot without reading balances over RPC. When a summary's
  `refreshDue` is true, the browser paints it and fetches the same URL with `?refresh=1`; that
  request rechecks freshness, acquires a shared lease, and returns refreshed values for the existing
  number animation. A failed refresh keeps the old snapshot and waits 60 seconds before retrying.
  Before the first successful read, the ledger total is the fallback (`live: false`). Global UI
  reads `/api/board/settings` without subscribing to funding. Design:
  `docs/balance-funding-design-2026-09-12.md`.
- **The ledger refreshes when viewed.** Normal board/initiative GETs read saved donations and
  `ledger` status from KV. When `ledger.refreshDue` is true, the browser shows those rows and an
  updating indicator while `?refresh=1` refreshes the Safe indexer's results, verifies new and
  pending donations, saves them in KV, and returns the updated page. The board refreshes its
  published initiatives; an initiative page refreshes only its own Safe. A per-initiative KV lease
  shares work across visitors and server instances; other visitors poll KV every two seconds while
  `ledger.updating` is true. Fresh results are reused for `SAFE_SYNC_TTL_SECS` (default 600, minimum
  60). Failures and incomplete backfills retry after 60 seconds while viewed, preserving old rows
  and the resume cursor. The admin sync button can refresh early but respects the lease. Startup
  does not check the chain. The removed `SAFE_SYNC_CRON` setting is ignored. Set `SAFE_API_KEY` for
  authenticated indexer access. Empty/known indexer results need no ledger RPC calls. Donation
  verification shares one lazy block-number lookup per refresh batch; receipt and price reads still
  use RPC. Failed head lookups never bypass the confirmation requirement. Pending rechecks scan at
  most 100 saved rows and verify at most 20 transactions per Safe per refresh, resuming after the
  last inspected hash and wrapping at the end. No new check starts after a 20-second retry budget;
  an in-flight call retains its RPC timeout. Repeated pending checks and transport failures back off
  from one minute to one hour. Status polling respects that per-row backoff; an admin's forced sync
  may bypass it but keeps the batch limits. A hash never observed on-chain is marked failed after
  seven days of unsuccessful verification; it stays in the ledger for diagnosis and can still be
  confirmed if submitted again after appearing on-chain. Previously observed transactions are not
  expired on age alone.
- **In production a job does both for the board.** `refresh-board` (`services/board-job.ts`, every
  two minutes, the `production` timeline only, never in maintenance) reads every Safe's balances in
  one batch, runs the ledgers that are due and stores the built board in KV, gzipped, for every
  isolate (`services/board-snapshot.ts`). While it has run within ten minutes, the board's
  `refreshDue` flags are off and `/api/board?refresh=1` only reads; without it (local, previews, or
  down) each isolate builds its own board and visitors refresh it, as above. Every API write, a
  credited donation included, drops the shared board, and one built before the write is not stored
  after it. What depends on the clock or the round (`flags`, each card's `vote`) is never in the
  copy. `BOARD_CACHE_SECS=0` turns the job and the copy off. An initiative's page still refreshes
  its own Safe when due.
- **A daily production fallback keeps quiet-day snapshots recent.** `server.ts` registers
  `refresh-public-cache-daily` at module scope for 03:00 UTC. Its handler checks the runtime
  `DENO_TIMELINE` before reading KV or calling any upstream service; only the exact value
  `production` proceeds. It refreshes approved initiatives' ledgers and balances through the same
  functions as visitor requests, respecting freshness, cooldowns and active KV leases. Branch,
  preview, local and unknown timelines do no refresh work, even if the job appears in their Cron
  dashboard. Deno supplies `DENO_TIMELINE`; no additional environment configuration is needed.
- **Content sync is push-based.** `deno task sync-content` reads `../../content/initiatives/*.md`
  and POSTs them to `/api/admin/sync-content`. Files own the words and the goal; the admin panel
  owns status, Safes and money. Run the sync after every deploy that changes content. Besides the
  keys in `content/initiatives/README.md` (`duration`, `topup`, `reviewer`), the web parser reads
  two web-only keys on grants: `recipient` (the team the grant goes to) and `recipient_url` (an
  https link). **Content files must be structured**: the body is split with the guide's headings
  (`## Why this
  matters`, `## In scope`, `## Out of scope`, …, `## Milestones` with
  `### Name - $amount
  (adoption)` rows and one `- criterion` per line, optionally `## Links`). A
  file is synced only when every section of its type is present, every milestone has an amount and a
  criterion, the amounts sum to the goal, no other-type section and no text outside a known heading
  remain. Any other file is skipped and its sync error lists what is missing
  (`not structured: missing: Out of
  scope; unsorted text: …`); the row it would have updated is
  left as it was.
- **The process rules are not in the API.** `content/boilerplate/{rfp,grant,topup}.md` are bundled
  at build time (`app/data/rules.ts`) and render as a panel on every initiative page; the kind is
  picked from the initiative's type and top-up flag.
- **Checkbox evidence and transfers are separate.** Versions live in `content/donation-terms/`;
  deploy this directory with the API and restart after publishing terms. `POST /api/donate/accept`
  takes `slug`, `initiativeId`, `chainId`, `recipient`, `version`, `agreed: true`, and `method`.
  Wallet attempts include `wallet: {address, token, amountRaw}`; exchange attempts may include any
  subset of `details: {name, amount, currency}` (amount is token units, not USD). The API validates
  the published/effective document and recipient, records server time and an immutable attempt, and
  establishes a dedicated anonymous HttpOnly/SameSite cookie (Secure on HTTPS). Mutation requests
  require an allowed nonempty Origin and JSON; no wallet login or terms message signature is
  required. The wallet still authorizes the transfer itself. `POST /api/donate/confirm` optionally
  attaches `attemptId` using the same browser cookie. Hash attachment is persisted before RPC
  verification and is idempotent for the same hash; another hash requires a new attempt. Ledger
  refreshes and the production daily fallback retry queued matches for seven days, up to 30 per
  initiative per refresh. Public confirmations remain accounting-only. Legacy `terms` envelopes are
  rejected rather than silently discarded. Wallet matching requires a single eligible transfer, the
  intended sender/token/base-unit amount, and a block after the head observed at acceptance.
  Multi-transfer/ambiguous receipts remain unmatched even when credited. Exchange hashes are
  visitor-reported; optional details alone do not automatically match a donation. Names are private
  labels, not identity proof. Acceptance rows use `browser-checkbox-v1`; separate association rows
  use `wallet-flow-correlated` or `visitor-reported`, always `donorAuthenticated: false`. A public
  hash never grants control over another attempt, blocks another claim, or changes donation rights.
  `GET /api/donate/attempt/:id` is private to its browser session. Acceptance and association data
  have no automatic deletion (apply the published retention policy operationally); anonymous
  credentials and hash-submission windows expire after seven days. No additional IP/user-agent
  evidence is collected. Historical `terms_accept`, `terms_verified`, and correction records are
  preserved unchanged with their original assurance. This mitigates ASVS-03's first-writer poisoning
  by changing the evidence model; it does not claim cryptographic donor consent or establish ASVS
  compliance. See `docs/donation-checkbox-evidence.md` for the residual spoofing risk and validation
  criteria.
- **A raise is private until it is approved** (`lib/preview-lock.ts`). Everyone but the admins and its
  proposer needs its shared password, or one of several (typed with a `|` between them): `POST /api/initiatives/:slug/unlock` answers with a signed
  HttpOnly cookie for that raise (30 days). Without it, every read by slug or id answers 401 with
  `code: "private"` and nothing else, and no list or feed names it. The hashes are under `["secret", …]`,
  out of backups; with none set only the team gets in, and saving them again ends all access. Wrong
  tries are limited to 10 an hour per IP and 100 per raise. Comments made meanwhile are marked
  `feedback`: published at once, never sent to the AI screen, and for admins only after approval. The
  public history starts with the text first approved (`approvedRevision`); the drafts before it are
  for admins only. A new route that reads an initiative by slug or id must ask `assertCanRead`, and
  one that serves revisions `publicFrom`. `X-Session-Ignore: 1` makes a read ignore the session.
- **Uploads go to Pinata** (backer logos, profile pictures); only the CID is stored. Set
  `PINATA_JWT`; until then uploads answer 503.
- **Initiatives are structured** (submission redesign, Sep 2026): the text of a row is `sections`
  (one markdown answer per section key of its type, see `shared/draft/sections.ts`), `milestones`
  (`{name, amount, adoption, done, link, month, criteria[]}`) and `links` (https only). The JSON
  carries them plus `structured: true`. `details` is legacy-only: rows written before the redesign
  keep their single markdown body (`structured: false`) until someone re-submits them as sections; a
  row is one or the other, never both. The rules that check a body (`shared/draft/checks.ts`) are
  the same on the form and here; failures come back as
  `{error, findings: {errors: [{field, msg, kind}], warnings: [{field, msg}]}}` with the form's
  field ids.
- **Text is revisioned.** Every change to title, summary, sections, milestones or links (the edit
  page, used by the proposer and by admins, and content sync) appends an immutable revision under
  `["revision", rfpId, n]`; the initiative row carries the current number. A revision carries the
  structured fields too. Revisions are public; admins can archive a superseded one (hidden from the
  public history, never the current one). Rows written before revisions existed get their text
  snapshotted as revision 1 on their first edit. Historical `details` remain readable in proposals
  and revisions, but new text edits must use structured fields. Editing an old proposal migrates it;
  changing only its page facts preserves the old body.
- Ids are ULID strings. Rate limits live in KV so they hold across isolates. `RATE_LIMIT_MODE` picks
  `enforce` (default), `observe` or `off`. Observe counts every bucket and allows the request,
  except the buckets in `ALWAYS_ENFORCED_RATE_LIMITS` (submissions, support, uploads), which spend a
  real resource and keep refusing. Enforce and observe both log a breach as one JSON line
  (`{"rateLimit":true,"event":"ratelimit.breach",...}` with the bucket name, the sha256 of the
  client key, cap, window and count) when a bucket first passes its cap and again at each 10x
  multiple, so Grafana can show which caps real traffic reaches without one line per request.

## Reusing proposal URLs

A submission can take its title-derived slug from an archived proposal. The archived row moves to
`<slug>-archived-<lowercase-id>` (with an additional numeric suffix if needed), retaining its ID,
history, funds and Safe. The transfer and creation commit atomically. The replacement starts
pending, so its clean URL shows the pending page (unlisted, `noindex`) until approval. Archived text
may also be resubmitted; pending, approved and rejected proposals still block duplicate content.
Other name collisions retain the normal suffix allocation. Existing numbered proposals are not
renamed automatically.

Duplicate content means matching section text plus milestone names and criteria, ignoring case and
whitespace. Changing only the title or other page facts does not bypass this check. A duplicate
finding names the existing proposal and explains which content must change.

Unarchiving recalculates the slug from the current title: the clean slug if available, otherwise
`-2`, `-3`, etc. It never displaces another proposal. Generated archive URLs remain reserved aliases
to their original ID, including after unarchiving and another archival. Rejecting a replacement does
not return its clean URL to the original proposal.

Content sync and SQLite imports resolve filenames through a persistent source-slug-to-ID index,
initialized lazily for older rows. Reusing a public URL cannot retarget the source file or its
backers. Safe deployment uses an immutable ID-based key for new proposals; existing and imported
proposals keep their legacy salt input, frozen before their URL changes. These metadata fields are
internal and cannot be edited through proposal APIs. No bulk migration is required.

Slug-addressed edits, comment posts and donation confirmations accept `initiativeId`, the ID from
the displayed initiative. A mismatched ID returns 409 with a refresh message. Missing IDs remain
accepted for URLs that have never been released or reused; reused URLs require the ID. Admin
mutations and Safe deployment requests must use the permanent ID for reused URLs. The admin page
switches to its ID route after loading, and the web client includes IDs in writes.

## Endpoints

Public: `GET /healthz`, `GET /api/board`, `GET /api/initiatives/:slug` (a pending one too, for
anyone with the link: the public shape, `X-Robots-Tag: noindex`, on no board or feed; a rejected one
only for its proposer and admins), `GET /api/initiatives/:slug/revisions/:n`,
`POST /api/initiatives` (submit, always pending: the form as JSON, backers become `pledged` rows),
`GET /api/donate/params`, `POST /api/donate/confirm`, `GET /api/donate/status/:txHash`,
`GET /api/ens-name/:addr`, `GET /api/nickname/:addr`, `POST /api/ai-search`,
`GET /api/initiatives/:slug/comments`, `POST /api/initiatives/:slug/comments`,
`GET /api/comments/mine?tokens=`, `POST /api/comments/:id/report`, `POST /api/support` (the floating
Support widget: `{category,
message, email?, transactionUrl?, page?, screenshot?}`, tagged and
forwarded to `SUPPORT_URL`; 503 until it is set, 5 per hour per IP). The `receipt` category requires
`email` and an https `transactionUrl` (at most 500 characters); its `message` is an optional note.
The transaction link is included in the forwarded message, so the support relay's contract stays
unchanged. Other categories require a message and do not accept `transactionUrl`. The `pledge`
category also requires `initiativeId`, `pledgeAmount` (USD, positive and at most $100,000,000, to
the cent), `pledgeOrg`, `pledgeContact` and `email`. The API resolves an approved initiative and
includes its title, canonical link, type (RFP, grant or raise), funding goal and Safe address alongside the
pledge details in the forwarded message. It sends an enquiry; it does not create a public pledge
record. Other categories reject pledge fields.

Signed in: `GET /api/auth/me` (includes `hasWatchlist` and `hasWithdrawals`), `POST /api/auth/logout`,
`POST /api/auth/logout-all`, `POST /api/nickname`, `POST /api/pfp`, `POST /api/pfp/upload`,
`POST /api/comments/:id/vote`, `POST /api/comments/:id/reply` (role-gated), `POST /api/uploads/logo`
(multipart `image`, a backer logo pinned before submitting; returns `{cid, logoUrl}`, the CID is
only accepted on a submission from the same wallet within a day),
`POST /api/initiatives/:slug/revisions` (proposer or admin: title, summary, sections, milestones,
links; legacy rows migrate to this format), `PATCH /api/initiatives/:slug` (proposer while pending,
admin always: type, topup, goal, durationMonths, recipientTeam, recipientUrl, milestoneReviewer,
discourseUrl, funders, contact; after approval a proposer gets 403). These two routes are the only
way to edit an initiative's text and facts, for admins too: the editorial findings block an admin's
save, and a rejected or archived initiative refuses text edits from everyone. An admin's revision is
tagged `admin`, is audited, and does not count against the hourly revision cap.

The account watchlist: `GET /api/watchlist` (the account's `{ids}`, 404 when it has none),
`POST /api/watchlist/import` (`{ids}`; adds the approved ones, creates the list, 200 at most),
`PUT /api/watchlist/:id` and `DELETE /api/watchlist/:id` (add or remove one; 404 when the account
has no list). The writes share a limit of 60 per minute per account.

Donor withdrawals: `GET /api/withdrawals` (the contract, deadline and pause; `contract: null` until
it is deployed), `GET /api/withdrawals/:address` (plus the wallet's donations to take back, with
proofs, what was paid and what was given; public like the chain, 503 when the chain can't be read),
`POST /api/withdrawals/gifts` (`{slug, address, signedAt, signature}` over `giftMessage` in
`shared/withdrawals.ts`; 20 per hour per IP; an initiative without a
team is given to TheDAO, kept as `team: ""`). Donors see an initiative here once an admin opened it:
`POST /api/admin/withdrawals/:id` (`{open}`; needs the Safe ready to pay everyone).
`GET /api/admin/withdrawals` lists the initiatives with trees on-chain, and every gift with what is
left to pay.

Admin (`/api/admin/...`): `GET todo` (the dashboard's first paint: pending submissions, waiting
edits, moderation queues and an index of every initiative, from KV only), `GET status` (Safe API,
chain and signer snapshots, no live chain call), `GET initiatives` (the full table, card summaries
and balance snapshots, never a refresh), `GET initiatives/:id`, `PATCH initiatives/:id` (the admin
settings only: `sortRank`, `affiliations`, `videos`, `videoThumbnail`, `completed` (the milestones
box, `shared/completed.ts`), `paidOutUsd`, `proposer`; the last two need recent authentication),
`POST initiatives/:id/status`, `POST initiatives/:id/revisions/:n` (archive / unarchive),
`POST|PATCH|DELETE initiatives/:id/pledges[/:pid]`, `POST initiatives/:id/donations/recheck`,
`POST initiatives/:id/sync-donations`, `GET initiatives/:id/safe-deploy-params`,
`POST initiatives/:id/safe-confirm`, `GET initiatives/:id/safe-facts?address=`,
`POST initiatives/:id/safe` (use an existing Safe; recent authentication),
`PUT initiatives/:id/slug` (an address at the root of the site), and for a raise
`PUT initiatives/:id/preview-password`, `PATCH initiatives/:id/raise` (`closesAt`, and `marks` while
pending), `POST initiatives/:id/raise/confirm-minimum` and `POST initiatives/:id/raise/close` (all
with recent authentication),
`POST comments/:id/:action`, `POST sync-content`,
`GET|POST maintenance[/enter|/exit]`, `GET backup`, `POST restore` (see below).

All bodies and responses are JSON (`{error}` on failure). Private fields (`contact`, `funders`,
historical comment `email`) only appear in admin responses.

### Write fields

- New comments take `initiativeId`, `body`, `name` and the `website` honeypot. They are generic
  comments; category selection, topics and email collection are no longer supported. Previous
  browser bundles sending `type: "other"`, `topic: ""`, `email: ""` still work. Historical
  questions/suggestions remain readable and can be answered/reviewed; the `accept` moderation action
  has been removed.
- Initiative submission and page-fact edits use `goal` and `durationMonths`. The request aliases
  `goalUsd` and `duration` are rejected; response objects still expose `goalUsd`. Text edits reject
  `details` and use sections, milestones and links.
- Safe binding goes through on-chain verification: at `safe-confirm` for one the site deployed, at
  `POST safe` for one that exists already (`chain/safe-facts.ts`), which every approval reads again
  (409 when it changed, 503 when it can't be read). An initiative approved before comes back from
  the archive with other signers once an admin confirms them: the 409 on `unarchive` has the current
  ones as `safe`, and `signers` (threshold and owners) sends them back. Neither the edit routes nor the
  admin settings can set or clear `safeAddress`.
- Confirming a raise's minimum and closing it can't be undone. Both take the `totalUsd` the admin
  saw and count it again, with the Safe read from the chain at that moment (`services/raise-money.ts`):
  409 with the current `totalUsd` when it no longer holds, 503 when the balance can't be read.
  Closing needs the same whole dollars and the same result (`reached`). Under the minimum it
  withdraws every open pledge in the same write, however many there are. When part of the total may
  be counted twice (`possibleDoubles`: a donation about as large as an open pledge, one still being
  checked, or more in the Safe than the recorded donations), both answer 409 with the list until
  `seen` has exactly its ids, none included. A raise closed for good takes no new pledge and reopens
  none.
- A raise that is full, past its closing time or closed takes no pledge request and starts no
  donation (`services/raise-open.ts`: 409); one that falls back under its maximum does again.
  `donate/confirm` and the ledger's scan record money that arrives later all the same. A pledge
  request that would go past the maximum is sent, and says so on the line after its tag, which the
  support relay reads. A raise is never rated, never in a vote and never `funded`.
- The token check (`chain/mod.ts`) tells a wrong token, or a contract that reverts, from an RPC that
  gave no answer. After no answer the last real result is kept, for at most 24 hours, and the check
  runs again after five minutes instead of six hours. Confirming and closing a raise read
  every token at that moment and use no earlier result (503).
- Admin pledge writes use `amount` (responses still expose `amountUsd`) and accept a multipart
  `logo` image for a logo change. Direct `logoCid` and `amountUsd` request fields are rejected. This
  does not change submission `backers[].amountUsd` or `backers[].logoCid`, whose uploaded CIDs
  remain bound to the submitting wallet. JSON status-only pledge updates still work.

All write endpoints reject unknown fields with `400 {"error":"Unsupported field: <field>."}`.
Removed fields follow the same rule. This covers JSON and multipart fields (including file fields),
and nested sections, milestones, backers, donation acceptance details and content-sync files; nested
errors name the path, such as `milestones[0].amout`. Validation happens before applying edits or
uploading files. Bodyless actions accept an empty body or `{}` and reject additional fields.
Malformed JSON or a non-object JSON body returns 400, as do unsupported actions. No historical
records are deleted by this API cleanup.

## The vote's change log

`server.ts` registers the cron `log-vote-changes`, once a minute, which writes every change to
TheDAO's ballot into KV (`services/vote-changes-job.ts`); only the `production` timeline does
anything, and never in maintenance. The test vote has no cron (a comment in `server.ts` says how to
add it). No result depends on the log. Design:
`docs/superpowers/specs/2026-12-01-vote-change-log-design.md`.

`GET /api/vote/changes` and `GET /api/vote-test/changes` (`?after=<moment>&limit=<1-500>`) serve it,
oldest first: `{ changes, next, head: { moment, checkedAt, block, rewrites } }`. A page is kept for
5 seconds in each isolate's memory.

- **Healthy:** in an open vote, `head.checkedAt` is within about two minutes of now (a closed round's stays where it
  was). `checkedAt: null`: the log is filling, or being written again; the first fill takes a few
  minutes. Stale: the job is stuck; its log lines begin with `vote changes (production):` or
  `vote changes (test):`.
- **Over:** once a closed round's log is whole and final, the job marks it (`changes_over`) and its
  runs stop there, after a few KV reads and none of the chain. It goes on by itself once admins set
  the next round. Dropping the checkpoint has the log checked again.
- **Off:** set `VOTE_CHANGES_JOB=off` and redeploy. The cron returns at once; the log stays served.
- **Reset:** with the job off, delete every KV key under `["vote_log", env, chainId, contract]`
  (`env` is `"production"` or `"test"`, `contract` in lower case), then turn the job on again: it
  fills from the opening. Deleting with the job on can leave old entries among the new ones.
  `rewrites` starts at 0 again, so tell whoever kept entries to read again from the start.

## A finished vote's results

`GET /api/vote/round` replays the vote from the chain until the vote is finished: closed, every
tier's settlement confirmed in finalized blocks, and the final what-ifs found. The response is then
kept in KV (`["vote_log", env, chainId, contract, "final_round"]`, `services/vote-final-round.ts`)
and served as it is, with the asks, the pool and the prices of that moment. It is replayed and kept
again when the round's configuration, a slug, `ENGINE_VERSION` or `WHAT_IFS_VERSION` changes; bump
`BODY_VERSION` when the route's JSON changes, or delete the key
and redeploy (each isolate also keeps a copy in memory) to have it read again.
`deno task vote:replay` checks the result against the chain.

## Maintenance mode, backup and restore

**Maintenance mode** is a flag under `["meta","maintenance"]` (`{on, by, at, note}`) that an admin
toggles from `/admin/maintenance`: `POST /api/admin/maintenance/enter` `{note?}` and
`POST
/api/admin/maintenance/exit` (both need recent authentication and are audited as
`maintenance.enter` / `maintenance.exit`; `GET /api/admin/maintenance` reads it). While it is on,
every `POST`, `PATCH` and `DELETE` on the API answers
`503 {"error":"The site is in maintenance mode; changes are paused. …","maintenance":true}`, admins
included, except sign-in/out and session management under `/api/auth`, the CSP report, the toggle
itself, `GET /api/admin/backup`, `POST /api/admin/restore`, and the two reads the API takes as POST
(`/api/comments/mine`, `/api/ai-search`). Reads are unchanged, but the background writes a read can
trigger stop too: `?refresh=1` ledger and balance refreshes, the pending-donation re-check on
`GET /api/donate/status/:tx`, the balance revalidation of the admin views, and the daily cron.
`GET /api/board/settings` carries `maintenance: {on, at, note}` for the site-wide banner; the note
is public. Each isolate re-reads the flag every 3 seconds, so other instances follow a toggle within
that window. A refused write is audited as the attempted action with outcome `failure`, not as a
server fault.

**AI caps**: every upstream AI call (search batches, category suggestions, comment and support
screens, vote briefs) reserves one call from `AI_DAILY_CALL_CAP` per UTC day under
`["ai_budget", day]`; support messages also count against their own `AI_SUPPORT_DAILY_CALL_CAP`.
Past the cap, search answers `429 "search is resting until tomorrow"`. A failed call keeps its
reservation, except a Jev `402`, which is given back: an unpaid account does no work.
`GET /api/admin/ai-budget` reads today's use, and `POST /api/admin/ai-budget/reset` (recent
authentication, audited as `ai.budget_reset`) gives today's caps back in full, from
`/admin/maintenance`.

**Backup**: `GET /api/admin/backup` (recent authentication, audited as `backup.export`) downloads
`thedao-kv-backup-<stamp>.json`:

    { "format": "thedao-kv-backup/1", "exportedAt": "...", "prefixes": {"rfp": 25, ...},
      "entries": [ { "key": ["rfp", "<id>"], "value": { ...the stored row... } }, ... ] }

Entries are the KV rows verbatim (keys without any `DB_PREFIX`, so a file restores into any
namespace), prefix by prefix in alphabetical order: `checkbox_acceptance`, `comment`, `comment_ref`,
`content_logo`, `donation`, `donation_association`, `donation_by_tx`, `meta`, `nick`,
`pending_association`, `pledge`, `profile`, `reused_rfp_slug`, `revision`, `rfp`, `rfp_by_safe`,
`rfp_by_slug`, `rfp_by_source_slug`, `safe_balances`, `safe_sync`, `vote`. Left out on purpose:
sessions, nonces, rate-limit counters, upload receipts, locks and checkbox sessions (rows that
expire on their own and cannot carry their TTL), the comment claim index (rebuilt on restore), the
three retired `terms_accept*` shapes, and the maintenance flag itself. The file holds every private
field (contacts, funders, comment emails): keep it as safely as the database. A stored value the
format cannot carry (there is none today) fails the export with 500 rather than dropping data.

Within `vote`, exports omit the relayer lease, pending ballot receipts, pledge outcome receipts, and
derived round/ballot caches, whose expirations cannot be carried by this format. Restores skip those
keys in older files too, without overwriting or deleting a destination's active lease. Comment
votes, relayer nonce journals, relay counts, gas grants and unsettled pledge records remain durable.

**Restore**: `POST /api/admin/restore` `{mode?: "merge" | "replace", backup}` (recent
authentication, up to 32 MB, audited as `backup.restore` with the mode as detail) only while
maintenance mode is on (409 otherwise). `merge` (the default) writes only the keys that do not exist
yet; `replace` overwrites existing keys with the file's values. Neither deletes anything, and the
maintenance flag inside a file is ignored. The whole file is validated first and refused as a whole
(`400` naming the first bad entry) before any write; a `200 {written, skipped, claimsRebuilt}` means
every entry was either written or skipped. All writes are staged and published with a single
head/revision CAS: a failed batch or concurrent durable write leaves the active dataset unchanged. A
lost publication acknowledgement may return an error after complete activation; re-running the
restore is safe. All held comments get their claim index back with the remaining lifetime. The
`/admin/maintenance` page wraps all of this: enter maintenance, download, restore a file, exit.

## SIWE from the frontend

The token is an opaque random string, stored hashed in KV (7 days, 12 h for admins). The browser
never sees it: with `cookie: true` the verify response carries it in an HttpOnly cookie and the body
is just `{address, isAdmin, expiresAt}`.

```js
const { nonce } = await (await fetch(API + "/api/auth/nonce", { credentials: "include" })).json();
const message = createSiweMessage({
  address,
  chainId: 1,
  domain: location.host,
  nonce,
  uri: location.origin,
  version: "1",
  statement: "Sign in to TheDAO Security Fund",
});
const signature = await walletClient.signMessage({ account: address, message });
const { address: who, isAdmin, expiresAt } = await (await fetch(API + "/api/auth/verify", {
  method: "POST",
  credentials: "include",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ message, signature, cookie: true }),
})).json();
// then: every fetch with credentials: "include"; POST /api/auth/logout clears the cookie
```

The cookie is `__Host-session` with `Secure` when the Deno request URL uses https, else plain
`session` so local http dev works. Forwarding headers are ignored. The cookie is always
`HttpOnly; SameSite=Lax; Path=/; Max-Age=<ttl>`. Cross-site writes are refused by the Origin
allow-list (`middleware/headers.ts`), and CORS is the same allow-list with credentials.

Scripts and other non-browser clients leave `cookie` out and get
`{token, address, isAdmin,
expiresAt}` back; they send `Authorization: Bearer <token>` (that is what
`scripts/lib.ts` does). A bearer, when present, wins over the cookie.

`domain` must be in `SIWE_DOMAINS` and `uri`'s origin in the allowed origins (`WEB_ORIGIN`, or
`VITE_SITE_URL`'s origin when that is unset).

## Deploy (Deno Deploy)

One Deno Deploy app for API and site: root directory `/`, entrypoint `server.ts` (the table in the
root README). Set the variables from `.env.example` (no `KV_PATH`). KV and cron are provided by the
platform; each timeline gets its own database. If two deployments must share one KV database, give
each its own `DB_PREFIX`: every key is stored under that first part, so the two never see each
other's rows (changing it on a live deployment starts from empty).

Application records use strong reads and a request-pinned dataset generation. Large restores, bulk
moderation/status changes and content sync stage their changes before one atomic publication.
Concurrent durable writes abort publication; requests pinned to the previous generation cannot
write. One additional KV read pins the generation per request. Sessions, rate counters, private
autosaves and live leases stay outside restored datasets. Retired/abandoned generations are
collected by the production daily cron after a one-hour grace period; request and staging scopes
expire after ten minutes. A failed or interrupted staging job never becomes visible.

`BOARD_CACHE_SECS` (default 5, `0` = off) is how long an isolate serves `GET /api/board` from its
own memory instead of reading KV: the board is public, polled every 30 s by every open tab, and
costs a read wave per card. Any write request and any `?refresh=1` board read replaces the saved
board at once in the isolate that served it; a board read that lands on another isolate can be up to
that many seconds behind.

A board build reads two derived copies instead of the rows themselves (#46, #47), both kept in KV
and left out of backups:

- `["rfp_by_status_v5", status, id]` holds the card fields of every initiative under its status
  (`cards()` in `api/db/initiatives.ts`), written in the same atomic operation as the row and moved
  when the status changes. The board, the daily refresh and the AI search list one status from it
  instead of scanning every full row. A mark under `meta` says it is complete; a database from
  before the index, or one just restored, has no mark, and the next read rebuilds it from a scan.
  The name changes with the cards' shape, so during a deploy the version before keeps to its own.
  What that version writes meanwhile isn't in the new index: it is built once more an hour later,
  and the old one is deleted then.
- `["card_summary", id]` holds what a card needs from an initiative's pledge and donation rows
  (`api/db/cards.ts`): the active pledges, and the confirmed donations' count, total and distinct
  donors. It is a rebuildable copy, never the truth: every pledge or donation write bumps
  `["card_version", id]` in the same atomic operation, the summary carries the version it was built
  from, and a reader that finds them different rebuilds from the rows. A restore drops every copy.
  The lookup may be an eventual read; the rows a copy is built from are always read strongly, so a
  replica behind a write can never be frozen into a copy.

`deno task bench` measures the board with both in place; `api/tests/kv-depth.test.ts` pins the round
trips.

The agent feeds (`/llms.txt`, `/llms-full.txt`, `/api/initiatives.json`, the facts in each
`/initiative/<slug>.md`) are built from that board plus every approved row's text, so a build is the
board's read wave again. They are served for 5 minutes (`FEED_TTL_SECS` in `api/routes/feeds.ts`,
also their `max-age`) from the isolate's memory, else from a gzipped copy in KV under
`["snapshot", "feed", origin]` that any isolate may have stored (`api/db/snapshots.ts`, chunked
under the 64 KiB value cap, not in backups), and built only when neither exists. Any write request
drops the memory in its isolate and the KV copy for everyone; another isolate's memory can be up to
5 minutes behind.

`initiatives.json` is at schema version 4 (`api/services/feed-schema.ts`). A raise has its own fields
there: `marks`, `closesAt`, `state`, `pledgeNote`, `donateNote`, `budget`, `budgetNote`,
`beyond` and `questions`. Its `goalUsd` is its
maximum, its `status` is `open`, or `closed` once it takes no more money, and its amounts are rounded
down. No other type has these fields. `totals.raises` counts them; `totals.goalUsd` leaves their
maximums out, and `totals.raisedUsd` has their money.

A raise's `.md` holds what its content file has (`api/services/markdown.ts`), so the sync reads it
again once it has a `status: pending` line. The draft's banner is only in the admins' export.
The sync's answer lists in `warnings` the words of `shared/raise-words.ts` a raise's file has; it is
synced all the same.

## Scripts

- `ADMIN_PRIVATE_KEY=0x… deno task login` — prints a bearer token (dev wallet whose address is in
  `ADMIN_ADDRESSES`).
- `ADMIN_TOKEN=… deno task sync-content` — pushes the content files.
