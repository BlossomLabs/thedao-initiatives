import { cn } from "~/lib/utils";
import { dollars } from "~/components/vote/FinalTiers";
import { type Segment, SegmentRing } from "~/components/vote/BallotMeter";
import { type Tier, tierName } from "../../../shared/vote/ballot";

/** "S-Tier", "S-Tier and A-Tier", "S-Tier, A-Tier and B-Tier". */
export const tierList = (ts: readonly Tier[]) => {
  const names = ts.map(tierName);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
};

/** Where money goes on the "your ballot" page: a badge's share, or TheDAO's pool. Gold
 * what the settled tiers paid, green what the open tiers would pay if they settled now,
 * white the rest, back to TheDAO (nothing a ballot left unranked gets its share). During
 * the vote it can still change; once B-Tier settles it's final. */
export type Split = {
  /** A badge's share, or the pool. */
  whose: "share" | "pool";
  /** The share or the pool, USD. */
  total: number;
  /** The pool as the page names it ("$1,000,000 pool", "400 ETH pool (about $913K)"). */
  poolLabel?: string;
  /** The share is an estimate (registration is open until S-Tier settles). */
  estimate?: boolean;
  /** USD paid (a share) or awarded (the pool) in the settled tiers. */
  paid: number;
  /** USD the open tiers would pay if they settled now. */
  wouldPay: number;
  /** The settled tiers, in order. */
  settled: readonly Tier[];
  /** The tiers still open, in order: none once the vote is over. */
  open: readonly Tier[];
};

/** The split's parts, in ring order: only those that apply now. */
export function splitParts(s: Split) {
  const live = s.open.length > 0;
  const back = Math.max(0, s.total - s.paid - (live ? s.wouldPay : 0));
  const share = s.whose === "share";
  return [
    ...(s.settled.length
      ? [{
        key: "paid",
        title: share ? "Paid" : "Settled",
        usd: s.paid,
        dot: "bg-vote",
        stroke: "stroke-vote",
        tone: "text-vote",
        note: `${tierList(s.settled)}, settled`,
        text: share
          ? "What your share paid in the settled tiers, for good."
          : "What the settled tiers awarded, for good.",
      }]
      : []),
    ...(live
      ? [{
        key: "would",
        title: "Would pay",
        usd: s.wouldPay,
        dot: "bg-dao-green",
        stroke: "stroke-dao-green",
        tone: "text-dao-green",
        note: tierList(s.open),
        text: `What ${
          share ? "your share" : "the pool"
        } would pay in the open tiers if they settled now. It can still change.`,
      }]
      : []),
    {
      key: "back",
      title: "Back to TheDAO",
      usd: back,
      dot: "bg-white/85",
      stroke: "stroke-white/85",
      tone: "text-white",
      note: live ? "when B-Tier settles" : "when B-Tier settled",
      text: share
        ? live
          ? "What your share wouldn't spend if the vote ended now. Nothing you left unranked gets it."
          : "What your share didn't spend. Nothing you left unranked got it."
        : live
        ? "What the pool wouldn't spend if the vote ended now."
        : "What the pool didn't spend.",
    },
  ];
}

/** The ring's segments: the parts end to end from the top, full at the total. */
export function splitSegments(s: Split): Segment[] {
  let at = 0;
  return splitParts(s).flatMap((p) => {
    const from = at;
    at += s.total > 0 ? p.usd / s.total : 0;
    return at > from
      ? [{
        key: p.key,
        from,
        to: Math.min(1, at),
        className: p.stroke,
        swatch: p.dot,
        title: p.title,
        amount: p.usd,
        text: p.text,
      }]
      : [];
  });
}

const caption = (s: Split) =>
  `${
    s.whose === "share"
      ? `Your ${s.estimate ? "about " : ""}${dollars(s.total)} share`
      : `The ${s.poolLabel ?? `${dollars(s.total)} pool`}`
  }${s.open.length ? ", if the vote ended now" : ""}`;

/** The avatar ringed by the split, each part with its popup. */
export function SplitRing({ split, children }: { split: Split; children: React.ReactNode }) {
  const spent = split.paid + (split.open.length ? split.wouldPay : 0);
  return (
    <SegmentRing
      segments={splitSegments(split)}
      label={split.whose === "share" ? "Your share" : "The pool"}
      max={split.total}
      now={Math.min(spent, split.total)}
      valueText={`${caption(split)}: ${dollars(spent)} spent.`}
    >
      {children}
    </SegmentRing>
  );
}

/** Under a card's header: the split's parts, named, beside the ring that draws them. The
 * same box on the ballot's card and TheDAO's. */
export default function ShareSplit({ split }: { split: Split }) {
  const parts = splitParts(split);
  return (
    <section
      aria-label={split.whose === "share" ? "Where your share goes" : "Where the pool goes"}
      data-share-split={split.whose}
      // At the foot of the header row, level with the box beside it.
      className="mb-2 mt-auto space-y-2.5 rounded-xl border border-white/10 bg-white/[.04] px-4 py-3.5"
    >
      <p className="m-0 font-inter-tight text-[13px] text-white/75 tnum">{caption(split)}</p>
      <dl
        className="m-0 grid gap-3"
        style={{ gridTemplateColumns: `repeat(${parts.length}, minmax(0, 1fr))` }}
      >
        {parts.map((p) => (
          <div key={p.key} data-share-part={p.key} className="min-w-0">
            <dt className="flex items-center gap-1.5 text-[11.5px] uppercase leading-tight tracking-[.08em] text-white/60 max-sm:normal-case max-sm:tracking-normal">
              <span aria-hidden="true" className={cn("size-2 flex-none rounded-full", p.dot)} />
              {p.title}
            </dt>
            <dd className="m-0">
              <span
                className={cn(
                  "block font-inter-tight text-[16px] font-semibold leading-snug tnum",
                  p.tone,
                )}
              >
                {dollars(p.usd)}
              </span>
              <span className="block text-[11.5px] leading-snug text-white/60">{p.note}</span>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
