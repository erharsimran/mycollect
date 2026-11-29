// Redemption — RewardHub engine.
//
// The golden rule: points are reserved the moment a redemption is created,
// in the same transaction as the redemption row itself. The Shopify
// discount code is created afterwards, by the route — never by the engine,
// which must not know about Shopify at all. That ordering is what makes
// failure safe: if code creation fails, the points are already reserved
// and can be returned; if code creation succeeds, the points were already
// spent. There is no window where a code exists but the points are still
// in the balance.
//
// Two channels, one engine:
// - online: a single-use Shopify discount code, 30-minute expiry by
//   default. The code is customer-locked and single-use (the route sets
//   those flags when it creates the code in Shopify).
// - pos: no Shopify code at all. The till holds the points for 3 hours
//   while the sale is rung up, then settles the hold as used or cancelled.
//   This is the Counter-page flow, and it needs no tunnel URL or app
//   proxy — the till talks to the admin route directly.

import type { Prisma, PrismaClient } from "@prisma/client";
import { pointsToCents } from "./money";
import { getActiveConfig, RewardHubError, type ProgramConfigData } from "./config";

type Db = PrismaClient | Prisma.TransactionClient;

export type RedemptionChannel = "online" | "pos";

export type RewardSpec =
  | { kind: "fixed" }
  | { kind: "percent"; percent: number }
  | { kind: "free_shipping" };

/**
 * The smallest sale subtotal (cents) at which a reward of this size is
 * within the max-percent cap. This is how the cap is enforced: instead of
 * shrinking the reward, we refuse it unless the sale is big enough —
 * the customer sees "spend $X more to use this reward", which is honest
 * and explainable at the till.
 */
export function minSubtotalCentsFor(
  amountCents: number,
  maxPercentOfOrder: number | null,
): number {
  if (maxPercentOfOrder === null) return 0;
  return Math.ceil((amountCents * 100) / maxPercentOfOrder);
}

/**
 * Expiry for a fresh redemption, from the live config. Pure, so the
 * check scripts can assert the 30-minute / 3-hour holds without a DB.
 */
export function expiryForChannel(
  channel: RedemptionChannel,
  config: ProgramConfigData,
  now = new Date(),
): Date {
  const minutes =
    channel === "pos" ? config.posHoldMinutes : config.codeExpiryMinutes;
  return new Date(now.getTime() + minutes * 60_000);
}

// Codes use a restricted alphabet (no O/0/I/1): a customer reading a code
// off a receipt or a till screen should never have to guess whether that
// character is a letter or a digit.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function randomSuffix(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return out;
}

export function generateDiscountCode(): string {
  return `RH-${randomSuffix(8)}`;
}

export function generatePosHoldRef(): string {
  return `POS-${randomSuffix(8)}`;
}

/**
 * A percentage reward converted to a fixed amount against this sale:
 * 10% of a $200 sale is $20, full stop. Floored — the shop never pays a
 * fraction of a cent. Pure, so the check scripts can assert it directly.
 */
export function percentRewardAmountCents(
  saleSubtotalCents: number,
  percent: number,
): number {
  if (!Number.isInteger(saleSubtotalCents) || saleSubtotalCents < 0) {
    throw new Error(`Invalid saleSubtotalCents: ${saleSubtotalCents}`);
  }
  if (!Number.isInteger(percent) || percent <= 0 || percent > 100) {
    throw new Error(`Invalid percent: ${percent}`);
  }
  return Math.floor((saleSubtotalCents * percent) / 100);
}

export interface PlanForAmountInput {
  points: number;
  pointsPerDollarValue: number;
  saleSubtotalCents?: number;
  maxPercentOfOrder?: number | null;
}

export interface RedemptionPlan {
  points: number;
  amountCents: number;
  /** False when the reward would exceed the max-percent cap on this sale. */
  allowed: boolean;
  /** Smallest subtotal at which this reward fits the cap (0 = no cap). */
  minSubtotalCents: number;
}

/**
 * Plan a redemption of a given point amount: what it is worth, and whether
 * the cap allows it on this sale. Pure — the admin and the Counter page
 * use it to show the customer the deal before anything is reserved.
 */
export function planForAmount(input: PlanForAmountInput): RedemptionPlan {
  const amountCents = pointsToCents(input.points, input.pointsPerDollarValue);
  const cap = input.maxPercentOfOrder ?? null;
  const minSubtotalCents = minSubtotalCentsFor(amountCents, cap);
  const allowed =
    cap === null ||
    input.saleSubtotalCents === undefined ||
    input.saleSubtotalCents >= minSubtotalCents;
  return { points: input.points, amountCents, allowed, minSubtotalCents };
}

