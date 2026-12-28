import { Suspense, useState } from "react";
import type { Tier } from "@shared/vote/ballot";
import BackerLogo from "~/components/ui/BackerLogo";
import { ArrowRight } from "lucide-react";
import { TypeBadge } from "~/components/ui/Badge";
import { fundedOrVoted } from "~/lib/board-view";
import CardTitle from "./CardTitle";
import WatchlistButton from "~/components/board/WatchlistButton";
import FundingStatus from "~/components/board/FundingStatus";
import MissingChip from "~/components/board/MissingChip";
import { WithdrawnChip } from "~/components/board/VoteTierChip";
import { whatIf, WhatIfCallout, WhatIfFigure, whatIfTick } from "~/components/vote/NextTier";
import type { NextTierEntry } from "~/hooks/use-vote";
import CardLabel, { cardLabel } from "~/components/board/CardLabel";
import Bar from "~/components/ui/Bar";
import {
  calloutText,
  useVoteReveal,
  VoteCallout,
  voteCallout,
  voteFor,
  voteStanding,
} from "~/components/board/VoteMark";
import { voteFloorPct, type VoteSettings } from "@shared/vote";
import Money from "~/components/ui/Money";
import { Button, LinkButton } from "~/components/ui/Button";
import { DonateStandIn, DonateWidget, preloadDonate } from "~/components/donate/LazyDonate";
import Reveal from "~/components/ui/Reveal";
import InitiativeVideo from "~/components/ui/InitiativeVideo";
import type { Card } from "~/lib/api-types";
import { pctText, plural, usd, usdShort } from "~/lib/format";
import { dollars } from "~/lib/vote-results";
import { usePrefetchInitiative } from "~/hooks/use-initiative";
import { cn } from "~/lib/utils";
import RatingChip, { RatingForm } from "~/components/ratings/RatingChip";
import type { RatingSummary } from "@shared/ratings";
import { initiativePath } from "@shared/initiative-path";
import { takesMoney } from "@shared/raise";
import { useLiveRaise } from "~/hooks/use-live-raise";
import PledgeRequestLink from "~/components/initiative/PledgeRequestLink";
import { RaiseBar, RaiseCardMoney } from "~/components/raise/RaiseOnBoard";

/**
 * Figma card: 16px radius, 24px padding, white/5 fill, white/10 border; Inter
 * Tight 16px medium title, 13px/1.6 white/55 summary, then a bottom block
 * pinned to the card's end (6px bar, 13px numbers, then one row: 38px buttons
 * on the left, "Pledged by" 40px chips on the right). Cards in a row share a
 * height, so the block sits at the same level across the row. "N backers" is
 * pledgers and donors together; the chips are the pledgers alone, as `logos` lists them.
 */
export { DonateStandIn };

/** The action line's width from which "Pledged by" fits beside 1, 2, 3 or 4 stacked logos
 * (the buttons, the caption and the stack). Below it the caption is read out only. */
const CAPTION_ROOM = [
  "@[377px]/actions:not-sr-only @[377px]/actions:mr-2",
  "@[401px]/actions:not-sr-only @[401px]/actions:mr-2",
  "@[425px]/actions:not-sr-only @[425px]/actions:mr-2",
  "@[449px]/actions:not-sr-only @[449px]/actions:mr-2",
];

