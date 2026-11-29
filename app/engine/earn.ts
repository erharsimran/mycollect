// Earning — RewardHub engine.
//
// Earning is the one flow that must never double-pay: Shopify redelivers
// webhooks, our own retries happen, and a duplicate $50 order would hand
// out 50 free points. So earning is keyed on the order: the idempotency
// key is derived from the order GID, and the database's unique constraint
// on (shopId, idempotencyKey) is the final guard. The application-level
// "already earned?" check is an optimisation; the constraint is the truth.

import type { Prisma, PrismaClient } from "@prisma/client";
import { centsToPoints } from "./money";
import { getActiveConfig, type ProgramConfigData } from "./config";

export interface EarnOptions {
  /** True when the order was placed on a weekend (per the shop's locale). */
  isWeekend?: boolean;
  /** True when this is the customer's first-ever order with the shop. */
  isFirstOrder?: boolean;
}

/**
 * Pure points math for one order. Kept separate from the database work so
 * it can be unit-tested without Postgres, and so the admin's order
 * simulator can reuse the exact same calculation the webhook will run.
 *
 * Rules, in order:
 * 1. Base earn: points per dollar on the NET subtotal (subtotal after
 *    discounts, before tax and shipping — a customer earns on what they
 *    actually paid for goods, not on tax).
 * 2. Weekend multiplier applies to the base earn only. Bonuses are flat
 *    by design: multiplying a birthday bonus by 2 on a Saturday would be
 *    a surprise, not a feature.
 * 3. Flat bonuses (first order, big basket) stack on top.
 */
export function computeEarnedPoints(
  netSubtotalCents: number,
  config: ProgramConfigData,
  options: EarnOptions = {},
): number {
  if (!Number.isInteger(netSubtotalCents) || netSubtotalCents < 0) {
    throw new Error(`Invalid netSubtotalCents: ${netSubtotalCents}`);
  }

  let points = centsToPoints(netSubtotalCents, config.pointsPerDollar);

  if (options.isWeekend && config.weekendMultiplier > 1) {
    points = Math.floor(points * config.weekendMultiplier);
  }
  if (options.isFirstOrder) {
    points += config.firstOrderPoints;
  }
  if (
    config.bigBasketThresholdCents !== null &&
    config.bigBasketPoints > 0 &&
    netSubtotalCents >= config.bigBasketThresholdCents
  ) {
    points += config.bigBasketPoints;
  }

  return points;
}

/** The idempotency key for earning on an order. Deterministic on purpose:
 * the same order always maps to the same key, which is what makes a
 * retried webhook hit the unique constraint instead of earning twice. */
export function earnIdempotencyKey(orderGid: string): string {
  return `earn:${orderGid}`;
}

/**
 * The idempotency key for a check-in. Deterministic on the customer and
 * the calendar day: the same customer checking in twice on the same day
 * hits the same key, which is what makes the second check-in a no-op
 * instead of a second payout.
 */
export function checkInIdempotencyKey(customerId: string, dayKey: string): string {
  return `checkin:${customerId}:${dayKey}`;
}

/**
 * Calendar-day key for a check-in, UTC ("2026-11-29"). UTC, not the
 * shop's timezone: a shop's timezone is a setting we don't store yet,
 * and a UTC day boundary is consistent for every customer. If the shop
 * later sets a timezone, this is the one place that changes.
 */
