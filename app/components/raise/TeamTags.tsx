import type { BudgetTag } from "@shared/raise-body";
import { videoUrl } from "@shared/videos";
import { cn } from "~/lib/utils";

/** The teams or projects a budget line names, each with its logo when it has one. */
export default function TeamTags({ tags, className }: { tags: BudgetTag[]; className?: string }) {
  if (!tags.length) return null;
  return (
    <ul className={cn("m-0 flex list-none flex-wrap gap-1.5 p-0", className)}>
      {tags.map(({ name, logoCid }) => (
        <li
          key={name}
          className={cn(
            "inline-flex min-h-[30px] items-center gap-[7px] rounded-full bg-white/[.13] py-[3px] pr-[11px] text-[14px] text-white",
            logoCid ? "pl-1" : "pl-[11px]",
          )}
        >
          {logoCid && (
            <img
              src={videoUrl(logoCid)}
              alt=""
              width={22}
              height={22}
              loading="lazy"
              className="size-[22px] flex-none rounded-full object-cover"
            />
          )}
          {name}
        </li>
      ))}
    </ul>
  );
}
