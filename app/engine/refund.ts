// Refunds — RewardHub engine.
//
// A refund takes back a proportional share of what the order earned: if a
// customer earned 50 points on a $50 order and half the order is refunded,
// 25 points come back. The proportion is computed against the order's
// original net subtotal, not the current balance, because the balance may
// have moved since (the customer may have spent points in the meantime).
//
// Two caps keep this honest:
// 1. A refund can never reverse more than the order earned minus what
//    earlier refunds already reversed — refunding the same order twice
//    must not double-charge the customer.
// 2. A reversal can never push the balance below zero. If the customer
//    already spent the points, the reversal is reduced to what the balance
//    can cover (and the row's metadata says so). Showing a negative
//    balance would mean telling a customer they owe the shop points, which
//    the storefront cannot display and the shop cannot collect — forgiving
//    the remainder is the least surprising outcome.

import type { Prisma, PrismaClient } from "@prisma/client";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Pure reversal math. earnedPoints is what the order originally earned,
 * refundCents / orderNetCents is the refunded share, alreadyReversed is
 * what earlier refunds took back. Floored, like everything else here —
 * the shop never takes back a fraction of a point.
 */
export function computeReversalPoints(
  earnedPoints: number,
  refundAmountCents: number,
  orderNetSubtotalCents: number,
  alreadyReversed: number,
): number {
  if (orderNetSubtotalCents <= 0) return 0;
  if (refundAmountCents <= 0) return 0;
  const share = Math.min(refundAmountCents, orderNetSubtotalCents);
  const proportional = Math.floor((earnedPoints * share) / orderNetSubtotalCents);
  return Math.max(0, Math.min(proportional, earnedPoints - alreadyReversed));
}

/** Deterministic key for one refund event, so a redelivered
 * refunds/create webhook reverses once. */
export function refundIdempotencyKey(refundGid: string): string {
  return `refund:${refundGid}`;
}

export interface RefundForOrderInput {
  shopId: string;
  customerGid: string;
  orderGid: string;
  /** Shopify refund GID — identifies this refund event, not the order. */
  refundGid: string;
  refundAmountCents: number;
  orderNetSubtotalCents: number;
}

export interface RefundForOrderResult {
  entry: { id: string; points: number } | null;
  /** Points actually reversed (negative of the ledger row's points). */
  reversed: number;
  /** True when a reversal row was written; false for a duplicate or a no-op. */
  reversedNow: boolean;
  /** Why nothing was reversed, when reversed is 0. */
  reason?: string;
}

export async function refundForOrder(
  db: PrismaClient,
  input: RefundForOrderInput,
): Promise<RefundForOrderResult> {
  const { shopId, customerGid, orderGid, refundGid } = input;
  const idempotencyKey = refundIdempotencyKey(refundGid);

  return db.$transaction(async (tx) => {
    const existing = await tx.ledgerEntry.findUnique({
      where: { shopId_idempotencyKey: { shopId, idempotencyKey } },
      select: { id: true, points: true },
    });
    if (existing) {
      return { entry: existing, reversed: -existing.points, reversedNow: false };
    }

    const customer = await tx.customer.findUnique({
      where: {
        shopId_shopifyCustomerGid: { shopId, shopifyCustomerGid: customerGid },
      },
      select: { id: true, balance: true },
    });
    if (!customer) {
      // No customer row means the order never earned here (guest checkout,
      // or an order from before the app was installed). Nothing to reverse.
      return { entry: null, reversed: 0, reversedNow: false, reason: "no-customer" };
    }

    // What did this order earn, and what have earlier refunds taken back?
    const orderRows = await tx.ledgerEntry.findMany({
      where: { shopId, customerId: customer.id, orderId: orderGid },
      select: { type: true, points: true },
    });
    const earned = orderRows
      .filter((row) => row.type === "EARN")
      .reduce((sum, row) => sum + row.points, 0);
    const reversedSoFar = orderRows
      .filter((row) => row.type === "REFUND_REVERSAL")
      .reduce((sum, row) => sum + row.points, 0);
    const alreadyReversed = -reversedSoFar;

    if (earned === 0) {
      return { entry: null, reversed: 0, reversedNow: false, reason: "nothing-earned" };
    }

    let reversal = computeReversalPoints(
      earned,
      input.refundAmountCents,
      input.orderNetSubtotalCents,
      alreadyReversed,
    );

    // Cap 2: never drive the balance below zero.
    const cappedAtBalance = reversal > customer.balance;
    if (cappedAtBalance) reversal = customer.balance;

    if (reversal === 0) {
      return {
        entry: null,
        reversed: 0,
        reversedNow: false,
        reason: cappedAtBalance ? "balance-already-spent" : "nothing-to-reverse",
      };
    }

    const { version } = await getActiveConfigVersion(tx, shopId);
    const entry = await tx.ledgerEntry.create({
      data: {
        shopId,
        customerId: customer.id,
        type: "REFUND_REVERSAL",
        points: -reversal,
        orderId: orderGid,
        idempotencyKey,
        configVersion: version,
        metadata: {
          refundGid,
          refundAmountCents: input.refundAmountCents,
          orderNetSubtotalCents: input.orderNetSubtotalCents,
          cappedAtBalance,
        } as Prisma.InputJsonValue,
      },
      select: { id: true, points: true },
    });

    await tx.customer.update({
      where: { id: customer.id },
      data: { balance: { decrement: reversal } },
    });

    return { entry, reversed: reversal, reversedNow: true };
  });
}

// Small helper: refund rows only need the live config version for the
// audit trail, not the full document.
async function getActiveConfigVersion(
  db: Db,
  shopId: string,
): Promise<{ version: number }> {
  const latest = await db.programConfig.findFirst({
    where: { shopId },
    orderBy: { version: "desc" },
    select: { version: true },
  });
  return { version: latest?.version ?? 1 };
}