/**
 * The largest redemption the customer's balance (and the cap, if the sale
 * is known) allows. Computed in points space so the result can never
 * exceed the cap by a rounding cent: the cap is converted to the most
 * points whose value still fits under it.
 */
export function maxPlan(input: {
  balance: number;
  pointsPerDollarValue: number;
  saleSubtotalCents?: number;
  maxPercentOfOrder?: number | null;
}): RedemptionPlan {
  const cap = input.maxPercentOfOrder ?? null;
  let points = input.balance;
  if (cap !== null && input.saleSubtotalCents !== undefined) {
    const capAmountCents = Math.floor((input.saleSubtotalCents * cap) / 100);
    const capPoints = Math.floor((capAmountCents / 100) * input.pointsPerDollarValue);
    points = Math.min(points, capPoints);
  }
  return planForAmount({
    points,
    pointsPerDollarValue: input.pointsPerDollarValue,
    saleSubtotalCents: input.saleSubtotalCents,
    maxPercentOfOrder: cap,
  });
}

/**
 * Even-dollar quick picks for the till: $6, $5, $4… down from the
 * customer's max, at most 10 options. A till operator wants the biggest
 * sensible choices, not a scrolling list from $1 — and whole dollars
 * keep the mental math ("600 points is $6") exact at any redemption rate.
 */
export function evenMoneyOptions(input: {
  balance: number;
  pointsPerDollarValue: number;
  saleSubtotalCents?: number;
  maxPercentOfOrder?: number | null;
}): RedemptionPlan[] {
  const max = maxPlan(input);
  const maxDollars = Math.floor(max.amountCents / 100);
  const options: RedemptionPlan[] = [];
  for (
    let dollars = maxDollars;
    dollars >= Math.max(1, maxDollars - 9);
    dollars--
  ) {
    options.push({
      points: dollars * input.pointsPerDollarValue,
      amountCents: dollars * 100,
      allowed: true,
      minSubtotalCents: minSubtotalCentsFor(
        dollars * 100,
        input.maxPercentOfOrder ?? null,
      ),
    });
  }
  return options;
}

export interface RedeemPointsInput {
  shopId: string;
  customerGid: string;
  /**
   * For a fixed or free-shipping reward this is the exact points charge.
   * For a percentage reward it is the most the customer will spend — the
   * engine derives the true cost from the sale and charges that instead.
   */
  points: number;
  channel: RedemptionChannel;
  /** Required when the shop's program has a max-percent cap. */
  saleSubtotalCents?: number;
  /** Defaults to a fixed-amount reward (points converted at the program rate). */
  reward?: RewardSpec;
}

/**
 * Reserve points for a redemption. On success the caller (a route) gets a
 * PENDING redemption with its code; for the online channel the route then
 * creates that code in Shopify, and marks the redemption FAILED (returning
 * the points) only if Shopify refuses.
 *
 * Refusals, in the order they are checked:
 * 1. Unknown customer, or points above the balance -> insufficient_points.
 *    The balance check happens before any write, so a refused redemption
 *    leaves no trace in the ledger.
 * 2. Free shipping at the till -> not_available_in_store. A POS sale has
 *    no shipping to discount; the till offers fixed amounts only.
 * 3. The max-percent cap, enforced via the minimum subtotal.
 */
