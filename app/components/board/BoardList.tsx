import { useState } from "react";
import type { Tier } from "@shared/vote/ballot";
import { Users } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useRowMotion } from "~/components/board/Shuffle";
import { TypeBadge } from "~/components/ui/Badge";
import BackerLogo from "~/components/ui/BackerLogo";
import { voteSegments } from "~/components/ui/Bar";
import CardTitle from "~/components/board/CardTitle";
import CardLabel, { cardLabel } from "~/components/board/CardLabel";
import WatchlistButton from "~/components/board/WatchlistButton";
import FundingStatus from "~/components/board/FundingStatus";
import MissingChip from "~/components/board/MissingChip";
import { WithdrawnChip } from "~/components/board/VoteTierChip";
import { whatIf, WhatIfCallout, whatIfText, whatIfTick } from "~/components/vote/NextTier";
import type { NextTierEntry } from "~/hooks/use-vote";
import RatingChip, { RatingForm } from "~/components/ratings/RatingChip";
import Reveal from "~/components/ui/Reveal";
import { fundedOrVoted, type Ratings } from "~/lib/board-view";
import type { Card } from "~/lib/api-types";
import { pctText, plural, usd, usdShort } from "~/lib/format";
import { dollars } from "~/lib/vote-results";
import { usePrefetchInitiative } from "~/hooks/use-initiative";
import { cn } from "~/lib/utils";
import { voteFloorPct, type VoteSettings } from "@shared/vote";
import {
  calloutText,
  useVoteReveal,
  VoteCallout,
  voteStanding,
  VoteTick,
} from "~/components/board/VoteMark";
import { initiativePath } from "@shared/initiative-path";
import { useLiveRaise } from "~/hooks/use-live-raise";
import { RaiseBar, RaiseRowMoney, RaiseRowProgress } from "~/components/raise/RaiseOnBoard";

type Watch = { has: (id: string) => boolean; toggle: (id: string) => void };

/**
 * The list's columns, shared by the header and every row (subgrid), so each
 * column lines up down the list: bookmark · type · title · (admins) rating · funded · backers
 * (the pledgers' logos, or the count when nobody pledged) ·
 * raised of goal. Each row carries its own funding bar, inset under the title
 * (not a divider: rounded, inside the content column, the real divider below
 * it). Compact (the list under 720px wide, as on phones, or in a narrow
 * window): bookmark | title, type and label, raised and the backers, then the bar with its %
 * at the end. The rows follow the list's own width (a container query), not
 * the window's.
 */
const COLUMNS =
  "grid grid-cols-[2rem_4.25rem_minmax(0,1fr)_4rem_7rem_11rem] gap-x-4 @max-[720px]/list:grid-cols-1";
/** With the admin ratings, once the list is 880px wide: a Rating column after the
 * title. Narrower, the column would squeeze the titles to a word a line, so
 * the star goes at the end of the title line instead (compact rows: after the amount). */
const RATED_COLUMNS =
  `${COLUMNS} @min-[880px]/list:grid-cols-[2rem_4.25rem_minmax(0,1fr)_6rem_4rem_7rem_11rem]`;
/** The vote results' list: no Funded column, since each bar's what-if tick and callout
 * carry it. The same widths otherwise, with and without the Rating column. */
const VOTE_COLUMNS =
  "grid grid-cols-[2rem_4.25rem_minmax(0,1fr)_7rem_11rem] gap-x-4 @max-[720px]/list:grid-cols-1";
const VOTE_RATED_COLUMNS =
  `${VOTE_COLUMNS} @min-[880px]/list:grid-cols-[2rem_4.25rem_minmax(0,1fr)_6rem_7rem_11rem]`;
const ROW =
  "col-span-full grid grid-cols-subgrid items-center px-4 @max-[720px]/list:grid-cols-[auto_minmax(0,1fr)_auto] @max-[720px]/list:gap-x-3";
