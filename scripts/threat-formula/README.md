# Exact green-number formulas

The live green number uses `shared/vote/threat-formula.ts`. It calculates the smallest single
donation to another initiative that removes the subject from the settling tier, **among positive
multiples of $10 below the rival's current ask**. It does not include full coverage, combinations of
donations, or off-grid amounts. All arithmetic uses integer micro-USD `bigint`s.

A `null` value proves that no donation in that domain displaces the subject. It does not promise
safety against arbitrary amounts. An initiative outside the current tier has no map entry
(`threatOf` returns `undefined`). Both red and green rivals count; withdrawn, settled and covered
initiatives do not.

The implementation replaces outcome sampling with formulas and certified intervals. It still
subdivides intervals whose outcomes cannot yet be proved; this is not a constant-time closed form.
Subdivision does not assume that displacement is monotone and can fall back to individual grid
amounts in difficult inputs.

## First selection: algebra and one shared tally

Before a rival `r` is selected, reducing only its positive ask cannot change any other selection or
payment. At a baseline decision point let `s` be its support, `R` the remaining pool, and `b` the
baseline winner. Its largest winning ask is:

```text
Q = min(s, R)                           if b is absent or s > support(b)
Q = min(s, R, cost[b] - epsilon)         if s = support(b), b != r
Q = min(s, R)                           if b = r
no entry                               if s < support(b)

epsilon = 0 if r precedes b, otherwise 1 micro-USD
firstDonation = max(step, ceil(max(0, cost[r] - Q) / step) * step)
```

Maintain the smallest first-donation boundary found at earlier decision points. A new smaller
boundary contributes the interval from that boundary through one grid step below the old boundary.
Larger donations would already have selected the rival earlier. The resulting disjoint windows
partition every donation that can select the rival. Amounts outside those windows cannot affect
another row.

One baseline trace supplies all rivals' windows, sharing immutable snapshots of weights, pool, rank
level and unselected initiatives. Continue opening ranks up to the stage bound even when no original
ask fits, because a reduced ask may fit. Once a subject is selected in a window's unchanged prefix,
donations in that window cannot displace it and no further calculation is needed for that subject.

## Payments: conservative integer bounds

For ordered payers with weights `w_i`, total `S`, cumulative weights `P_i`, and payment `q`, the
actual deduction is:

```text
paid_i = floor(P_i * q / S) - floor(P_(i-1) * q / S)
```

The remaining integer weight is either the floor or ceiling of `w_i * (S - q) / S`. Writing
`S = w_i + O_i`, that expression increases with `w_i` and the other payers' sum `O_i`, and decreases
with `q`, wherever the payment is affordable. Therefore if each weight is enclosed by `[L_i, U_i]`
and the payment by `[qLo, qHi]`, valid new bounds are:

```text
SLo = sum(L_i), SHi = sum(U_i)
newL_i = 0                                      if SLo <= qHi
newL_i = floor(L_i * (SLo - qHi) / SLo)          otherwise
newU_i = 0                                      if SHi <= qLo
newU_i = ceil(U_i * (SHi - qLo) / SHi)           otherwise
```

These are enclosures, not approximate payments. Conditional branches need only enclose their
feasible states, where each selected candidate is affordable. Infeasible branches can reduce the
ability to certify an interval but cannot exclude a feasible result. At singleton donations the
implementation uses the actual cumulative deductions, not these bounds. Including zero-weight payers
in voter order does not change any cumulative deduction.

## Certifying selection and membership

Sum weight bounds over the currently opened supporters. A candidate is certainly eligible when its
ask fits both the lower support and the lower pool bound. It could be eligible only if it fits both
upper bounds. Prove a winner by comparing it against every possible competitor, applying ask and
manifest-order tie rules. Common supporters cancel exactly when bounding support differences.

If no candidate can be eligible, advance the rank level or end the stage. An early stop because no
ask fits is equivalent: the remaining pool cannot change without another payment. If all relevant
subjects are already picked, stop early.

If at least one candidate is certainly eligible, a selection must occur. Remove every possible
winner that a certainly eligible competitor provably beats. When exactly two possible winners
remain, try both selection branches. If both prove the same subject membership throughout the
interval, that membership is proved without needing to resolve every one-micro-USD tie. Branching is
limited to two levels; failure to prove agreement returns to interval subdivision.

After an unresolved decision, both children reuse only the selection prefix proved for the entire
parent interval. They recompute tighter payment bounds on their narrower domain. Speculative branch
prefixes are never reused after an unsuccessful branch proof. Split at the algebraic
pool-affordability boundary when possible; otherwise bisect the grid interval. Singletons always
resolve by the exact tally rules.

Visit each rival's windows and subdivisions in ascending donation order. Record the lower endpoint
of every proved displacing interval. A rival can be skipped for a subject only once its remaining
donations cannot improve the subject's known minimum. Compare across all rivals. This establishes
minimality and completeness on the grid, including separated danger intervals.

## Application integration

