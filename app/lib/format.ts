/** Ports of the MVP's jinja filters (app.py:260-282). */

export function usd(v: unknown): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return "$0";
  if (n <= 0) return "$0";
  if (n >= 1000) return "$" + Math.round(n).toLocaleString("en-US");
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Money in a few characters, for tight spots: $274, $1.1k, $100k, $1.3M. */
export function usdShort(v: unknown): string {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "$0";
  const trim = (x: number, digits: number) => String(Number(x.toFixed(digits)));
  if (n < 999.5) return `$${Math.round(n)}`;
  if (n < 999_500) return `$${trim(n / 1000, n < 9_950 ? 1 : 0)}k`;
  return `$${trim(n / 1_000_000, 1)}M`;
}

/** Compact dollar amounts in thousands, with up to three significant digits. */
export function usdK(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "$0k";
  return `$${
    (n / 1000).toLocaleString("en-US", { maximumSignificantDigits: 3, useGrouping: false })
  }k`;
}

/** Money to `digits` significant digits, always in thousands (or millions), so a list
 * reads at a glance. `up` rounds a missing amount up, so it never reads as less than it
 * is; otherwise it rounds down (a lead never reads as more). */
function usdSig(n: number, up: boolean, digits: number): string {
  if (!Number.isFinite(n) || n <= 0) return "$0k";
  // The last digit kept; from $100 to $1k, whole hundreds ("$0.3k"); never under $10.
  const floor = n >= 100 && n < 1000 ? 100 : 10;
  const unit = Math.max(floor, 10 ** (Math.floor(Math.log10(n)) - digits + 1));
  // A hair of slack against float noise ($4,000 / 100 is not quite 40).
  const steps = up ? Math.ceil(n / unit - 1e-9) : Math.floor(n / unit + 1e-9);
  const v = (steps || 1) * unit;
  const short = (x: number) => String(Number(x.toFixed(3)));
  return v < 1_000_000 ? `$${short(v / 1000)}k` : `$${short(v / 1_000_000)}M`;
}

/** Two significant digits: "$0.3k", "$1.5k", "$11k", "$120k", "$1.2M". */
export const usd2 = (n: number, up: boolean): string => usdSig(n, up, 2);

/** Three significant digits: "$1.53k", "$11.3k", "$142k", "$1.24M". */
export const usd3 = (n: number, up: boolean): string => usdSig(n, up, 3);

/** A gap someone may donate to close, rounded up: two digits in the tens of thousands
 * ("$7.3k", "$12k"), three from $100k, so $141,460 is "$142k", not "$150k" (#151). */
export const usdGap = (n: number): string => n < 100_000 ? usd2(n, true) : usd3(n, true);

/** A missing amount, short and rounded up so it never reads as less than it is. */
export const usdShortUp = (n: number): string =>
  usdShort(
    n < 1000 ? Math.ceil(n) : n < 10_000
      ? Math.ceil(n / 100) * 100
      // From $1M the short form has one decimal: round up to the next 0.1M.
      : n < 1_000_000
      ? Math.ceil(n / 1000) * 1000
      : Math.ceil(n / 100_000) * 100_000,
  );

export function shortAddr(a: string | null | undefined): string {
  return a && a.length > 12 ? a.slice(0, 6) + "…" + a.slice(-4) : a ?? "";
}

/** "Nov 1, 2026"; `utc: true` reads it in UTC. */
export function dt(ts: number | null | undefined, utc = false): string {
  if (!ts) return "";
  return new Date(ts * 1000).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    ...(utc ? { timeZone: "UTC" } : {}),
  });
}

/* Dates near now, in the reader's time zone: "Nov 1, 14:00". No weekday, no year,
 * 24-hour clock. `utc: true` reads the same instant in UTC. These are the bare parts:
 * a time the reader reads takes its zone too (`zoneName`, `dayTimeZone`, `nearTime`). */
const fmt = (opts: Intl.DateTimeFormatOptions) => ({
  local: new Intl.DateTimeFormat("en-US", { ...opts, hourCycle: "h23" }),
  utc: new Intl.DateTimeFormat("en-US", { ...opts, hourCycle: "h23", timeZone: "UTC" }),
});
const DAY = fmt({ month: "short", day: "numeric" });
const CLOCK = fmt({ hour: "2-digit", minute: "2-digit" });
/** "Nov 1". */
export const shortDay = (secs: number, utc = false) =>
  DAY[utc ? "utc" : "local"].format(secs * 1000);
/** "14:00". */
export const clock = (secs: number, utc = false) =>
  CLOCK[utc ? "utc" : "local"].format(secs * 1000);