const NUM = "text-right tnum whitespace-nowrap";
/** The row's own funding bar: 3px, rounded, a faint track and the funded part in green. */
function FundingBar(
  { pct, tick, whatIf, votePct, votePendingPct, className, children, title }: {
    pct: number;
    /** On hover over the bar (what its gold is). */
    title?: string;
    tick?: number;
    /** The tick marks where the vote results' next tier is reached, not the floor. */
    whatIf?: boolean;
    /** The vote's share, drawn after the raised part (gold). */
    votePct?: number;
    /** The part of it a settling tier would add (lighter gold). */
    votePendingPct?: number;
    className?: string;
    /** The vote callout, over the mark. */
    children?: React.ReactNode;
  },
) {
  const seg = voteSegments(pct, votePct, votePendingPct);
  return (
    <span className={cn("relative block", className)} aria-hidden="true" title={title}>
      <span
        data-funding-track
        className="relative block h-[3px] overflow-hidden rounded-full bg-white/[.08]"
      >
        {pct > 0 && (
          <i
            data-funding-fill
            className="absolute inset-y-0 left-0 min-w-[3px] rounded-full bg-gradient-to-r from-dao-green to-dao-bright shadow-bar"
            style={{ width: `${Math.min(100, pct)}%` }}
          />
        )}
        {seg?.settled && (
          <i
            data-vote-fill
            className="absolute inset-y-0 min-w-[3px] rounded-full bg-vote shadow-bar"
            style={seg.settled}
          />
        )}
        {seg?.pending && (
          <i
            data-vote-pending
            className="absolute inset-y-0 min-w-[3px] rounded-full bg-vote/45"
            style={seg.pending}
          />
        )}
      </span>
      {tick !== undefined && <VoteTick at={tick} reached={pct >= tick} whatIf={whatIf} />}
      {children}
    </span>
  );
}