export async function redeemPoints(db: PrismaClient, input: RedeemPointsInput) {
  const { shopId, customerGid, points, channel } = input;
  const reward: RewardSpec = input.reward ?? { kind: "fixed" };

  if (!Number.isInteger(points) || points <= 0) {
    throw new RewardHubError(
      "invalid_request",
      `Redemption points must be a positive integer, got ${points}.`,
    );
  }
  if (channel === "pos" && reward.kind === "free_shipping") {
    throw new RewardHubError(
      "not_available_in_store",
      "Free-shipping rewards cannot be redeemed in store.",
    );
  }

  return db.$transaction(async (tx) => {
    const { version, config } = await getActiveConfig(tx, shopId);

    const customer = await tx.customer.findUnique({
      where: {
        shopId_shopifyCustomerGid: { shopId, shopifyCustomerGid: customerGid },
      },
      select: { id: true, balance: true },
    });
    if (!customer) {
      throw new RewardHubError(
        "customer_not_found",
        `No customer ${customerGid} in shop ${shopId}.`,
      );
    }

    // Work out the money value and the points it costs. A percentage
    // reward is converted to a fixed amount right now, against this sale,
    // and the points cost is derived from that amount — the caller passes
    // the points the customer is willing to spend, and the engine charges
    // exactly what the reward costs (never more, and never a $20 reward
    // for 500 points because a route did the math wrong). A fixed reward
    // is the reverse direction: the points chosen are the charge, and the
    // value follows from the program rate.
    let amountCents: number;
    let pointsToCharge: number;
    if (reward.kind === "percent") {
      if (input.saleSubtotalCents === undefined) {
        throw new RewardHubError(
          "missing_subtotal",
          "A percentage reward needs the sale subtotal.",
        );
      }
      if (!Number.isInteger(reward.percent) || reward.percent <= 0 || reward.percent > 100) {
        throw new RewardHubError(
          "invalid_request",
          `Percentage reward must be between 1 and 100, got ${reward.percent}.`,
        );
      }
      amountCents = percentRewardAmountCents(input.saleSubtotalCents, reward.percent);
      // Ceiling, not floor: the points charged must cover the full value
      // of the reward. Rounding down would let a customer underpay.
      pointsToCharge = Math.ceil((amountCents * config.pointsPerDollarValue) / 100);
      if (pointsToCharge > points) {
        throw new RewardHubError(
          "insufficient_points",
          `This reward costs ${pointsToCharge} points, the customer offered ${points}.`,
          { balance: customer.balance, required: pointsToCharge, offered: points },
        );
      }
    } else if (reward.kind === "free_shipping") {
      amountCents = 0;
      pointsToCharge = points;
    } else {
      amountCents = pointsToCents(points, config.pointsPerDollarValue);
      pointsToCharge = points;
    }

    if (pointsToCharge > customer.balance) {
      throw new RewardHubError(
        "insufficient_points",
        `Customer has ${customer.balance} points, this redemption costs ${pointsToCharge}.`,
        { balance: customer.balance, requested: pointsToCharge },
      );
    }

    // The cap. A shop that caps points at 50% of an order cannot let a
    // $6 reward onto an $8 sale — the route tells the customer the
    // minimum subtotal instead of silently shrinking their reward.
    if (config.maxPercentOfOrder !== null) {
      if (input.saleSubtotalCents === undefined) {
        throw new RewardHubError(
          "missing_subtotal",
          "This program caps points per order, so the sale subtotal is required.",
        );
      }
      const minSubtotal = minSubtotalCentsFor(amountCents, config.maxPercentOfOrder);
      if (amountCents > 0 && input.saleSubtotalCents < minSubtotal) {
        throw new RewardHubError(
          "max_percent_exceeded",
          `This reward needs a sale of at least $${(minSubtotal / 100).toFixed(2)}.`,
          { amountCents, minSubtotalCents: minSubtotal },
        );
      }
    }

    const now = new Date();
    const code = channel === "pos" ? generatePosHoldRef() : generateDiscountCode();
    const redemption = await tx.redemption.create({
      data: {
        shopId,
        customerId: customer.id,
        points: pointsToCharge,
        amountCents,
        discountCode: code,
        status: "PENDING",
        channel,
        expiresAt: expiryForChannel(channel, config, now),
      },
    });

    // The reservation itself: points leave the balance now, not when the
    // code is used. The ledger row's key names the redemption, so a
    // retried request can never reserve the same points twice.
    await tx.ledgerEntry.create({
      data: {
        shopId,
        customerId: customer.id,
        type: "REDEEM",
        points: -pointsToCharge,
        idempotencyKey: `redeem:${redemption.id}`,
        configVersion: version,
        metadata: {
          redemptionId: redemption.id,
          channel,
          rewardKind: reward.kind,
          amountCents,
        } as Prisma.InputJsonValue,
      },
    });

    await tx.customer.update({
      where: { id: customer.id },
      data: { balance: { decrement: pointsToCharge } },
    });

    return redemption;
  });
}

export interface SettlePosRedemptionInput {
  shopId: string;
  redemptionId: string;
  outcome: "used" | "cancel";
}

export interface SettlePosRedemptionResult {
  redemption: { id: string; status: string };
  /** False when the hold was already settled or had expired. */
  settled: boolean;
  reason?: string;
}

/**
 * Settle a POS hold from the till. "used" means the sale went through
 * with the discount applied — the points stay spent. "cancel" means the
 * sale was abandoned — the points come back via a REDEEM_REVERSAL row.
 *
 * Already-settled holds return their current state instead of throwing:
 * a double-tap on the till must not error the sale. An expired hold is
 * settled as expired (points returned) rather than failing the operator.
 */