export function dayKeyFor(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export interface CheckInInput {
  shopId: string;
  /** Shopify customer GID. */
  customerGid: string;
  /** Day to check in for. Defaults to today — tests pass it to pin the day. */
  date?: Date;
}

export interface CheckInResult {
  /** True when this call awarded points. */
  awarded: boolean;
  points: number;
  /** True when the customer already checked in on this day. */
  alreadyCheckedIn: boolean;
  /** False when the program's visitPoints is 0 (check-in disabled). */
  enabled: boolean;
}

/**
 * Award the visit / check-in points for one calendar day. Once per day
 * per customer, enforced by the ledger's unique idempotency key — a
 * double-tap on the widget, a retried request, or two tabs at once all
 * resolve to a single payout.
 *
 * A disabled program (visitPoints 0) awards nothing and creates no
 * customer row: a read of the program must not enroll anyone.
 */
export async function checkInForCustomer(
  db: PrismaClient,
  input: CheckInInput,
): Promise<CheckInResult> {
  const { shopId, customerGid } = input;

  return db.$transaction(async (tx) => {
    const { version, config } = await getActiveConfig(tx, shopId);

    if (config.visitPoints <= 0) {
      return { awarded: false, points: 0, alreadyCheckedIn: false, enabled: false };
    }

    const dayKey = dayKeyFor(input.date ?? new Date());

    const customer = await tx.customer.upsert({
      where: {
        shopId_shopifyCustomerGid: { shopId, shopifyCustomerGid: customerGid },
      },
      update: {},
      create: { shopId, shopifyCustomerGid: customerGid },
      select: { id: true },
    });

    const idempotencyKey = checkInIdempotencyKey(customer.id, dayKey);
    const existing = await tx.ledgerEntry.findUnique({
      where: { shopId_idempotencyKey: { shopId, idempotencyKey } },
      select: { id: true, points: true },
    });
    if (existing) {
      return {
        awarded: false,
        points: existing.points,
        alreadyCheckedIn: true,
        enabled: true,
      };
    }

    await tx.ledgerEntry.create({
      data: {
        shopId,
        customerId: customer.id,
        type: "EARN",
        points: config.visitPoints,
        idempotencyKey,
        configVersion: version,
        metadata: {
          dayKey,
          source: "checkin",
        } as Prisma.InputJsonValue,
      },
    });

    await tx.customer.update({
      where: { id: customer.id },
      data: { balance: { increment: config.visitPoints } },
    });

    return {
      awarded: true,
      points: config.visitPoints,
      alreadyCheckedIn: false,
      enabled: true,
    };
  });
}

export interface EarnForOrderInput {
  shopId: string;
  /** Shopify customer GID, e.g. "gid://shopify/Customer/123". */
  customerGid: string;
  /** Shopify order GID. */
  orderGid: string;
  /** Order subtotal after discounts, before tax/shipping, in cents. */
  netSubtotalCents: number;
  options?: EarnOptions;
}

export interface EarnForOrderResult {
  /** The ledger row that was created, or the pre-existing one on a retry. */
  entry: { id: string; points: number } | null;
  points: number;
  /** True when this call did the earning; false when it was a duplicate. */
  earned: boolean;
}

/**
 * Earn points for a paid order. Creates the customer row if needed, writes
 * one EARN ledger row, and bumps the cached balance — all inside one
 * transaction, so a crash mid-write can never leave a ledger row without
 * its balance update (or vice versa).
 *
 * A zero-point order writes nothing: a ledger row for 0 points is noise,
 * and recomputing 0 on a retry is harmless. A duplicate call returns the
 * original row with earned: false.
 */
export async function earnForOrder(
  db: PrismaClient,
  input: EarnForOrderInput,
): Promise<EarnForOrderResult> {
  const { shopId, customerGid, orderGid, netSubtotalCents } = input;
  const idempotencyKey = earnIdempotencyKey(orderGid);

  return db.$transaction(async (tx) => {
    const { version, config } = await getActiveConfig(tx, shopId);
    const points = computeEarnedPoints(netSubtotalCents, config, input.options);

    // Duplicate webhook? The existing row is the answer — return it.
    const existing = await tx.ledgerEntry.findUnique({
      where: { shopId_idempotencyKey: { shopId, idempotencyKey } },
      select: { id: true, points: true },
    });
    if (existing) {
      return { entry: existing, points: existing.points, earned: false };
    }

    if (points === 0) {
      return { entry: null, points: 0, earned: false };
    }

    const customer = await tx.customer.upsert({
      where: {
        shopId_shopifyCustomerGid: { shopId, shopifyCustomerGid: customerGid },
      },
      update: {},
      create: { shopId, shopifyCustomerGid: customerGid },
      select: { id: true },
    });

    const entry = await tx.ledgerEntry.create({
      data: {
        shopId,
        customerId: customer.id,
        type: "EARN",
        points,
        orderId: orderGid,
        idempotencyKey,
        configVersion: version,
        metadata: {
          netSubtotalCents,
          isWeekend: input.options?.isWeekend ?? false,
          isFirstOrder: input.options?.isFirstOrder ?? false,
        } as Prisma.InputJsonValue,
      },
      select: { id: true, points: true },
    });

    await tx.customer.update({
      where: { id: customer.id },
      data: { balance: { increment: points } },
    });

    return { entry, points, earned: true };
  });
}
