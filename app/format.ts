/** Deterministic formatting (same output on server and client, so no hydration mismatches). */

export function formatMoney(minor: number, currency: string, decimals: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "narrowSymbol", minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(
    minor / 10 ** decimals
  );
}

export function currencySymbol(currency: string): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "narrowSymbol" }).formatToParts(0).find((p) => p.type === "currency")?.value ?? currency;
}

export function formatDateTime(iso: string | Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

export function formatPoints(n: number): string {
  return new Intl.NumberFormat("en-US").format(n);
}

export const LEDGER_LABELS: Record<string, { label: string; tone: "success" | "critical" | "info" | "neutral" | "caution" }> = {
  EARN: { label: "Earned", tone: "success" },
  REFUND_REVERSAL: { label: "Refund", tone: "critical" },
  REDEEM: { label: "Redeemed", tone: "info" },
  REDEEM_REVERSAL: { label: "Returned", tone: "caution" },
  ADJUST: { label: "Adjusted", tone: "neutral" },
};

/** One-line explanation of a ledger row, from its meta. */
export function ledgerNote(type: string, meta: unknown): string {
  const m = (meta ?? {}) as Record<string, unknown>;
  if (type === "EARN") return String(m.ruleName ?? "");
  if (type === "ADJUST") return String(m.reason ?? "Manual adjustment");
  if (type === "REDEEM") return m.code ? `Code ${m.code}` : "";
  if (type === "REDEEM_REVERSAL") return String(m.reason ?? "");
  if (type === "REFUND_REVERSAL") return "Order refunded";
  return "";
}

// ---------------------------------------------------------------- timezone helpers (dates for promotions)

function tzOffsetMs(utcMs: number, timeZone: string): number {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - utcMs;
}

/** "2026-12-24" at the start/end of that day in the shop's timezone -> ISO instant. */
export function zonedDateToIso(date: string, edge: "start" | "end", timeZone: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const guess = edge === "start" ? Date.UTC(y, m - 1, d, 0, 0, 0) : Date.UTC(y, m - 1, d, 23, 59, 59);
  return new Date(guess - tzOffsetMs(guess, timeZone)).toISOString();
}

/** ISO instant -> "YYYY-MM-DD" in the shop's timezone. */
export function isoToZonedDate(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}
