import { Trophy } from "lucide-react";
import Bar from "~/components/ui/Bar";
import { Check } from "lucide-react";
import {
  calloutLabel,
  calloutText,
  OnBallotMark,
  voteFor,
  voteStanding,
} from "~/components/board/VoteMark";
import FundingStatus from "~/components/board/FundingStatus";
import MissingChip from "~/components/board/MissingChip";
import { type Tier, tierName } from "@shared/vote/ballot";
import { capSetsFloor, voteFloorPct, voteFloorUsd, type VoteSettings } from "@shared/vote";
import Money from "~/components/ui/Money";
import type { Summary } from "~/lib/api-types";
import { pctText, usd } from "~/lib/format";

export default function FundingHead(
  {
    summary,
    goal,
    pct,
    funded,
    vote: voteSettings,
    onBallot = false,
    returning = false,
    award,
  }: {
    summary: Summary;
    goal: number;
    pct: number;
    funded: boolean;
    /** Where it stands for TheDAO's vote, while the display is on (approved initiatives). */
    vote?: VoteSettings;
    /** It is on the production round's ballot: the page says so instead of how to qualify. */
    onBallot?: boolean;
    /** The vote is over and gave it nothing: its donations are being returned. */
    returning?: boolean;
    /** The closed vote chose it, in this tier, and TheDAO pays this much (dollars) to reach
     * its goal: the gold on the bar. `missing`: a cancelled pledge left it short, so it is
     * not funded. `extra` (admins): in its Safe above the goal, to go back to TheDAO. */
    award?: { tier: Tier; usd: number; missing?: number; paid?: boolean; extra?: number };
  },
) {
  const fromVote = award && award.usd > 0 ? award.usd : 0;
  const missing = award?.missing ?? 0;
  const extra = award?.extra && award.extra >= 1
    ? (
      <p className="m-0 mt-2.5 text-[12.5px] text-white/80">
        <b className="text-white">
          <Money value={award.extra} />
        </b>{" "}
        extra in the Safe, belongs to TheDAO
      </p>
    )
    : null;
  // Past the deadline to qualify, one not on the ballot is Open for funding: no vote words.
  const vote = returning ? undefined : voteFor(voteSettings, onBallot);
  const standing = vote ? voteStanding(summary.total, goal, vote, onBallot) : null;
  const split = (
    <div className="mt-2.5 flex flex-wrap gap-[26px] text-[13px] text-muted">
      {(funded || fromVote > 0) && (
        <span>
          <b className="text-white">
            {/* The vote's share counts: what was raised with it, of the goal. */}
            <Money value={summary.total + fromVote} />
          </b>{" "}
          raised of {usd(goal)}
        </span>
      )}
      {fromVote > 0 && (
        <span>
          <b className="text-vote">
            <Money value={fromVote} />
          </b>{" "}
          {award?.paid ? "paid by TheDAO" : "from TheDAO"}
        </span>
      )}
      <span>
        <b className="text-white">
          <Money value={summary.pledged} />
        </b>{" "}
        pledged by backers
      </span>
      <span>
        <b className="text-white">
          <Money value={summary.donated} />
        </b>{" "}
        donated on-chain
      </span>
      {summary.paidOut > 0 && (
        <span>
          <b className="text-white">
            <Money value={summary.paidOut} />
          </b>{" "}
          already paid to the team
        </span>
      )}
      {!funded && !fromVote && !missing && (
        <span className="inline-flex flex-wrap items-center gap-x-2.5">
          <span>
            <b className="text-white">{pctText(pct)}</b> of goal
          </span>
          {standing && (
            // The board's callout words, beside the % they are about.
            <span
              className={`inline-flex items-center gap-1 font-semibold ${
                standing.kind === "ballot" ? "text-[#a7e3a5]" : "text-white"
              }`}
            >
              {standing.kind === "ballot" && <OnBallotMark />}
              {standing.kind === "eligible" && (
                <Check className="size-3.5 text-dao-green" strokeWidth={3} aria-hidden="true" />
              )}
              <span aria-hidden="true">{calloutLabel(standing)}</span>
              <span className="sr-only">{calloutText(standing)}</span>
            </span>
          )}
        </span>
      )}
    </div>
  );
  if (award && missing > 0) {
    // Chosen by the vote, but a cancelled pledge left it short: nothing gold but the share.
    return (
      <div className="panel mt-2 px-6" data-missing="">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="font-inter-tight text-[26px] font-light">
            <b className="font-bold">
              <Money value={summary.total + fromVote} />
            </b>{" "}
            <span className="text-muted">of {usd(goal)}</span>
          </div>
          <MissingChip missing={missing} />
        </div>
        <Bar
          pct={pct}
          big
          votePct={goal > 0 ? (fromVote / goal) * 100 : 0}
          label={`Not funded: ${usd(missing)} missing`}
        />
        {split}
        <p className="m-0 mt-2.5 text-[12.5px] text-muted">
          TheDAO's badge holders voted it into{" "}
          {tierName(award.tier)}, but a pledge was cancelled. It is funded once the missing{" "}
          {usd(missing)} is raised.
        </p>
        {extra}
      </div>
    );
  }
  if (award && fromVote > 0) {
    // Funded by TheDAO's vote: what was raised, then the vote's share in gold.
    const voteShare = `${usd(Math.round(fromVote))} from TheDAO`;
    return (
      <div className="panel mt-2 border-vote/40 px-6" data-awarded="">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="font-inter-tight text-[26px] font-light">
            <b className="font-bold">
              <Money value={summary.total + fromVote} />
            </b>{" "}
            <span className="text-muted">funded of {usd(goal)}</span>
          </div>
          <FundingStatus tier={award.tier} byVote />
        </div>
        <Bar
          pct={pct}
          big
          votePct={goal > 0 ? (fromVote / goal) * 100 : 0}
          title={voteShare}
          label={`Fully funded: ${pctText(pct)} raised, ${voteShare}`}
        />
        {split}
        <p className="m-0 mt-2.5 text-[12.5px] text-muted">
          Funded! TheDAO's badge holders voted it into {tierName(award.tier)}.
        </p>
        {extra}
      </div>
    );
  }
  if (funded) {
    return (
      <>
        <div className="mb-2.5 rounded-[10px] border border-[rgba(92,183,90,.5)] bg-gradient-to-r from-[rgba(92,183,90,.25)] to-[rgba(0,255,136,.12)] px-[18px] py-3.5 font-inter-tight text-[16px] font-semibold text-dao-green">
          <Trophy className="mr-2 inline size-[18px] align-[-3px]" />Funded! This initiative reached
          its goal.
        </div>
        {split}
        {extra}
      </>
    );
  }
  return (
    <div className="panel mt-2 px-6">
      <div className="font-inter-tight text-[26px] font-light">
        <b className="font-bold">
          <Money value={summary.total} />
        </b>{" "}
        <span className="text-muted">of {usd(goal)}</span>
      </div>
      <Bar pct={pct} big tick={standing ? voteFloorPct(goal, vote!) : undefined} />
      {split}
      {returning && (
        <p className="m-0 mt-2.5 text-[12.5px] leading-[1.6] text-white/[.78]">
          The vote is over and did not fund this initiative. It no longer takes donations or
          pledges.
        </p>
      )}
      {standing && (
        // Once, where people read: what it takes to qualify and for what.
        <p className="m-0 mt-2.5 text-[12.5px] text-muted">
          {onBallot
            ? "On the ballot for TheDAO's vote: voters can place it in a tier."
            : capSetsFloor(goal, vote!)
            // A large goal: the floor is the goal less what TheDAO distributes at most.
            ? `This initiative qualifies for TheDAO's vote at ${
              usd(voteFloorUsd(goal, vote!))
            }: TheDAO distributes at most ${usd(vote!.capUsd)} to one initiative.`
            : `An initiative qualifies for TheDAO's vote at ${vote!.floorPct}% of its goal.`}
        </p>
      )}
    </div>
  );
}