function Row(
  {
    card,
    label,
    watch,
    vote,
    aiScore,
    ratings,
    canRate = false,
    votePct,
    votePendingPct,
    voteTier,
    final,
    next,
    lead,
    titles,
    voteResults = false,
    withdrawn = false,
  }: {
    card: Card;
    /** An admin withdrew it from the vote running now: marked so, in place of its %. */
    withdrawn?: boolean;
    /** On the vote results page: no Funded cell, the tier after the title. */
    voteResults?: boolean;
    next?: NextTierEntry;
    /** S-Tier's lead, micro-USD. */
    lead?: string;
    titles?: ReadonlyMap<string, string>;
    final?: number;
    votePct?: number;
    votePendingPct?: number;
    voteTier?: Tier;
    label: ReturnType<typeof cardLabel>;
    aiScore?: number;
    watch?: Watch;
    /** Public rating chip after the title. */
    ratings?: Ratings;
    canRate?: boolean;
    vote?: VoteSettings;
  },
) {
  const { initiative: r, summary, pct, backers, logos } = card;
  // A raise: its own bar and words, and nothing of the vote or the ratings.
  const isRaise = r.type === "raise";
  const raise = useLiveRaise(card.raise, summary.total);
  // What the closed vote gave it (the board's own rows; the vote's result page has `final`).
  const fromVote = final === undefined && card.voteAward ? dollars(card.voteAward.micro) : 0;
  // A cancelled pledge left it short: not funded, so none of the gold.
  const missing = card.voteAward?.missing ?? 0;
  const gold = fromVote > 0 && !missing;
  // The amount counts the vote's share; the bar's gold names it on hover (and to
  // screen readers, with the amount).
  const voteShare = fromVote > 0 ? `${usd(Math.round(fromVote))} from TheDAO` : undefined;
  // With the vote display on, the % turns green at the vote floor, where the tick is.
  // Past the deadline to qualify (the server's "closed", or this clock), no vote mark.
  const standing = vote?.show && card.vote !== "closed" && !isRaise
    ? voteStanding(summary.total, r.goalUsd, vote, card.vote === "ballot")
    : null;
  // The Backers column: every pledger's logo (up to four), then "+N" for the rest.
  const more = backers - logos.length;
  const pctOn = standing ? standing.kind !== "near" : pct >= 1;
  const full = fundedOrVoted(card, votePct, voteTier);
  const votedFull = (votePct ?? 0) > 0 && full;
  const pctShown = raise
    ? <RaiseRowProgress raise={raise} total={summary.total} />
    : withdrawn
    ? <WithdrawnChip />
    : missing
    ? <MissingChip missing={missing} stacked />
    : full
    ? <FundingStatus tier={voteTier} byVote={votedFull} />
    : (
      <>
        {pctText(pct)}
        <span className="sr-only">funded</span>
      </>
    );
  // The vote results' what-if: S-Tier's lead, or the gap to the next tier (to B-Tier for
  // one the vote didn't fund), as a tick on the bar and its callout.
  // Once the vote has ended, neither.
  const w = whatIf({ tier: voteTier, next, lead });
  const wBar = final === undefined ? w : null;
  const wTick = whatIfTick(wBar, summary.total, r.goalUsd);
  // While the vote runs, the row's tier sits after its title (there is no Funded column);
  // after it, the section names the tier.
  const status = voteResults && withdrawn
    ? <WithdrawnChip />
    : voteResults && final === undefined && (voteTier || full)
    ? <FundingStatus tier={voteTier} byVote={votedFull || Boolean(voteTier)} />
    : null;
  const tick = vote ? voteFloorPct(r.goalUsd, vote) : 0;
  // Hovering or tapping the row shows its vote callout under the bar.
  const reveal = useVoteReveal(Boolean(standing) || Boolean(wBar));
  // Rows come and go with the filters: a fade, and a glide when others move.
  const rowMotion = useRowMotion();
  const prefetch = usePrefetchInitiative(r.slug);
  const [rating, setRating] = useState(false);
  // Small and overlapping, so four fit the column (smaller still on the compact
  // line). Without a logo, the silhouette.
  const logoStack = (small = false) => (
    <>
      {logos.map((l, i) => (
        <span
          key={i}
          className={cn("relative flex first:ml-0 hover:z-10", small ? "-ml-1" : "-ml-1.5")}
        >
          <BackerLogo
            tip
            logoUrl={l.logoUrl}
            company={l.company}
            url={l.url}
            className={cn(
              "p-0.5 ring-2 ring-panel",
              small ? "size-[18px] [&>svg]:size-2.5" : "size-6 [&>svg]:size-3",
            )}
          />
        </span>
      ))}
      {more > 0 && <span className="ml-1.5 text-white/50" aria-hidden="true">+{more}</span>}
    </>
  );
  const chip = ratings && !isRaise && (
    <RatingChip
      canRate={canRate}
      summary={ratings[r.id]}
      open={rating}
      onToggle={() => setRating((o) => !o)}
      controls={`rate-${r.id}`}
    />
  );
  return (
    <motion.li
      {...rowMotion}
      {...reveal.handlers}
      className={cn(
        ROW,
        // Open, the row stacks above the rows after it, so the callout is never under them.
        reveal.open && "relative z-10",
        "gap-y-1.5 border-b border-white/[.07] pb-2.5 pt-2 last:border-b-0 @max-[720px]/list:gap-y-1 @max-[720px]/list:py-2.5",
        // Awarded by TheDAO vote: a faint gold row; on hover its tier chip shines.
        gold && "group/award bg-vote/[.07]",
      )}
      data-awarded={gold || undefined}
    >
      <span className="-ml-1.5 @max-[720px]/list:row-span-3 @max-[720px]/list:self-start">
        {watch && (
          <WatchlistButton
            on={watch.has(r.id)}
            onToggle={() => watch.toggle(r.id)}
            title={r.title}
          />
        )}
      </span>
      {final === undefined
        ? <TypeBadge type={r.type} inline className="justify-self-start @max-[720px]/list:hidden" />
        : <span />}
      <div className="flex min-w-0 items-center gap-2.5 @max-[720px]/list:col-start-2 @max-[720px]/list:row-start-1">
        {/* The same title as the cards: the primary category's icon names them all. */}
        <CardTitle
          title={r.title}
          href={initiativePath(r)}
          categories={r.categories}
          onPrefetch={prefetch}
          className="min-w-0 pr-0 text-[14px] leading-[1.3]"
          awarded={gold}
        />
        {label.map((k) => (
          <CardLabel
            key={k}
            kind={k}
            aiScore={aiScore}
            className="flex-none @max-[720px]/list:hidden"
          />
        ))}
        {status}
        {w && <span className="sr-only">{whatIfText(w, titles, final !== undefined)}</span>}
        {ratings && (
          // 720 to 880px: at the end of the title line (no room for the column).
          <span className="-mr-1 ml-auto hidden flex-none @min-[720px]/list:block @min-[880px]/list:hidden">
            {chip}
          </span>
        )}
      </div>
      {ratings && (
        // The Rating column (from 880px; narrower, at the end of the title line).
        <span className="-ml-1 hidden justify-self-start @min-[880px]/list:block">{chip}</span>
      )}
      {!voteResults && (
        <span
          className={cn(
            NUM,
            "text-[12.5px] font-medium @max-[720px]/list:hidden",
            pctOn || full ? "text-dao-green" : "text-white/40",
          )}
        >
          {pctShown}
          <span className="sr-only">
            {standing && `. ${calloutText(standing)}`}
          </span>
        </span>
      )}
      {/* Desktop: the Backers column, the pledgers' logos when there are any. */}
      <span className={cn(NUM, "text-[12.5px] text-white/60 @max-[720px]/list:hidden")}>
        {logos.length > 0
          ? (
            <span className="flex items-center justify-end">
              {logoStack()}
              <span className="sr-only">{plural(backers, "backer")}</span>
            </span>
          )
          : backers > 0
          ? (
            <>
              {backers}
              <span className="sr-only">{backers === 1 ? " backer" : " backers"}</span>
            </>
          )
          : (
            <>
              <span className="text-white/25" aria-hidden="true">–</span>
              <span className="sr-only">No backers yet</span>
            </>
          )}
      </span>
      {
        /* Desktop: the Raised cell. Phones: chips, amount and backers under the title;
          wrap between items on narrow screens so they cannot push the row wider. */
      }
      <div className="contents @max-[720px]/list:col-span-2 @max-[720px]/list:col-start-2 @max-[720px]/list:row-start-2 @max-[720px]/list:flex @max-[720px]/list:flex-wrap @max-[720px]/list:items-center @max-[720px]/list:gap-x-2 @max-[720px]/list:gap-y-1">
        {final === undefined && (
          <TypeBadge
            type={r.type}
            inline
            className="hidden flex-none px-2 py-[2px] text-[10px] @max-[720px]/list:inline-flex"
          />
        )}
        {label.map((k) => (
          <CardLabel
            key={k}
            kind={k}
            aiScore={aiScore}
            className="hidden flex-none px-2 py-[2px] text-[10px] @max-[720px]/list:inline-flex"
          />
        ))}
        <span
          className={cn(
            NUM,
            "text-[12.5px] text-white/50 @max-[720px]/list:ml-1 @max-[720px]/list:text-left @max-[720px]/list:text-[12px]",
            // A raise's line wraps under its type on phones, so it starts at the same edge.
            raise && "@max-[720px]/list:ml-0",
          )}
        >
          {raise ? <RaiseRowMoney raise={raise} total={summary.total} /> : (
            <>
              <span className="@max-[720px]/list:hidden">
                {/* The final amount is short everywhere ("$279k"), as on the cards. */}
                <b className="font-medium text-white/90">
                  {final === undefined ? usd(summary.total + fromVote) : usdShort(final)}
                </b>
                {final !== undefined && missing > 0 && (
                  <span className="small dim block whitespace-nowrap">
                    not funded, {usdShort(missing)} missing
                  </span>
                )}
                {/* The amount, then the goal under it; funded with the vote, "funded" beside it. */}
                {final === undefined &&
                  (gold ? " funded" : (
                    <span className="block text-[11.5px]">
                      {" "}
                      of {usd(r.goalUsd)}
                    </span>
                  ))}
                {fromVote > 0 && (
                  // Where it came from: raised in green, the vote's in gold.
                  <span data-split className="block text-[11.5px]">
                    (<span className="text-dao-green">{usdShort(summary.total)} raised</span> +{" "}
                    <span className="text-vote">{usdShort(fromVote)} TheDAO</span>)
                  </span>
                )}
              </span>
              {/* Phones: the short form. */}
              <span className="hidden @max-[720px]/list:inline" aria-hidden="true">
                <b className="font-medium text-white/90">
                  {usdShort(final ?? summary.total + fromVote)}
                </b>
                {final !== undefined && missing > 0 &&
                  ` · not funded, ${usdShort(missing)} missing`}
                {final === undefined && (gold ? " funded" : <>{" "}of {usdShort(r.goalUsd)}</>)}
                {fromVote > 0 && (
                  <>
                    {" "}(<span className="text-dao-green">{usdShort(summary.total)} raised</span> +
                    {" "}
                    <span className="text-vote">{usdShort(fromVote)} TheDAO</span>)
                  </>
                )}
              </span>
            </>
          )}
          {backers > 0 && <span className="sr-only">, {plural(backers, "backer")}</span>}
        </span>
        {ratings && (
          // Compact: after the amount.
          <span className="-ml-1 hidden flex-none @max-[720px]/list:inline-flex">{chip}</span>
        )}
        {backers > 0 && (
          // Compact: the backers last, the pledgers' logos and +N for the rest, or just how
          // many when nobody pledged (screen readers have it with the amount).
          <span
            className="hidden flex-none items-center text-[12px] @max-[720px]/list:flex"
            aria-hidden="true"
          >
            {logos.length > 0
              ? logoStack(true)
              : (
                <span className="flex items-center gap-1 text-white/50 tnum">
                  <Users className="size-3" />
                  {backers}
                </span>
              )}
          </span>
        )}
      </div>
      {
        /* On phones every bar reserves the same 5rem status slot, sized for the Funded chip;
          the vote results' bars have none (their tier is after the title, the rest in the
          callout). */
      }
      <div
        className={cn(
          "col-start-3 flex min-w-0 items-center gap-2.5 @max-[720px]/list:col-span-2 @max-[720px]/list:col-start-2 @max-[720px]/list:row-start-3",
          !voteResults &&
            "@max-[720px]/list:grid @max-[720px]/list:grid-cols-[minmax(0,1fr)_5rem]",
        )}
      >
        {raise
          ? <RaiseBar raise={raise} total={summary.total} className="min-w-0 flex-1" />
          : wBar
          ? (
            <FundingBar
              pct={pct}
              tick={wTick}
              whatIf
              votePct={votePct}
              votePendingPct={votePendingPct}
              className="flex-1"
            >
              {reveal.open && <WhatIfCallout w={wBar} at={wTick} side="bottom" titles={titles} />}
            </FundingBar>
          )
          : vote?.show && standing
          ? (
            <FundingBar
              pct={pct}
              tick={tick}
              votePct={votePct}
              votePendingPct={votePendingPct}
              className="flex-1"
            >
              {reveal.open && <VoteCallout state={standing} at={tick} side="bottom" />}
            </FundingBar>
          )
          : (
            <FundingBar
              pct={pct}
              votePct={votePct}
              votePendingPct={votePendingPct}
              title={voteShare}
              className="flex-1"
            />
          )}
        {!voteResults && (
          <span
            className={cn(
              NUM,
              "hidden text-[12.5px] font-semibold @max-[720px]/list:flex @max-[720px]/list:items-center @max-[720px]/list:justify-end",
              pctOn || full ? "text-dao-green" : "text-white/40",
            )}
          >
            {pctShown}
          </span>
        )}
      </div>
      {ratings && canRate && !isRaise && (
        // Under the row, from the title column on (the full row on phones).
        <Reveal
          show={rating}
          id={`rate-${r.id}`}
          className="col-start-3 col-end-[-1] @max-[720px]/list:col-span-2 @max-[720px]/list:col-start-2"
        >
          <div className="pb-1 pt-2">
            <RatingForm
              initiativeId={r.id}
              summary={ratings[r.id]}
              onClose={() => setRating(false)}
            />
          </div>
        </Reveal>
      )}
    </motion.li>
  );
}

