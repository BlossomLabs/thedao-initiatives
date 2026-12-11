import { cn } from "~/lib/utils";

/**
 * A backer's round logo, or the same-sized silhouette when none was uploaded.
 * Shared by the board card's "Pledged by" strip and the initiative's Pledges list.
 */
export default function BackerLogo(
  { tip, ...props }: {
    logoUrl: string;
    company: string;
    url?: string;
    className?: string;
    /** Name it on hover at once, in a label above it (stacked logos on the board), not
     * the browser's slow tooltip. */
    tip?: boolean;
  },
) {
  if (!tip) return <Logo {...props} title={props.company} />;
  return (
    <span className="group/logo relative flex">
      <Logo {...props} />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-full left-1/2 z-20 mb-1.5 -translate-x-1/2 whitespace-nowrap rounded-md border border-white/15 bg-panel px-2 py-1 text-[12px] leading-none text-white opacity-0 shadow-lg transition-opacity duration-100 group-hover/logo:opacity-100"
      >
        {props.company}
      </span>
    </span>
  );
}

function Logo(
  { logoUrl, company, url, className, title }: {
    logoUrl: string;
    company: string;
    url?: string;
    className?: string;
    title?: string;
  },
) {
  if (logoUrl) {
    const image = (
      <img
        src={logoUrl}
        alt={company}
        title={title}
        className={cn(
          "size-10 rounded-full border border-white/15 bg-white object-contain p-1.5",
          className,
        )}
      />
    );
    return url
      ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex flex-none rounded-full"
        >
          {image}
        </a>
      )
      : image;
  }
  return (
    <span
      title={title}
      className={cn(
        "flex size-10 items-center justify-center rounded-full border border-white/15 bg-white/[.06] text-white/40",
        className,
      )}
      aria-hidden="true"
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
      >
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21c0-4 4-6 8-6s8 2 8 6" />
      </svg>
    </span>
  );
}
