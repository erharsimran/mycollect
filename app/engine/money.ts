/**
 * All engine math is integer math on MINOR UNITS (cents). Never pass floats.
 * Shopify sends money as decimal strings ("19.99"); convert once at the edge.
 */

/** Parse a decimal string/number into minor units without float error. */
export function toMinorUnits(amount: string | number, decimals = 2): number {
  const s = typeof amount === "number" ? amount.toFixed(decimals + 2) : amount.trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`Invalid money amount: ${String(amount)}`);
  const sign = m[1] === "-" ? -1 : 1;
  const whole = m[2]!;
  const frac = m[3] ?? "";
  const kept = frac.slice(0, decimals).padEnd(decimals, "0");
  let minor = Number(whole) * 10 ** decimals + (decimals > 0 ? Number(kept) : 0);
  if (frac.length > decimals && Number(frac[decimals]) >= 5) minor += 1; // round half up
  return sign * minor;
}

/**
 * Human-friendly earn rate -> engine rate.
 * rate(5, 10)   => "5 points per $10"
 * rate(1, 0.5)  => "1 point per $0.50"
 */
export function rate(points: number, perMajorUnits: number, decimals = 2) {
  const perMinor = Math.round(perMajorUnits * 10 ** decimals);
  if (!Number.isInteger(points) || points <= 0 || perMinor <= 0) {
    throw new Error("Invalid rate");
  }
  return { points, perMinor };
}

export type Rounding = "floor" | "round" | "ceil";

/** n * num / den with explicit rounding, all integers. */
export function mulDiv(n: number, num: number, den: number, rounding: Rounding): number {
  const x = n * num;
  switch (rounding) {
    case "floor":
      return Math.floor(x / den);
    case "ceil":
      return Math.ceil(x / den);
    case "round":
      return Math.floor((2 * x + den) / (2 * den));
  }
}