export async function settlePosRedemption(
  db: PrismaClient,
  input: SettlePosRedemptionInput,
): Promise<SettlePosRedemptionResult> {
  return db.$transaction(async (tx) => {
    const redemption = await tx.redemption.findUnique({
      where: { id: input.redemptionId },
    });
    if (!redemption || redemption.shopId !== input.shopId) {
      throw new RewardHubError(
        "redemption_not_found",
        `No redemption ${input.redemptionId} in shop ${input.shopId}.`,
      );
    }
    if (redemption.channel !== "pos") {
      throw new RewardHubError(
        "invalid_channel",
        "Only POS holds can be settled at the till.",
      );
    }
    if (redemption.status !== "PENDING") {
      return {
        redemption: { id: redemption.id, status: redemption.status },
        settled: false,
        reason: `already-${redemption.status.toLowerCase()}`,
      };
    }

    if (redemption.expiresAt.getTime() <= Date.now()) {
      await expireOneRedemption(tx, redemption);
      return {
        redemption: { id: redemption.id, status: "EXPIRED" },
        settled: false,
        reason: "expired",
      };
    }

    if (input.outcome === "used") {
      const updated = await tx.redemption.update({
        where: { id: redemption.id },
        data: { status: "USED", usedAt: new Date() },
        select: { id: true, status: true },
      });
      return { redemption: updated, settled: true };
    }

    await expireOneRedemption(tx, redemption, "pos_cancelled");
    return {
      redemption: { id: redemption.id, status: "EXPIRED" },
      settled: true,
      reason: "cancelled",
    };
  });
}

export interface FailRedemptionInput {
  shopId: string;
  redemptionId: string;
  /** Recorded on the reversal row. Defaults to "discount_creation_failed". */
  reason?: string;
}

/**
 * Fail a PENDING redemption and return its points — the path taken when
 * Shopify refuses to create the discount code. The points were reserved
 * when the redemption was created, so a failed code must not leave them
 * spent: the customer gets them back via a REDEEM_REVERSAL row, and the
 * redemption is marked FAILED (not EXPIRED — the code never existed).
 *
 * Already-settled redemptions return their current state instead of
 * throwing: a retried failure report must not error the caller.
 */
export async function failRedemption(
  db: PrismaClient,
  input: FailRedemptionInput,
): Promise<{ failed: boolean; status: string }> {
  return db.$transaction(async (tx) => {
    const redemption = await tx.redemption.findUnique({
      where: { id: input.redemptionId },
    });
    if (!redemption || redemption.shopId !== input.shopId) {
      throw new RewardHubError(
        "redemption_not_found",
        `No redemption ${input.redemptionId} in shop ${input.shopId}.`,
      );
    }
    if (redemption.status !== "PENDING") {
      return { failed: false, status: redemption.status };
    }
    await expireOneRedemption(
      tx,
      redemption,
      input.reason ?? "discount_creation_failed",
      "FAILED",
    );
    return { failed: true, status: "FAILED" };
  });
}

/**
 * Expire one pending redemption and return its points. Shared by the
 * settle path and the sweep, so a hold expires exactly one way no matter
 * which code path finds it first. The reversal row's key names the
 * redemption, so a concurrent sweep and settle can never return the
 * points twice.
 */
async function expireOneRedemption(
  tx: Prisma.TransactionClient,
  redemption: {
    id: string;
    shopId: string;
    customerId: string;
    points: number;
  },
  reason = "expired",
  targetStatus: "EXPIRED" | "FAILED" = "EXPIRED",
) {
  const existing = await tx.ledgerEntry.findUnique({
    where: {
      shopId_idempotencyKey: {
        shopId: redemption.shopId,
        idempotencyKey: `redeem-reversal:${redemption.id}`,
      },
    },
    select: { id: true },
  });

  await tx.redemption.update({
    where: { id: redemption.id },
    data: { status: targetStatus },
  });

  if (!existing) {
    const { version } = await getActiveConfigVersion(tx, redemption.shopId);
    await tx.ledgerEntry.create({
      data: {
        shopId: redemption.shopId,
        customerId: redemption.customerId,
        type: "REDEEM_REVERSAL",
        points: redemption.points,
        idempotencyKey: `redeem-reversal:${redemption.id}`,
        configVersion: version,
        metadata: {
          redemptionId: redemption.id,
          reason,
        } as Prisma.InputJsonValue,
      },
    });
    await tx.customer.update({
      where: { id: redemption.customerId },
      data: { balance: { increment: redemption.points } },
    });
  }
}

/**
 * Sweep expired PENDING redemptions (online codes and POS holds alike)
 * and return their points. The admin dashboard runs this on load; a
 * scheduled job could do the same. Returns how many were expired and how
 * many points went back, so the caller can log it.
 */
export async function expireDueRedemptions(
  db: PrismaClient,
  shopId: string,
  now = new Date(),
): Promise<{ expiredCount: number; returnedPoints: number }> {
  const due = await db.redemption.findMany({
    where: { shopId, status: "PENDING", expiresAt: { lt: now } },
    select: { id: true, shopId: true, customerId: true, points: true },
  });

  let returnedPoints = 0;
  for (const redemption of due) {
    await db.$transaction(async (tx) => {
      await expireOneRedemption(tx, redemption);
    });
    returnedPoints += redemption.points;
  }
  return { expiredCount: due.length, returnedPoints };
}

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