export default function InitiativeCard({
  card,
  tokensOk,
  aiTop,
  aiScore,
  featured,
  onDonated,
  style,
  watch,
  rating,
  vote: voteSettings,
  votePct,
  votePendingPct,
  voteTier,
  final,
  next,
  lead,
  titles,
  withdrawn = false,
}: {
  card: Card;
  /** An admin withdrew it from the vote running now: marked so, in place of its %. */
  withdrawn?: boolean;
  /** S-Tier's lead, micro-USD. */
  lead?: string;
  /** The open vote's gap to this initiative's next tier, drawn in place of the %. */
  next?: NextTierEntry;
  /** Slug → title, for the names in the gap's hover. */
  titles?: ReadonlyMap<string, string>;
  /** The closed vote's final amount: shown alone, with no goal and no type. */
  final?: number;
  /** The vote results: this initiative's vote share, % of its goal (gold on the bar). */
  votePct?: number;
  /** The part of it the settling tier would add if it settled now (lighter gold). */
  votePendingPct?: number;
  voteTier?: Tier;
  /** The vote floor on the bar, while the display is on. */
  vote?: VoteSettings;
  /** Watchlist state in this browser; omitted = no button. */
  watch?: { on: boolean; toggle: () => void };
  /** Public rating; canRate separately controls reviewing (omitted = no chip). */
  rating?: { summary?: RatingSummary; canRate?: boolean };
  tokensOk: boolean;
  aiTop?: boolean;
  aiScore?: number;
  /** Pinned by the team at the top (see featuredIds): shows the Featured label. */
  featured?: boolean;
  onDonated?: () => void;
  style?: React.CSSProperties;
}) {
  const { initiative: r, summary, pct, backers, logos, funded, donationsEnabled } = card;
  // A raise: its own bar and words, a Pledge button, and nothing of the vote or the ratings.
  const isRaise = r.type === "raise";
  const raise = useLiveRaise(card.raise, summary.total);
  const raiseOpen = Boolean(raise && takesMoney(raise.state));
  // What the closed vote gave it (the board's own cards; the vote's result page has `final`).
  const fromVote = final === undefined && card.voteAward ? dollars(card.voteAward.micro) : 0;
  // A cancelled pledge left it short: not funded, so none of the gold.
  const missing = card.voteAward?.missing ?? 0;
  const gold = fromVote > 0 && !missing;
  // The amount counts the vote's share; the bar's gold names it on hover (and to
  // screen readers, with the amount).
  const voteShare = fromVote > 0 ? `${usd(Math.round(fromVote))} from TheDAO` : undefined;
  // On TheDAO's ballot (the board's own word for it), so the mark says so.
  const onBallot = card.vote === "ballot";
  // Past the deadline to qualify, one not on the ballot is Open for funding: no vote mark.
  // The server's word ("closed") counts too, whatever this browser's clock says.
  const vote = isRaise || card.vote === "closed" ? undefined : voteFor(voteSettings, onBallot);
  const standing = vote ? voteStanding(summary.total, r.goalUsd, vote, onBallot) : null;
  // One panel under the actions at a time: Donate, or (admins) the rating form.
  const [panel, setPanel] = useState<"donate" | "rate" | null>(null);
  const toggle = (p: "donate" | "rate") => setPanel((o) => o === p ? null : p);
  const prefetch = usePrefetchInitiative(r.slug);
  // A result card shows only its final amount, so that is what reads as nothing raised.
  const zero = final === undefined ? !summary.total : !final;
  // With the vote display on, the % turns green at the vote floor, where the tick is.
  const pctOn = standing ? standing.kind !== "near" : !zero;
  // The vote results' what-if: S-Tier's lead, or the gap to the next tier (to B-Tier for
  // one the vote didn't fund). Its tick and callout sit on the bar; the figure stays in
  // the amount row. Once the vote has ended, only the figure stays: no tick, no callout.
  const w = whatIf({ tier: voteTier, next, lead });
  const wBar = final === undefined ? w : null;
  const wTick = whatIfTick(wBar, summary.total, r.goalUsd);
  const tick = vote ? voteFloorPct(r.goalUsd, vote) : 0;
  // Near the floor or past it: always shown. Otherwise the card shows it on hover or tap.
  const callout = voteCallout(summary.total, r.goalUsd, vote, onBallot);
  const reveal = useVoteReveal(Boolean(wBar) || (Boolean(vote?.show) && !callout));
  const shown = callout ?? (reveal.open ? standing : null);
  // The top edge: AI pick or New, then the Featured pin.
  const label = cardLabel({ aiTop, featured, approvedAt: r.approvedAt });
  const canDonate = tokensOk && donationsEnabled && (!raise || raiseOpen);
  // A donation under way when the raise closes keeps its panel, for no new one.
  const [started, setStarted] = useState(false);
  const donating = canDonate || (isRaise && started);
  const details = (
    <LinkButton
      variant="ghost"
      sm
      to={initiativePath(r)}
      prefetch="intent"
      onMouseEnter={prefetch}
      onFocus={prefetch}
    >
      Details <ArrowRight className="size-3.5" />
    </LinkButton>
  );
  return (
    <div
      {...reveal.handlers}
      style={style}
      className={cn(
        "card card-hover flex flex-col",
        aiTop &&
          "border-[rgba(92,183,90,.5)] shadow-[0_0_0_1px_rgba(92,183,90,.25),0_14px_30px_rgba(0,0,0,.35)]",
        // Awarded by TheDAO vote: a thin gold frame, kept on hover, where its gold shines.
        gold &&
          "group/award border-vote/60 shadow-[0_0_0_1px_rgba(233,185,73,.18),0_14px_30px_rgba(0,0,0,.35)] hover:border-vote/60",
      )}
      data-initiative-id={r.id}
      data-awarded={gold || undefined}
    >
      {gold && (
        <span
          aria-hidden="true"
          className="award-sheen award-border pointer-events-none absolute -inset-px rounded-[inherit]"
        />
      )}
      {label.length > 0 && (
        <span className="absolute -top-2.5 left-3.5 flex items-center gap-1.5">
          {label.map((k) => <CardLabel key={k} kind={k} aiScore={aiScore} />)}
        </span>
      )}
      {r.videos && (
        // Over the title, edge to edge.
        <div className="-mx-6 -mt-6 mb-5">
          <InitiativeVideo
            r={r}
            className="rounded-b-none rounded-t-[15px] border-x-0 border-t-0"
          />
        </div>
      )}
      {/* Its own box, so the type badge and the bookmark stay by the title under a video. */}
      <div className="relative">
        {(final === undefined || watch) && (
          // Centred on the title's first line, the bookmark before the type badge, so the
          // action line has room for the pledgers.
          <span className="absolute right-0 top-2.5 flex -translate-y-1/2 items-center gap-1">
            {watch && (
              <WatchlistButton
                on={watch.on}
                onToggle={watch.toggle}
                title={r.title}
                className="size-7"
              />
            )}
            {final === undefined && <TypeBadge type={r.type} inline />}
          </span>
        )}
        <CardTitle
          title={r.title}
          href={initiativePath(r)}
          categories={r.categories}
          onPrefetch={prefetch}
          className={watch ? "pr-[100px]" : undefined}
          awarded={gold}
        />
      </div>
      <p className="mb-5 mt-2.5 line-clamp-3 min-h-[42px] text-[13px] leading-[1.6] text-white/55">
        {r.summary}
      </p>
      {raise
        ? (
          <>
            <RaiseBar raise={raise} total={summary.total} className="mt-auto" />
            <RaiseCardMoney raise={raise} total={summary.total} />
          </>
        )
        : (
          <>
            {wBar
              ? (
                <Bar
                  pct={pct}
                  votePct={votePct}
                  votePendingPct={votePendingPct}
                  tick={wTick}
                  whatIf
                  className="mt-auto"
                >
                  {reveal.open && <WhatIfCallout w={wBar} at={wTick} side="top" titles={titles} />}
                </Bar>
              )
              : standing
              ? (
                // Room above the bar for the callout.
                <div className={cn("mt-auto", callout && "pt-9")}>
                  <Bar
                    pct={pct}
                    votePct={votePct}
                    votePendingPct={votePendingPct}
                    tick={tick}
                    label={`${pctText(pct)} funded. ${calloutText(standing)}`}
                  >
                    {shown && <VoteCallout state={shown} at={tick} side="top" />}
                  </Bar>
                </div>
              )
              : (
                <Bar
                  pct={pct}
                  votePct={votePct}
                  votePendingPct={votePendingPct}
                  title={voteShare}
                  className="mt-auto"
                />
              )}
            <div
              className={cn(
                "mt-2 flex items-start justify-between gap-2.5 text-[13px]",
                zero ? "text-white/40" : "text-dao-green",
              )}
            >
              {/* One line; on a narrow card, funded with the vote, its parts wrap whole. */}
              <span className={fromVote > 0 ? "min-w-0" : "whitespace-nowrap"}>
                <b
                  className={cn(
                    "whitespace-nowrap font-inter-tight font-normal",
                    zero ? "text-white/40" : "text-white/90",
                  )}
                >
                  {final !== undefined
                    ? usdShort(final)
                    : <Money value={summary.total + fromVote} />}
                </b>
                {
                  /* The amount white (grey at zero), the goal quiet beside it. Funded with the
                vote, "funded", then where it came from: raised in green, the vote's in gold. */
                }
                {final === undefined && (
                  <span className="whitespace-nowrap text-white/40">
                    {gold ? " funded" : <>{" "}of {usd(r.goalUsd)}</>}
                  </span>
                )}
                {/* The spaces between the parts stay outside them, or the line can't break there. */}
                {fromVote > 0 && " "}
                {fromVote > 0 && (
                  <span data-split className="whitespace-nowrap text-white/40">
                    (<span className="text-dao-green">{usdShort(summary.total)} raised</span> +{" "}
                    <span className="text-vote">{usdShort(fromVote)} TheDAO</span>)
                  </span>
                )}
                {backers > 0 && " "}
                {backers > 0 && (
                  <span className="whitespace-nowrap text-[12px] text-white/30">
                    · {plural(backers, "backer")}
                  </span>
                )}
              </span>
              {withdrawn
                ? <WithdrawnChip />
                : missing
                ? <MissingChip missing={missing} stacked />
                : w && final !== undefined
                // After the vote the figure takes the place of the tier chip (the section names it).
                ? <WhatIfFigure w={w} />
                : w
                ? (
                  // During the vote its tier stays in sight beside the figure.
                  <span className="flex min-w-0 items-center gap-3">
                    {voteTier && <FundingStatus tier={voteTier} byVote />}
                    <WhatIfFigure w={w} />
                  </span>
                )
                : funded || fundedOrVoted(card, votePct, voteTier) ||
                    (final !== undefined && voteTier)
                ? (
                  <FundingStatus
                    tier={voteTier}
                    byVote={(votePct ?? 0) > 0 || final !== undefined}
                  />
                )
                : final !== undefined
                // Not funded and nothing computed for it yet: the final amount says it all.
                ? null
                : (
                  <span className="flex items-center gap-2">
                    <span
                      className={cn(
                        "text-[12px]",
                        pctOn ? "text-dao-green" : zero ? "text-white/25" : "text-white/45",
                      )}
                    >
                      {pctText(pct)}
                    </span>
                  </span>
                )}
            </div>
          </>
        )}
      <div className="@container/actions mt-4 flex flex-wrap items-center gap-2">
        {donating && (
          <Button
            variant="primary"
            sm
            onPointerEnter={preloadDonate}
            onFocus={preloadDonate}
            onClick={() => {
              preloadDonate();
              toggle("donate");
            }}
          >
            {panel === "donate" ? "Close" : "Donate"}
          </Button>
        )}
        {/* An open raise has Pledge in place of Details; its title is the link. */}
        {raiseOpen ? <PledgeRequestLink initiativeId={r.id} card otherwise={details} /> : details}
        {rating && !isRaise && (
          <RatingChip
            canRate={rating.canRate}
            summary={rating.summary}
            open={panel === "rate"}
            onToggle={() => toggle("rate")}
            controls={`rate-${r.id}`}
          />
        )}
        {logos.length > 0 && (
          // Right of the buttons; on a card too narrow for both, its own line, still right-aligned.
          // Two or more overlap, so they stay on the buttons' line.
          <div className="ml-auto flex items-center">
            {
              /* Small and on two lines beside the logos, only where the line has room for it
                 (wider for more logos); otherwise it is read out only. */
            }
            <span
              className={cn(
                "sr-only text-right font-inter-tight text-[9px] uppercase leading-[1.3] tracking-[.18em] text-white/40",
                CAPTION_ROOM[Math.min(logos.length, 4) - 1],
              )}
            >
              Pledged <br />by
            </span>
            {/* Without a logo the URL is empty, and BackerLogo draws the silhouette. */}
            {logos.map((l, i) => (
              <span
                key={i}
                data-backer-logo
                className={cn("relative flex hover:z-10", i > 0 && "-ml-4")}
              >
                <BackerLogo
                  tip
                  logoUrl={l.logoUrl}
                  company={l.company}
                  url={l.url}
                  // Stacked, each is ringed and solid (a silhouette too), so the one behind
                  // doesn't show through.
                  className={cn(logos.length > 1 && "ring-2 ring-panel", !l.logoUrl && "bg-panel")}
                />
              </span>
            ))}
          </div>
        )}
      </div>
      <Reveal show={donating && panel === "donate"}>
        <div className="mt-3.5 border-t border-edge pt-3.5">
          <Suspense fallback={<DonateStandIn />}>
            <DonateWidget
              initiativeId={r.id}
              slug={r.slug}
              safeAddress={r.safeAddress}
              onConfirmed={onDonated}
              onStarted={() => setStarted(true)}
              closed={isRaise && !canDonate}
            />
          </Suspense>
        </div>
      </Reveal>
      {rating?.canRate && !isRaise && (
        <Reveal show={panel === "rate"} id={`rate-${r.id}`}>
          <div className="mt-3.5 border-t border-edge pt-3.5">
            <RatingForm
              initiativeId={r.id}
              summary={rating.summary}
              onClose={() => setPanel(null)}
              card
            />
          </div>
        </Reveal>
      )}
    </div>
  );
}
