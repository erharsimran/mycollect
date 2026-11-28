import type { ProgramConfig } from "./schema";

export interface RefundInput {
  policy: ProgramConfig["refunds"]["policy"];
  /** points the original EARN entry granted */
  earnedPoints: number;
  /** order merchandise subtotal after discounts (EarnResult.orderSubtotalMinor) */
  basisMinor: number;
  /** this refund's merchandise amount */
  refundedMinor: number;
  /** merchandise refunded on earlier refunds of the same order */
  refundedBeforeMinor: number;
  /** points already clawed back for this EARN entry (positive number) */
  alreadyReversedPoints: number;
}

/**
 * Points to claw back (positive number) for one EARN entry.
 * Uses the cumulative refunded share, so several partial refunds add up exactly
 * and a full refund always reverses everything, with no rounding leftovers.
 */
export function computeRefundReversal(i: RefundInput): number {
  if (i.policy === "none") return 0;
  const remaining = i.earnedPoints - i.alreadyReversedPoints;
  if (remaining <= 0) return 0;
  if (i.basisMinor <= 0) return 0;

  const cumulative = Math.min(i.refundedBeforeMinor + i.refundedMinor, i.basisMinor);
  if (i.policy === "full_only") return cumulative >= i.basisMinor ? remaining : 0;

  const target = Math.floor((i.earnedPoints * cumulative) / i.basisMinor);
  return Math.max(0, Math.min(target - i.alreadyReversedPoints, remaining));
}
