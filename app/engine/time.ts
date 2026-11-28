/** Timezone-aware helpers. A shop's "day" is its own local day, not UTC. */

export type Window = "day" | "week" | "month" | "year" | "lifetime";

function parts(iso: string, tz: string) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day) };
}

/** 0 = Sunday ... 6 = Saturday, in the shop's timezone. */
export function localWeekday(iso: string, tz: string): number {
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date(iso));
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wd);
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** Stable bucket id for "once per <window>" rules and their idempotency keys. */
export function windowKey(window: Window, iso: string, tz: string): string {
  if (window === "lifetime") return "lifetime";
  const { y, m, d } = parts(iso, tz);
  if (window === "year") return `${y}`;
  if (window === "month") return `${y}-${pad(m)}`;
  if (window === "day") return `${y}-${pad(m)}-${pad(d)}`;
  // ISO week
  const date = new Date(Date.UTC(y, m - 1, d));
  const dayNum = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - dayNum + 3);
  const isoYear = date.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4));
  const week =
    1 +
    Math.round(
      ((date.getTime() - firstThursday.getTime()) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7
    );
  return `${isoYear}-W${pad(week)}`;
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
