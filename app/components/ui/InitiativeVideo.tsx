import type { Initiative } from "~/lib/api-types";
import { videoUrl } from "@shared/videos";
import VideoPlayer from "./VideoPlayer";

/** An initiative's videos in the player, with their thumbnail; nothing when it has none. */
export default function InitiativeVideo(
  { r, className }: {
    r: Pick<Initiative, "title"> & Partial<Pick<Initiative, "videos" | "videoThumbnail">>;
    className?: string;
  },
) {
  return (
    <VideoPlayer
      videos={r.videos ?? []}
      poster={r.videoThumbnail ? videoUrl(r.videoThumbnail) : undefined}
      label={`Video: ${r.title}`}
      className={className}
    />
  );
}
