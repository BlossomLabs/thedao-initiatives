import { useEffect, useState } from "react";
import { clock, dayTime, dt, nearTime, shortDay, zoneName } from "~/lib/format";
import { cn } from "~/lib/utils";

/** The vote's dates: in the reader's own time zone, with UTC in the hover title, and a
 * live countdown where a deadline matters. Times are unix seconds. */

/** How a date reads: "date" is "Nov 16, 18:00 CET", for a label on its own; "near" is
 * "today at 18:00 CET" (or tomorrow, yesterday, else the date), for running text; "none"
 * is "18:00 CET", where a heading already says the day. */
export type DayMode = "date" | "near" | "none";

/** A time in the reader's zone, read as `day` says, with its zone unless `zone` is false
 * (rows in a list of times, where it would repeat on each). */
export function localTime(secs: number, day: DayMode = "date", zone = true): string {
  if (day === "near") return zone ? nearTime(secs, voteNow() / 1000) : clock(secs);
  const t = day === "date" ? dayTime(secs) : clock(secs);
  return zone ? `${t} ${zoneName(secs)}` : t;
}
/** "today at 18:00 CET", by the vote page's clock (a mock's moment on its pages). */
export const nearLocal = (secs: number, seconds = false) =>
  nearTime(secs, voteNow() / 1000, seconds);
/** "Nov 16, 18:00 UTC": only in the hover title. */
export const utcTime = (secs: number) => `${dayTime(secs, true)} UTC`;

/** The vote page's clock, in ms: the real one, or a dev mock's moment in the round, still
 * ticking (mock-round.ts). */
let offset = 0;
export const voteNow = () => Date.now() + offset;
/** Runs the clock from `atMs` (a mock's moment), or back on the real time with null. */
export function setVoteClock(atMs: number | null) {
  offset = atMs === null ? 0 : atMs - Date.now();
}

/** Now, in ms, ticking every `ms`. */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => voteNow());
  useEffect(() => {
    setNow(voteNow());
    const t = setInterval(() => setNow(voteNow()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** "2d 4h", "4h 12m", "12m 05s"; null once it's due. */
export function timeLeft(secs: number): string | null {
  if (secs <= 0) return null;
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

const otherYear = (secs: number) =>
  new Date(secs * 1000).getFullYear() !== new Date(voteNow()).getFullYear();

/** A date in local time, as a <time> with UTC in its title. With `year`, a date of another
 * year says which: "Nov 16, 2027, 18:00 CET". */
export function When(
  { at, day = "date", zone = true, year = false }: {
    at: number;
    day?: DayMode;
    zone?: boolean;
    year?: boolean;
  },
) {
  return (
    <time dateTime={new Date(at * 1000).toISOString()} title={utcTime(at)}>
      {year && day === "date" && otherYear(at)
        ? `${dt(at)}, ${localTime(at, "none", zone)}`
        : localTime(at, day, zone)}
    </time>
  );
}

/** A date alone, "Nov 16": the reader's own day, so no clock and no zone. One of another year
 * says which: "Nov 16, 2027". UTC in full is in its title. */
export function WhenDay({ at }: { at: number }) {
  return (
    <time dateTime={new Date(at * 1000).toISOString()} title={utcTime(at)}>
      {otherYear(at) ? dt(at) : shortDay(at)}
    </time>
  );
}

/** "in 2d 4h", live; nothing once it's due. */
export function Countdown(
  { to, className, soonClassName }: {
    to: number;
    className?: string;
    /** Added in its last minutes (SOON_SECS): what's next is about to happen. */
    soonClassName?: string;
  },
) {
  const now = useNow();
  const secs = to - Math.floor(now / 1000);
  const left = timeLeft(secs);
  if (!left) return null;
  const soon = secs <= SOON_SECS;
  return (
    <span
      className={cn(className ?? "tnum text-white/60", soon && soonClassName)}
      data-soon={soon || undefined}
      role="timer"
    >
      in {left}
    </span>
  );
}

/** A countdown's last minutes, when it says so. */
export const SOON_SECS = 5 * 60;

/** A deadline: its local date, then "(in 2d 4h)" while it's ahead. */
export function Deadline({ at, day = "date" }: { at: number; day?: DayMode }) {
  const now = useNow();
  const left = timeLeft(at - Math.floor(now / 1000));
  return (
    <>
      <When at={at} day={day} />
      {left && (
        <>
          {" "}
          <span className="whitespace-nowrap tnum text-white/60" role="timer">(in {left})</span>
        </>
      )}
    </>
  );
}
