import { videoSources } from "../../../shared/videos";
import type { Video } from "../../../shared/videos";
import { cn } from "~/lib/utils";

/** A video in one or more formats, with the browser's own controls. Only its poster loads
 * until it is played; without a poster, its first frame. */
export default function VideoPlayer(
  { videos, poster, label, className }: {
    videos: readonly Video[];
    poster?: string;
    label: string;
    className?: string;
  },
) {
  const sources = videoSources(videos);
  if (!sources.length) return null;
  return (
    <video
      // A <video> keeps its first sources: other ones are another player.
      key={sources.map((s) => s.src).join(" ")}
      controls
      playsInline
      preload={poster ? "none" : "metadata"}
      poster={poster}
      aria-label={label}
      className={cn(
        "block aspect-video w-full rounded-2xl border border-white/[.09] bg-black/40",
        className,
      )}
    >
      {sources.map(({ src, type, phone }, i) => (
        <source key={i} src={src} type={type} media={phone && "(max-width: 767.98px)"} />
      ))}
    </video>
  );
}
