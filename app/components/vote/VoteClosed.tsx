import { useRound, useVoteBase } from "~/lib/vote-round";
import { useEffect, useMemo, useRef, useState } from "react";
import BallotArrows, { type ArrowFrom } from "~/components/vote/BallotArrows";
import { hexToBytes } from "viem";
import { Button, LinkButton, SMALL_BUTTON } from "~/components/ui/Button";
import { Link } from "react-router";
import { cn } from "~/lib/utils";
import FinalTiers, { AvatarRing, CardHeader, dollars } from "~/components/vote/FinalTiers";
import { ballotSegments, SegmentRing } from "~/components/vote/BallotMeter";
import DaoBallot, { daoResult } from "~/components/vote/DaoBallot";
import { poolName } from "~/components/vote/pool";
import type { BallotItem } from "~/components/vote/TierBallot";
import { useVoteBallots } from "~/hooks/use-vote";
import { askOf, servedAsks } from "~/lib/vote-results";
import { errorMessage } from "~/lib/api";
import { decodeBallot, encodeBallot, type Tier, TIERS } from "../../../shared/vote/ballot";
import { type VoteManifest } from "../../../shared/vote/manifest";
import NewCount from "./NewCount";
import ShareSplit, { type Split, SplitRing } from "./ShareSplit";

function Header(
  { kicker, title = "Voting has closed", children }: {
    kicker: string;
    title?: string;
    children?: React.ReactNode;
  },
) {
  return (
    <header className="pt-4 text-center">
      <p className="kicker m-0">{kicker}</p>
      <h1 className="mt-3 font-inter-tight text-[clamp(28px,5vw,40px)] font-bold leading-[1.1] tracking-[-.03em] text-white">
        {title}
      </h1>
      {children && (
        <p className="mx-auto mt-3 max-w-[540px] font-inter-tight text-[16px] leading-snug text-white/70">
          {children}
        </p>
      )}
    </header>
  );
}

/** "TheDAO vote · Badge #12" or "Test vote · Badge #12". */
export const badgeKicker = (n: number, round: VoteManifest) =>
  `${round.kind === "real" ? "Vote" : "Test vote"} · Badge #${n}`;

const NOTHING: Partial<Record<string, Tier>> = {};

const SeeResult = () => {
  const voteBase = useVoteBase();
  return (
    <div className="flex justify-center">
      <LinkButton variant="primary" to={voteBase}>See the result</LinkButton>
    </div>
  );
};

/** After the close, in place of the welcome page and the ballot: says the vote is
 * over and, for the badge's owner, shows the ballot they sent (read from the chain,
 * so it shows on any device). `n` is null for a code nobody claimed.
 *
 * During the vote (`live`), the same page is where a sent ballot lands: the ballot that
 * counts, next to what the settled tiers funded so far, with a way back to editing. */
