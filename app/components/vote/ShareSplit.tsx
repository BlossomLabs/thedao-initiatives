import { cn } from "~/lib/utils";
import { dollars } from "~/components/vote/FinalTiers";
import { type Tier, tierName } from "../../../shared/vote/ballot";

/** "S-Tier", "S-Tier and A-Tier", "S-Tier, A-Tier and B-Tier". */
export const tierList = (ts: readonly Tier[]) => {
  const names = ts.map(tierName);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
};

/** A bar's part: drawn at least a sliver wide when it holds anything, so $300 of $25,000
 * still shows. */
const Part = ({ usd, share, className }: { usd: number; share: number; className: string }) =>
  usd > 0
    ? (
      <span
        className={cn("h-full min-w-1 rounded-[2px]", className)}
        style={{ flexGrow: share > 0 ? usd / share : 0, flexBasis: 0 }}
      />
    )
    : null;

/** On the "your ballot" page, under its header: where this badge's share goes. Gold what
 * the settled tiers paid, green what the open tiers would pay if they settled now, white
 * what goes back to TheDAO (nothing it left unranked gets its share). During the vote it
 * can still change; once B-Tier settles it's final. */
export default function ShareSplit(
  { share, shareFinal, paid, wouldPay, settled, open }: {
    /** This badge's equal share of the pool, USD. */
    share: number;
    /** False while registration is open: the share is an estimate. */
    shareFinal: boolean;
    /** USD this badge paid in the settled tiers. */
    paid: number;
    /** USD it would pay in the open tiers if they settled now. */
    wouldPay: number;
    /** The settled tiers, in order. */
    settled: readonly Tier[];
    /** The tiers still open, in order: none once the vote is over. */
    open: readonly Tier[];
  },
) {
  const live = open.length > 0;
  const back = Math.max(0, share - paid - wouldPay);
  const parts = [
    ...(settled.length
      ? [{
        key: "paid",
        dot: "bg-vote",
        title: "Paid",
        usd: paid,
        tone: "text-vote",
        note: `${tierList(settled)}, settled`,
      }]
      : []),
    ...(live
      ? [{
        key: "would",
        dot: "bg-dao-green",
        title: "Would pay",
        usd: wouldPay,
        tone: "text-dao-green",
        note: tierList(open),
      }]
      : []),
    {
      key: "back",
      dot: "bg-white/85",
      title: "Back to TheDAO",
      usd: back,
      tone: "text-white",
      note: live ? "when B-Tier settles" : "when B-Tier settled",
    },
  ];
  const summary = parts.map((p) => `${p.title}: ${dollars(p.usd)}`).join(", ");
  return (
    <section
      aria-label="Where your share goes"
      data-share-split=""
      className="mb-2 space-y-2.5 rounded-xl border border-white/10 bg-white/[.04] px-4 py-3.5"
    >
      <p className="m-0 font-inter-tight text-[13px] text-white/75 tnum">
        Your {shareFinal ? "" : "about "}
        {dollars(share)} share{live ? ", if the vote ended now" : ""}
      </p>
      <div
        role="img"
        aria-label={`${dollars(share)}: ${summary}.`}
        className="flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-white/10"
      >
        <Part usd={paid} share={share} className="bg-vote" />
        <Part usd={live ? wouldPay : 0} share={share} className="bg-dao-green" />
        <Part usd={back} share={share} className="bg-white/85" />
      </div>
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
