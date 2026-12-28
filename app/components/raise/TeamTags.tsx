import type { BudgetTag } from "@shared/raise-body";
import { videoUrl } from "@shared/videos";
import { cn } from "~/lib/utils";

/** The teams or projects a budget line names, each with its logo when it has one. */
export default function TeamTags({ tags, className }: { tags: BudgetTag[]; className?: string }) {
  if (!tags.length) return null;
  return (
    <ul
      className={cn(
        // In columns, in line with the text of the bullets over it.
        "m-0 grid list-none grid-cols-4 gap-x-3 gap-y-2.5 p-0 pl-6 max-[600px]:grid-cols-2",
        className,
      )}
    >
      {tags.map(({ name, logoCid }) => (
        <li
          key={name}
          className="flex min-w-0 items-center gap-2 text-[14px] leading-[1.3] text-white"
        >
          {logoCid && (
            <img
              src={videoUrl(logoCid)}
              alt=""
              width={20}
              height={20}
              loading="lazy"
              className="size-5 flex-none rounded-full object-cover"
            />
          )}
          {name}
        </li>
      ))}
    </ul>
  );
}
