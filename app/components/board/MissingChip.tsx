import { usd } from "~/lib/format";

/** In the funding-status slot: the vote chose it, and a cancelled pledge left it short.
 * `stacked`: on two lines, where the slot is narrow (the board's cards and rows). */
export default function MissingChip({ missing, stacked }: { missing: number; stacked?: boolean }) {
  return stacked
    ? (
      <span className="flex flex-none flex-col items-end whitespace-nowrap text-right text-[11.5px] leading-tight text-white/70">
        <span>Not funded</span>
        <span>{usd(missing)} missing</span>
      </span>
    )
    : (
      <span className="inline-flex flex-none whitespace-nowrap text-[12px] text-white/70">
        Not funded · {usd(missing)} missing
      </span>
    );
}