/** "Nov 1, 14:00". */
export const dayTime = (secs: number, utc = false) => `${shortDay(secs, utc)}, ${clock(secs, utc)}`;

/* The reader's time zone, said after a time. Browsers name a zone only where the
 * abbreviation is clear in that locale (US zones in en-US, Europe's in en-GB), so these
 * are tried in turn, kept to a list that means one place each (no "CST", which is also
 * China's, no "IST"), and anywhere else the offset says it: "UTC+9", "UTC+5:30". */
const US_NAMES = new Set(["ET", "CT", "MT", "MST", "PT", "AKT", "HST", "AT"]);
const EU_NAMES = new Set(["GMT", "BST", "WET", "WEST", "CET", "CEST", "EET", "EEST", "UTC"]);
type ZoneFmts = { us: Intl.DateTimeFormat; eu: Intl.DateTimeFormat; off: Intl.DateTimeFormat };
const zoneFmts = new Map<string, ZoneFmts>();
function fmtsFor(timeZone?: string): ZoneFmts {
  const key = timeZone ?? "";
  let f = zoneFmts.get(key);
  if (!f) {
    f = {
      us: new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortGeneric" }),
      eu: new Intl.DateTimeFormat("en-GB", { timeZone, timeZoneName: "short" }),
      off: new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" }),
    };
    zoneFmts.set(key, f);
  }
  return f;
}
const zonePart = (f: Intl.DateTimeFormat, ms: number) =>
  f.formatToParts(ms).find((p) => p.type === "timeZoneName")?.value ?? "";
/** "ET", "PT", "CET", "CEST", "BST"…, else "UTC+9" or "UTC": the reader's zone at that
 * instant (summer time included). `timeZone` is for tests. */
export function zoneName(secs: number, timeZone?: string): string {
  const ms = secs * 1000;
  const f = fmtsFor(timeZone);
  const us = zonePart(f.us, ms);
  if (US_NAMES.has(us)) return us;
  const eu = zonePart(f.eu, ms);
  if (EU_NAMES.has(eu)) return eu;
  const off = zonePart(f.off, ms).replace(/^GMT/, "");
  return off && off !== "+0" && off !== "-0" ? `UTC${off}` : "UTC";
}

/** "Nov 1, 14:00 CET". */
export const dayTimeZone = (secs: number) => `${dayTime(secs)} ${zoneName(secs)}`;
/** "14:00 CET". */
export const clockZone = (secs: number) => `${clock(secs)} ${zoneName(secs)}`;

/** Days from `now`'s local day to `secs`'s: 0 today, 1 tomorrow, -1 yesterday. */
function dayOffset(secs: number, nowSecs: number): number {
  const midnight = (s: number) => {
    const d = new Date(s * 1000);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  // Rounded: a day with a clock change is 23 or 25 hours long.
  return Math.round((midnight(secs) - midnight(nowSecs)) / 86_400_000);
}
const NEAR_DAYS: Record<number, string> = { [-1]: "yesterday", 0: "today", 1: "tomorrow" };

/** A time in running text, near now: "today at 16:00 ET", "tomorrow at 01:00 ET",
 * "yesterday at 09:12 ET", else "Nov 4, 16:00 ET". Lower case: it goes mid-sentence.
 * `seconds` adds them, for windows under two minutes ("today at 20:59:52 ET"). */
export function nearTime(secs: number, nowSecs: number, seconds = false): string {
  const t = seconds
    ? `${clock(secs)}:${String(Math.floor(secs) % 60).padStart(2, "0")}`
    : clock(secs);
  const word = NEAR_DAYS[dayOffset(secs, nowSecs)];
  return `${word ? `${word} at` : `${shortDay(secs)},`} ${t} ${zoneName(secs)}`;
}

/** "just now", "4 min ago", "3 h ago", or the date for anything older than a day. */
export function ago(ts: number, now: number = Date.now() / 1000): string {
  const s = Math.max(0, now - ts);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return dt(ts);
}

export const pct = (total: number, goal: number): number =>
  goal ? Math.min(100, Math.round((1000 * total) / goal) / 10) : 0;

/** "63.8%" style, always one decimal like the MVP's jinja output. */
export const pctText = (p: number): string => `${p.toFixed(1)}%`;

export const truncate = (s: string, n: number): string => (s.length > n ? s.slice(0, n) + "…" : s);

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "2026-11" → "Nov 2026" (a milestone's target month); anything else unchanged. */
export function monthLabel(month: string): string {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(month ?? "").trim());
  if (!m) return month;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)).toLocaleDateString("en-US", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}