Normal `threats`, `threatsAsync`, `threatOf` and `threatOfAsync` calls use these formulas. Custom
test tallies and explicit nondefault coarse steps retain the legacy sampled implementation.
`sampledThreats` exposes the former default scan for research comparisons. The server cache version
is 9; stale stored figures are recomputed. The client worker and queue still handle cancellation and
input invalidation; no new request-triggered server computation is introduced.

Async number calculations yield between certificates, with an 8 ms slice target by default. A
certificate is indivisible, so the target is not a hard latency bound. The initial trace is also
indivisible. Approver lists are cached only at each candidate's most recently used rank level,
keeping that storage proportional to initiatives times voters rather than precomputing every
possible rank level.

Donation-button positions use an outer search over $1,000 self-donations. Every candidate's green
number now uses the exact $10-grid solver, cached across the improvement check, the no-threat check
and the displayed label. The outer search still assumes monotonicity to find candidates, so it does
not guarantee the first useful donation. This assumption does not affect the exactness of the green
number at a candidate. The typed-amount preview also uses the exact solver. Historical closed-round
backing-loss figures are unchanged. Existing cautious UI wording still applies to donations between
grid points.

## Certified lock-in amounts

`shared/vote/lock-in.ts` finds a donation that protects an open proposal's membership in the
settling tier against **any one subsequent donation**, with votes, pool and other asks fixed. It
works for proposals currently inside or outside that tier. A zero result means already protected.

Each candidate self-donation is certified by the interval solver at `step: 1n`: every integer
micro-USD rival donation below full coverage. The zero-ask/full-coverage endpoint is checked
separately for every rival the tally picks before the subject; larger donations have the same
effect. This check is necessary: seed 6218 has a full-coverage displacement with no positive-ask
displacement. Rivals the tally never picks, or picks after the subject, need no check: a candidate
that is never picked never changes a selection (the room only shrinks, so one that fits alone funds
nothing more), and one picked later leaves every selection up to the subject unchanged.

Once a proof runs past 200 intervals, it first tries each unpicked rival given just enough to be
picked (one tally each). Most displacements start there; the exact search only stops at its first
displacing interval, which near a lock-in threshold can take thousands of intervals. Finding none
proves nothing, and the exact search goes on. A donation to the subject itself cannot undo its
selection while its ask remains positive (the entry threshold is monotone); covering the subject
directly guarantees funding.

Suggested self-donations use a $10 grid. The search tries the entry threshold, an almost-full amount
and interior points, then probes below a certified result. It **does not claim the smallest safe
amount** or assume that protection is monotone. Only fully proved candidates are returned as tier
locks. A check stops after 4,096 intervals, with 24,576 across all candidates. Exhaustion means
unknown, never locked. If no partial amount is certified, the result instead offers full direct
funding and explicitly leaves open whether a smaller tier lock exists.

The server works these out for every initiative in the settling tier with its other what-ifs
(`live.lock` on `/api/vote/round`, what-ifs cache version 10): about 0.9 s on the live round of Dec
2 (55 initiatives, 78 voters, 13 rows), once per input change. Pages take them as they are while
they match the page's inputs. On inputs the server has not reached yet (`aheadStale`), the browser
computes them itself, the open proposal first, then the settling tier's rows in display order, a few
at once (one per core but one, at most four) in reused, cancellable workers, with a yielding
fallback. It caches by the complete input snapshot and suppresses stale replies; donation buttons
only use certificates for the current inputs. The row figures behave like the tier gaps and share
their shape: a negative pill (grey, where the gaps are red), always there, reading −$0 until its
figure is known and counting to each new value. They change as one batch: when the inputs change,
the last batch stays (and keeps the order) until every row in the settling tier has its new
certificate, then all figures count to their new values and the rows reorder together. A row shows
the lock-in amount, or full funding when that is no dearer (or when its proof failed); one already
locked in shows only "locked in". Lock-in amounts and tier gaps sort together in one list, smallest
first; rows not yet worked out follow, then those locked in and those out of reach behind one link.
Tabs pick all rows, those locked in, those in S-Tier, A-Tier or B-Tier if the vote ended now, or
those in none. The title and donation button retain the exact amount. A positive lock-in amount gets
a donation button only below full funding. Keep four buttons in ascending amount order, filling
empty slots with usual amounts (including between lock-in and full funding), or smaller round
amounts for small asks. If B-Tier, A-Tier, S-Tier, lock-in and full funding would need five buttons,
omit the full-funding button and retain the form's funding limit. Full funding remains distinct from
tier membership; an uncertified partial amount never gets a lock-in label.

Lock-in tests compare every single donation, including full coverage, on 1,500 small generated
rounds; another 300 rounds verify the returned amounts for both red and green proposals. They also
cover off-grid threats missed by $10 steps, work-budget exhaustion, cancellation and the stored
96-proposal round. In that stored snapshot, proposal 15 is already protected and proposal 81 is
certified after a $1,380 donation. These are fixture results, not current live round quotes.

