const two = (n: number) => String(n).padStart(2, "0");
/** Unix seconds as a date and time input's value, in the admin's own time zone; "" for none. */
export const localInput = (secs: number | null): string => {
  if (secs === null) return "";
  const d = new Date(secs * 1000);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${
    two(d.getMinutes())
  }`;
};
/** A date and time input's value (the admin's local time) as unix seconds; null for none. */
export const fromLocalInput = (v: string): number | null => {
  if (!v) return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? Math.round(ms / 1000) : null;
};