export default function VoteClosed(
  {
    n,
    titles,
    closeText,
    saved = NOTHING,
    settled,
    round: providedRound,
    sent: sentHere,
    items,
    paid,
    shareUsd,
    poolUsd,
    avatar,
    live,
    roundBox,
    withdrawn,
  }: {
    n: number | null;
    /** Initiatives an admin withdrew from the vote: marked on this badge's ballot. */
    withdrawn?: ReadonlySet<string>;
    /** The round (a dev mock's fictional one, or the real one). */
    round?: VoteManifest;
    /** The ballot the badge sent, when known without the chain (a dev mock). */
    sent?: Partial<Record<string, Tier>>;
    /** What each tier settled on (the quiet ending), with each award in USD, when known. */
    settled?: {
      tier: Tier;
      funded: string[];
      awards: Record<string, number>;
      gaps?: Record<string, number>;
    }[];
    /** The pool, USD (the result's total is said against it). */
    poolUsd?: number;
    /** This badge's avatar (the account's, or the badge's own), for its card's header. */
    avatar?: React.ReactNode;
    /** This browser's tiers for the badge: shown when they are what was sent, since
     * the chain's ranks can't tell an empty A from an empty S. */
    saved?: Partial<Record<string, Tier>>;
    titles: ReadonlyMap<string, string>;
    closeText: React.ReactNode;
    /** The round's initiatives with their cards (categories), for the tier table. */
    items?: BallotItem[];
    /** USD this badge paid for each initiative it helped fund. */
    paid?: ReadonlyMap<string, number>;
    /** This badge's equal share of the pool, USD. */
    shareUsd?: number;
    /** During the vote: the ballot that counts (`sent`), the way back to editing it,
     * where the round is, and the live tally: what the open tiers would fund if they
     * settled now (tier and USD by initiative), shown with the settled ones as the live
     * result. */
    /** Where the round is, over the two cards: during the vote and after it. */
    roundBox?: React.ReactNode;
    live?: {
      onEdit: () => void;
      /** How many initiatives are new since this ballot was sent: a sky "3 new unplaced"
       * after the count of placed ones. */
      fresh?: number;
      /** The chain's asks (micro-USD, manifest order), for the ring; absent while they're
       * being worked out, when the ring shows what the badge allocated instead. */
      asks?: string[];
      tally?: {
        tiers: Partial<Record<string, Tier>>;
        awards: Record<string, number>;
        /** USD this badge would pay for each, if the open tiers settled now. */
        paid?: Record<string, number>;
      };
    };
  },
) {
  const activeRound = useRound();
  const round = providedRound ?? activeRound;
  const voteBase = useVoteBase();
  // Read recorded ballots when no accepted ballot was supplied; always display decoded ranks.
  const ballots = useVoteBallots(false, !sentHere);
  const sent = useMemo(() => {
    if (sentHere) return decodeBallot(encodeBallot(round.slugs, sentHere), round.slugs);
    if (n === null || !ballots.data) return undefined;
    const b = ballots.data.ballots.find((x) => x.tokenId === String(n));
    if (!b) return null;
    return decodeBallot(hexToBytes(b.ballot), round.slugs);
  }, [ballots.data, n, saved, sentHere, round]);

  // What the vote funds: the settled tiers, and during the vote what the open ones would
  // if they settled now (the live tally).
  const tally = live?.tally;
  /** The result table's name, for its card, its table and the arrows between them. */
  const resultLabel = live ? "The live result" : "TheDAO's result";
  const result = daoResult(settled, tally);
  const { funded, provisional } = result;
  const gaps = new Map(settled?.flatMap((t) => Object.entries(t.gaps ?? {})));
  // An arrow between a winner on this ballot and the same initiative in the result, while
  // either chip is hovered or focused, or after a tap (until a tap elsewhere). It points
  // away from the chip picked: ballot → result, or result → ballot.
  const tables = useRef<HTMLDivElement>(null);
  const crossing = new Set(sent ? Object.keys(sent).filter((slug) => funded.has(slug)) : []);
  type Pick = { slug: string; from: ArrowFrom };
  const [hovered, setHovered] = useState<Pick>();
  const [pinned, setPinned] = useState<Pick>();
  const active = hovered ?? pinned;
  useEffect(() => {
    if (!pinned) return;
    const away = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.("[data-final-chip]")) setPinned(undefined);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [pinned]);
  const link = (from: ArrowFrom) => ({
    linked: crossing,
    active: active?.slug,
    onHover: (slug: string | undefined) => setHovered(slug ? { slug, from } : undefined),
    onTap: (slug: string) =>
      setPinned((p) => (p?.slug === slug && p.from === from ? undefined : { slug, from })),
  });

  if (n === null) {
    return (
      <div className="space-y-6">
        <Header kicker={round.kind === "real" ? "TheDAO vote" : "Test vote · Demo on Sepolia"}>
          The vote ended {closeText}.
        </Header>
        <SeeResult />
      </div>
    );
  }

  const all = items ?? round.slugs.map((slug) => ({ slug, title: titles.get(slug) ?? slug }));

  // Each card's header: an avatar in a ring of what went to what was funded.
  const allocated = [...(paid ?? new Map<string, number>()).values()].reduce((a, b) => a + b, 0);
  const sentSomething = Boolean(sent && Object.keys(sent).length);
  // During the vote, the ring is the editor's: what the ballot asks for (the chain's
  // asks), full at the total ask of all non-withdrawn initiatives; gold what the settled
  // tiers funded, pale gold what they hold unfunded, green the open tiers.
  const asks = servedAsks(round, live?.asks);
  const askFor = (slug: string) => withdrawn?.has(slug) ? 0 : askOf(round, asks, slug) ?? 0;
  const settledTier = new Map(settled?.map((t) => [t.tier, t]) ?? []);
  const askRing = live && asks && sent
    ? (() => {
      let fundedAsk = 0, waitingAsk = 0, asked = 0;
      for (const [slug, t] of Object.entries(sent)) {
        if (!t) continue;
        const s = settledTier.get(t);
        asked += askFor(slug);
        if (s?.funded.includes(slug)) fundedAsk += askFor(slug);
        else if (s) waitingAsk += askFor(slug);
      }
      return {
        asked,
        target: round.slugs.reduce((sum, slug) => sum + askFor(slug), 0),
        fundedAsk,
        waitingAsk,
      };
    })()
    : undefined;
  // Where this badge's share goes: paid in the settled tiers, what the open ones would
  // pay, and the rest back to TheDAO. The header then only counts what was placed.
  const settledTiers = TIERS.filter((t) => settledTier.has(t));
  const wouldPay = Object.values(tally?.paid ?? {}).reduce((a, b) => a + b, 0);
  const openTiers = live ? TIERS.filter((t) => !settledTier.has(t)) : [];
  const mySplit: Split | null = sentSomething && shareUsd
    ? {
      whose: "share",
      total: shareUsd,
      // Registration is open until S-Tier settles: until then the share is an estimate.
      estimate: Boolean(live) && settledTiers.length === 0,
      paid: allocated,
      wouldPay: live ? wouldPay : 0,
      settled: settledTiers,
      open: openTiers,
    }
    : null;
  const split = mySplit && <ShareSplit split={mySplit} />;
  const placed = (
    <>
      {Object.keys(sent ?? {}).length} initiatives placed
      {live && (
        // On a line of its own, under the count.
        <NewCount n={live.fresh ?? 0} words className="mt-1 flex w-fit" />
      )}
    </>
  );
  const mineHeader = (
    <CardHeader
      avatar={mySplit
        ? (
          // The same split as the box under it, each part with its popup.
          <SplitRing split={mySplit}>{avatar}</SplitRing>
        )
        : askRing
        ? (
          // The editor's ring, with its popups.
          <SegmentRing
            segments={ballotSegments({
              ...askRing,
              anySettled: Boolean(settled?.length),
            })}
            label="What your ballot asks for"
            max={askRing.target}
            now={Math.min(askRing.asked, askRing.target)}
            valueText={`${dollars(askRing.asked)} of ${dollars(askRing.target)}.`}
          >
            {avatar}
          </SegmentRing>
        )
        : (
          <AvatarRing
            frac={shareUsd ? allocated / shareUsd : 0}
            label="What your badge allocated of its share"
          >
            {avatar}
          </AvatarRing>
        )}
      title="Your ballot"
      line={!sentSomething
        ? "No ballot from this badge"
        : split
        ? placed
        : allocated > 0
        ? `${dollars(allocated)}${shareUsd ? ` of your ${dollars(shareUsd)} share` : " allocated"}`
        : live
        ? (
          <>
            {Object.keys(sent ?? {}).length} initiatives placed
            {
              // On a line of its own, under the count.
            }
            <NewCount n={live.fresh ?? 0} words className="mt-1 flex w-fit" />
          </>
        )
        : "Nothing on it was funded"}
      action={live && (
        // During the vote the ballot is the one to change: its own button.
        <Button sm variant="primary" className="flex-none" onClick={live.onEdit}>
          Edit my ballot
        </Button>
      )}
    />
  );
  // The vote's result as the same table: each tier with what it funded and each award.
  // During the vote, the live result: the settled tiers and the live tally together.
  // Always beside the ballot, even before anything would be funded.
  const resultCard = (
    <DaoBallot
      items={all}
      result={result}
      poolUsd={poolUsd}
      poolLabel={poolUsd ? poolName(round, poolUsd, dollars) : undefined}
      live={Boolean(live)}
      label={resultLabel}
      // Green on its ring: what the live tally would give the initiatives on this ballot.
      mine={live && sent ? new Set(Object.keys(sent).filter((slug) => sent[slug])) : undefined}
      settling={live ? TIERS.find((t) => !settled?.some((x) => x.tier === t)) : undefined}
      // The same box as the ballot's, for the pool, and the same ring.
      split={{ settled: settledTiers, open: openTiers }}
      action={
        // The tables are the result already; the board shows each initiative with its
        // funding bar and its page.


          <Link
            to={voteBase}
            className={cn(SMALL_BUTTON, "flex-none no-underline hover:no-underline")}
          >
            See them on the board →
          </Link>

      }
      table={{
        ...link("result"),
        gaps,
        // Gold only for what this badge also ranked.
        highlight: new Set(Object.keys(sent ?? {})),
      }}
    />
  );

  let ballot: React.ReactNode;
  if (ballots.isPending && !sentHere) {
    ballot = <p className="text-white/60">Loading your ballot…</p>;
  } else if (ballots.isError && !sentHere) {
    ballot = (
      <>
        <p>We couldn't load your ballot right now. {errorMessage(ballots.error)}</p>
        <Button className="mt-4" onClick={() => ballots.refetch()}>Try again</Button>
      </>
    );
  } else if (!sent || Object.keys(sent).length === 0) {
    ballot = <p>This badge didn't send a ballot before voting closed.</p>;
  } else {
    // The settled tier table: what this badge put where, and what it paid for each.
    // What it paid in the settled tiers, and (green) what it would pay in the open ones.
    const amounts = new Map([...(paid ?? []), ...Object.entries(tally?.paid ?? {})]);
    ballot = (
      <FinalTiers
        label="Your ballot"
        items={all}
        tiers={sent}
        funded={funded}
        amounts={amounts}
        amountWord="your share paid"
        liveAmountWord="your share would pay"
        showZero
        gaps={gaps}
        provisional={provisional}
        withdrawn={withdrawn}
        {...link("ballot")}
      />
    );
  }

  return (
    <div className="space-y-6">
      {live
        ? (
          <Header kicker={badgeKicker(n, round)} title="Your ballot and results">
            It counts. You can change it until each tier settles; next to it, the live result: what
            the vote would fund if it ended now.
          </Header>
        )
        : (
          // The same page as during the vote, its last state: the vote is over.
          <Header
            kicker={`${badgeKicker(n, round)} · Voting has closed`}
            title="Your ballot and results"
          >
            The vote ended {closeText}. Here is your ballot next to TheDAO's result.
          </Header>
        )}
      {
        // As wide as the two cards below.
        roundBox && <div>{roundBox}</div>
      }
      {
        /* One grid for both cards: each card spans four rows (header, S-Tier, A-Tier,
          B-Tier) as a subgrid, so each row is as tall as the taller of the two. */
      }
      <div
        ref={tables}
        className="relative grid grid-cols-1 gap-x-6 gap-y-6 sm:grid-cols-2"
      >
        <div className="card row-span-4 grid min-w-0 grid-cols-1 grid-rows-subgrid gap-y-2 text-[15px] leading-relaxed text-white/80">
          <div className="flex min-w-0 flex-col">
            {mineHeader}
            {split}
          </div>
          {ballot}
        </div>
        <div className="card row-span-4 grid min-w-0 grid-cols-1 grid-rows-subgrid gap-y-2 text-[15px] leading-relaxed text-white/80">
          {resultCard}
        </div>
        <BallotArrows
          root={tables}
          slug={active?.slug}
          from={active?.from}
          resultLabel={resultLabel}
          live={Boolean(active && provisional.has(active.slug))}
        />
      </div>
    </div>
  );
}