/** Compact rows: every initiative at a glance, the numbers in aligned columns. */
export default function BoardList(
  {
    cards,
    aiTop = [],
    aiScores,
    featured,
    watch,
    vote,
    ratings,
    canRate = false,
    votePct,
    votePendingPct,
    voteTiers,
    finals,
    unfunded,
    next,
    lead,
    titles,
    withdrawn,
  }: {
    cards: Card[];
    /** Slugs an admin withdrew from the vote running now: each row marked so. */
    withdrawn?: ReadonlySet<string>;
    /** S-Tier's lead (micro-USD), by initiative id. */
    lead?: ReadonlyMap<string, string>;
    /** The vote's gap to each initiative's next tier, by initiative id (live while it is
     * open, frozen at each settlement once closed). */
    next?: ReadonlyMap<string, NextTierEntry>;
    /** Slug → title, for the names in the gap's hover. */
    titles?: ReadonlyMap<string, string>;
    /** The closed vote's final amounts by initiative id: shown alone, no goal, no type. */
    finals?: ReadonlyMap<string, number>;
    /** The closed vote's "Not funded" section: its rows show what they raised on their
     * own, so the last column says Raised, not Final. */
    unfunded?: boolean;
    /** The vote results: each initiative's vote share, % of its goal, by initiative id. */
    votePct?: ReadonlyMap<string, number>;
    /** The part of it the settling tier would add if it settled now. */
    votePendingPct?: ReadonlyMap<string, number>;
    voteTiers?: ReadonlyMap<string, Tier>;
    /** Initiatives the AI search put first. */
    aiTop?: string[];
    aiScores?: ReadonlyMap<string, number>;
    /** Pinned by the team. */
    featured?: Set<string>;
    watch?: Watch;
    /** The vote floor on each bar, while the display is on. */
    vote?: VoteSettings;
    /** Each row's public rating chip. */
    ratings?: Ratings;
    canRate?: boolean;
  },
) {
  // The vote results page (the open vote's gaps and leads, or the closed vote's finals):
  // the bars' what-ifs carry what the Funded column said, so it goes.
  const voteResults = Boolean(next || lead || finals);
  const columns = voteResults
    ? (ratings ? VOTE_RATED_COLUMNS : VOTE_COLUMNS)
    : (ratings ? RATED_COLUMNS : COLUMNS);
  return (
    // No overflow clip: the last row's vote callout hangs below the panel.
    <div className="@container/list rounded-2xl border border-white/10 bg-white/[.04]">
      <div className={columns}>
        <div
          className={cn(
            ROW,
            "border-b border-white/10 py-1.5 font-inter-tight text-[10.5px] font-medium uppercase tracking-[.1em] text-muted @max-[720px]/list:hidden",
          )}
          aria-hidden="true"
        >
          <span />
          {/* The closed vote's rows show no type, and their amount is the final one. */}
          <span>{finals ? "" : "Type"}</span>
          <span>Initiative</span>
          {ratings && <span className="hidden @min-[880px]/list:block">Rating</span>}
          {/* A raise is never funded, so a list with one names what every row did: raise. */}
          {!voteResults && (
            <span className="text-right">
              {cards.some((c) => c.initiative.type === "raise") ? "Raised" : "Funded"}
            </span>
          )}
          <span className="text-right">Backers</span>
          {/* The board's amount counts what the vote gave too, so not only what was raised. */}
          <span className="text-right">
            {finals && !unfunded ? "Final" : voteResults ? "Raised" : "Amount"}
          </span>
        </div>
        <ul className="col-span-full m-0 grid list-none grid-cols-subgrid p-0">
          <AnimatePresence>
            {cards.map((c) => (
              <Row
                key={c.initiative.id}
                card={c}
                aiScore={aiScores?.get(c.initiative.id)}
                label={cardLabel({
                  aiTop: aiTop.includes(c.initiative.id),
                  featured: featured?.has(c.initiative.id),
                  approvedAt: c.initiative.approvedAt,
                })}
                watch={watch}
                vote={vote}
                ratings={ratings}
                canRate={canRate}
                votePct={votePct?.get(c.initiative.id)}
                votePendingPct={votePendingPct?.get(c.initiative.id)}
                voteTier={voteTiers?.get(c.initiative.id)}
                final={finals?.get(c.initiative.id)}
                next={next?.get(c.initiative.id)}
                lead={lead?.get(c.initiative.id)}
                titles={titles}
                withdrawn={withdrawn?.has(c.initiative.slug)}
                voteResults={voteResults}
              />
            ))}
          </AnimatePresence>
        </ul>
      </div>
    </div>
  );
}
