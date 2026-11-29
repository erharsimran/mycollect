// Money helpers — RewardHub engine.
//
// One rule governs this file: money is always integer cents, never floats.
// A float like 0.1 + 0.2 is 0.30000000000000004, and that kind of dust is
// exactly what makes a customer's points balance disagree with the ledger
// by a cent. So every amount that enters the engine is converted to cents
// once, at the boundary, and every calculation after that is integer math.

/**
 * Convert a decimal amount ("19.99", 19.99) to integer minor units (1999).
 *
 * The string path is deliberate: parsing "19.99" as text avoids the float
 * entirely, while a number input goes through toFixed(2) first for the same
 * reason. Anything with more than two decimal places is rejected instead
 * of silently rounded — a $19.999 order total would mean the caller is
 * confused about its own currency, and we would rather fail loud.
 */
export function toMinorUnits(amount: string | number): number {
  const text = typeof amount === "number" ? amount.toFixed(2) : amount.trim();

  // Accepts "19.99", "19", "0.5". Rejects negatives, empty strings,
  // thousands separators, and anything that is not a plain decimal.
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) {
    throw new Error(`Invalid money amount: ${JSON.stringify(amount)}`);
  }

  const whole = Number(match[1]);
  const fraction = (match[2] ?? "").padEnd(2, "0");
  return whole * 100 + Number(fraction);
}

/**
 * Convert integer cents back to a plain decimal string: 1999 -> "19.99".
 * No currency symbol and no locale formatting — formatting is a UI concern,
 * and this function is used where the exact value matters (ledger metadata,
 * test assertions).
 */
export function fromMinorUnits(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) {
    throw new Error(`Invalid minor units: ${cents}`);
  }
  const whole = Math.floor(cents / 100);
  const fraction = String(cents % 100).padStart(2, "0");
  return `${whole}.${fraction}`;
}

/**
 * Points -> cents at a given redemption rate (pointsPerDollarValue is the
 * points that buy $1, e.g. 100). Floored, never rounded up: 10 points at
 * 3 points per $1 are worth 333 cents, not 334. Rounding up would give
 * away value the customer did not pay for, one cent at a time, across
 * thousands of redemptions.
 */
export function pointsToCents(
  points: number,
  pointsPerDollarValue: number,
): number {
  if (!Number.isInteger(points) || points < 0) {
    throw new Error(`Invalid points: ${points}`);
  }
  if (!Number.isInteger(pointsPerDollarValue) || pointsPerDollarValue <= 0) {
    throw new Error(`Invalid pointsPerDollarValue: ${pointsPerDollarValue}`);
  }
  return Math.floor((points / pointsPerDollarValue) * 100);
}

/**
 * Cents -> points at a given earning rate (pointsPerDollar, e.g. 1).
 * Also floored: $1.99 of spend earns 1 point, not 2. The customer is never
 * promised a fraction of a point, so the floor is the honest answer.
 */
export function centsToPoints(
  amountCents: number,
  pointsPerDollar: number,
): number {
  if (!Number.isInteger(amountCents) || amountCents < 0) {
    throw new Error(`Invalid amountCents: ${amountCents}`);
  }
  if (pointsPerDollar < 0) {
    throw new Error(`Invalid pointsPerDollar: ${pointsPerDollar}`);
  }
  return Math.floor((amountCents / 100) * pointsPerDollar);
}