Lock-in timings, Dec 2, 2026, same machine under other load (single thread, every green row in turn;
the browser splits them over its workers). Results are identical before and after.

| Lock-in, every green row             | 60 initiatives (16 rows) | 96 initiatives (21 rows) |
| ------------------------------------ | -----------------------: | -----------------------: |
| Before the coverage and entry probes |         5.5 s, max 2.4 s |        21.5 s, max 4.2 s |
| After                                |         4.2 s, max 0.9 s |        20.1 s, max 3.3 s |

Most of the time is the bisection over $10 self-donations: about 14 certified checks per row. A
check that proves a lock walks every interval, so a single row stays a few hundred milliseconds to a
few seconds: too long for the page's own thread, hence the workers.

## Reproduce validation

```sh
node node_modules/vitest/vitest.mjs run shared/vote/threat-formula.test.ts shared/vote/threat.test.ts shared/vote/lock-in.test.ts
deno run scripts/threat-formula/bench.ts 60 exact
deno run scripts/threat-formula/bench.ts 96 scan
deno run scripts/threat-formula/bench.ts 96 exhaustive
deno run scripts/threat-formula/bench.ts 96 row 81
deno run scripts/threat-formula/bench.ts 96 typed 81
deno run scripts/threat-formula/bench.ts 96 jumps 81
deno run scripts/threat-formula/bench.ts 96 jumps-async 81
deno run scripts/threat-formula/bench.ts 96 slices
deno run scripts/threat-formula/bench.ts 96 async
```

Tests compare every subject with independent exhaustive production tallies on 5,000 tiny integer
rounds and 2,000 rounds with $10-grid donations and non-grid asks/weights, covering S-Tier, A-Tier
and B-Tier. They also enumerate every amount in certificates from 1,000 rounds, checking both
presence and absence, and check off-grid self-donations on 250 generated rounds. There are explicit
regressions for manifest ties, very large integers, cancellation, API parity, a green rival whose
only threat is $130 (the old scan returns null), and separated danger ranges whose true minimum is
$190 (the old scan returns $210).

Button regressions also compare every returned number with exhaustive enumeration. Seed 119 at
$1,000 units previously produced no suggestion and now produces a verified $2,000 suggestion. Seed
212 previously skipped the $2,000 improvement button and only offered the later $5,000 button; both
now appear. These validate the candidate checks, not general minimality of the outer search.

The benchmark fixture is the existing 101-voter round, both in full (96 initiatives) and its
existing 60-initiative cut. `exhaustive` deliberately checks every positive $10 amount below every
eligible rival's ask using `chainTally`, without entry-window or interval pruning. It is an optional
slow verification, not part of the ordinary test run.

## Measured results

Dec 2, 2026, Deno 2.9.8 / V8 15.0, Linux x86_64. Each measurement starts a fresh process; module
imports are outside the timer. All-row figures are medians of three sequential runs; interaction
figures are individual cold runs. These are local measurements, not worst-case bounds. Raw summaries
are in `benchmarks.json`.

| Calculation                                         | 60 initiatives | 96 initiatives |
| --------------------------------------------------- | -------------: | -------------: |
| Previous default sampled scan                       |        1.849 s |        2.953 s |
| Exact formulas, every green row                     |        0.165 s |        0.247 s |
| Exact formulas, one subject                         |        0.084 s |        0.093 s |
| Typed $1,000.123456 donation                        |        0.080 s |        0.090 s |
| Suggestion search before replacing candidate checks |        1.550 s |        6.293 s |
| Suggestion search with exact candidate checks       |        0.626 s |        0.809 s |
| Suggestions with asynchronous yielding              |        0.657 s |        1.593 s |
| All rows with asynchronous yielding                 |        0.218 s |        0.348 s |
| Largest individual generator step observed          |        5.05 ms |        9.75 ms |

The subject is index 13 in the 60-initiative cut and index 81 in the full fixture; these are
internal research indices, never donor-facing rival identities. Peak process RSS across the three
all-row runs fell from about 92 to 67 MiB (60 initiatives) and from 123 to 68 MiB (96). This
includes the Deno runtime.

Replacing the buttons' repeated sampled checks with cached exact calculations reduced the
96-initiative suggestion time from 6.293 to 0.809 seconds. The outer search over $1,000 donation
amounts is still heuristic; every green-number evaluation within it now uses the formulas.

Independent exhaustive enumeration checked every grid amount for both fixtures, across more than 1.6
million modified tallies. All resulting values, including nulls, match. The results are retained in
`exhaustive.json` and checked by the normal tests. The slow enumeration ran alongside some other
validation, so its elapsed times are not used in the performance comparison.

The key performance change is proving the same membership under both possible winners at near ties.
Before adding that proof, this implementation required over 15,000 singleton calculations on each
fixture. The final implementation needs fewer than 100. Exactness still has a worst case
proportional to the number of permitted grid donations; no timeout substitutes an approximate value
for a proof.
