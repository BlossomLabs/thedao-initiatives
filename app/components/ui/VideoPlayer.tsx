import { useEffect, useRef, useState } from "react";
import { Play } from "lucide-react";
import { videoSources } from "../../../shared/videos";
import type { Video } from "../../../shared/videos";
import { cn } from "~/lib/utils";

/** How far up from the bottom the browser's control bar reaches, in CSS pixels. */
const BAR = 64;

type Props = {
  videos: readonly Video[];
  poster?: string;
  label: string;
  className?: string;
};

/** A video in one or more formats, with the browser's own controls. Only its poster loads
 * until it is played; without a poster, its first frame. While it plays the picture stays
 * clear: a click, a tap or the space bar pauses it, and the controls show only while the mouse
 * is down where their bar is. Paused, they show while the mouse or the keyboard is on it, or
 * from a tap on it, and go with a press anywhere else. */
export default function VideoPlayer(props: Props) {
  // A <video> keeps its first sources: other ones are another player.
  const key = props.videos.map((v) => v.cid).join(" ");
  return key ? <Player key={key} {...props} /> : null;
}

function Player({ videos, poster, label, className }: Props) {
  const ref = useRef<HTMLVideoElement>(null);
  /** The last pointer on it was a finger: no hover to follow, only presses. */
  const finger = useRef(false);
  const [over, setOver] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const [playing, setPlaying] = useState(false);
  /** The mouse is over the bottom of it, where the browser draws its bar. */
  const [onBar, setOnBar] = useState(false);
  const controls = playing ? over && onBar : over || keyboard;

  useEffect(() => {
    // Back from full screen, or at the end of a drag on the controls (which keeps them),
    // the mouse may be anywhere.
    const follow = () => {
      if (!finger.current) setOver(Boolean(ref.current?.matches(":hover")));
    };
    const pressElsewhere = (e: PointerEvent) => {
      if (e.target === ref.current) return;
      setOver(false);
      setKeyboard(false);
    };
    document.addEventListener("fullscreenchange", follow);
    document.addEventListener("pointerup", follow);
    // Before whatever is pressed, which may stop it (the phone's cards).
    document.addEventListener("pointerdown", pressElsewhere, true);
    return () => {
      document.removeEventListener("fullscreenchange", follow);
      document.removeEventListener("pointerup", follow);
      document.removeEventListener("pointerdown", pressElsewhere, true);
    };
  }, []);

  return (
    <div
      className={cn(
        "relative aspect-video w-full overflow-hidden rounded-2xl border border-white/[.09] bg-black/40",
        className,
      )}
    >
      <video
        ref={ref}
        controls={controls}
        // Without its controls a <video> isn't in the tab order.
        tabIndex={0}
        playsInline
        preload={poster ? "none" : "metadata"}
        poster={poster}
        aria-label={label}
        className="block size-full outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white/70"
        onPointerEnter={(e) => {
          finger.current = e.pointerType !== "mouse";
          if (!finger.current) setOver(true);
        }}
        onPointerMove={(e) => {
          // A drag along the bar may stray above it.
          if (e.pointerType !== "mouse" || e.buttons !== 0) return;
          const box = e.currentTarget.getBoundingClientRect();
          setOnBar(e.clientY >= box.bottom - BAR);
        }}
        onPointerLeave={(e) => {
          // A finger leaves as it lifts: its tap's controls stay.
          if (finger.current || e.buttons !== 0) return;
          if (document.fullscreenElement !== e.currentTarget) {
            setOver(false);
            setOnBar(false);
          }
        }}
        // Not a finger's: controls that come up under it would swallow its tap.
        onPointerDown={() => !finger.current && setOver(true)}
        onClick={(e) => {
          const video = e.currentTarget;
          setOver(true);
          // Without its controls the click is ours: pause it, or play it (the play mark's).
          // With them it's the browser's own, except before it has loaded, when Chrome
          // starts it only from the bar's small button.
          if (!controls && !video.paused) return video.pause();
          if (!video.paused || (controls && video.readyState > 0)) return;
          // After the browser's own handling, so one that did start it stays so.
          setTimeout(() => {
            if (video.paused) void video.play()?.catch(() => {});
          });
        }}
        onKeyDown={(e) => {
          // The browser's own keys go with its controls.
          if (controls || e.altKey || e.ctrlKey || e.metaKey) return;
          const video = e.currentTarget;
          if (e.key === " " || e.key === "Enter") {
            if (video.paused) void video.play()?.catch(() => {});
            else video.pause();
          } else if (e.key === "ArrowLeft") video.currentTime = Math.max(0, video.currentTime - 5);
          else if (e.key === "ArrowRight") video.currentTime += 5;
          else return;
          e.preventDefault();
        }}
        onFocus={(e) => setKeyboard(e.currentTarget.matches(":focus-visible"))}
        onBlur={() => setKeyboard(false)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
      >
        {videoSources(videos).map(({ src, type, phone }, i) => (
          <source key={i} src={src} type={type} media={phone && "(max-width: 767.98px)"} />
        ))}
      </video>
      {
        // Not playing and no controls: still clearly a video. Under the mouse the controls
        // take over (some browsers draw a play button of their own there).
      }
      <span
        aria-hidden="true"
        data-play-mark={!playing && !controls ? "" : undefined}
        className={cn(
          "pointer-events-none absolute left-1/2 top-1/2 grid size-14 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-black/60 text-white transition-opacity duration-150",
          playing || controls ? "opacity-0" : "opacity-100",
        )}
      >
        <Play className="ml-0.5 size-6 fill-current" />
      </span>
    </div>
  );
}
