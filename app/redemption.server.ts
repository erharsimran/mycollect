/**
 * Points -> Shopify discount code.
 *
 * Reserve-first: points are deducted (inside a locked transaction) BEFORE the code is created,
 * so a customer can never hold a code they didn't pay for. If Shopify refuses, the points go back.
 * Unused codes are swept after they expire and the points returned.
 */
import { randomBytes } from "node:crypto";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import prisma from "./db.server";
import { computeRedemption, codeFromBytes, type RedeemRequest, type RedeemError, type DiscountSpec } from "./engine";
import { ensureCustomer, getActiveConfig, getOrCreateShop, lockCustomer, type Tx } from "./rewards.server";
import { createDiscountCode, getCodeUsage } from "./shopify-helpers.server";

export type RedeemOutcome =
  | { ok: true; code: string; pointsSpent: number; balance: number; expiresAt: string; discountType: string; amountMinor: number | null }
  | { ok: false; reason: RedeemError | "discount_creation_failed" | "request_failed_earlier" | "not_available_in_store" };

/**
 * In-store (POS) redemptions have no Shopify discount code: the cashier app applies a manual cart
 * discount named after our code. Points are held this long while the sale is rung up.
 */
const POS_HOLD_MINUTES = 180;

/** Grace before sweeping: an order placed right at expiry may not have reached us yet. */
const SWEEP_GRACE_MS = 15 * 60_000;

export async function redeemPoints(
  admin: AdminApiContext,
  args: {
    shopDomain: string;
    customerGid: string;
    requestId: string;
    request: RedeemRequest;
    cartSubtotalMinor: number;
    shippingMinor: number;
    decimals: number;
    /** "pos" = in-store: no Shopify code is created; fixed-amount discounts only. */
    channel?: "online" | "pos";
  }
): Promise<RedeemOutcome> {
  const pos = args.channel === "pos";
  const shop = await getOrCreateShop(args.shopDomain);
  const { config } = await getActiveConfig(shop.id);

  // ---- 1. reserve points + record the redemption, atomically
  const reserved = await prisma.$transaction(async (tx) => {
    const customer = await ensureCustomer(tx, shop.id, args.customerGid);
    await lockCustomer(tx, customer.id);

    const prior = await tx.redemption.findUnique({ where: { shopId_requestId: { shopId: shop.id, requestId: args.requestId } } });
    if (prior) return { kind: "existing" as const, prior, balance: (await tx.customer.findUniqueOrThrow({ where: { id: customer.id } })).balance };

    const fresh = await tx.customer.findUniqueOrThrow({ where: { id: customer.id } });
    if (pos && args.request.kind === "catalog") {
      const item = config.redemption.catalog.find((i) => i.id === (args.request as { rewardId: string }).rewardId);
      if (item?.type === "free_shipping") return { kind: "rejected" as const, reason: "not_available_in_store" as const };
    }
    const result = computeRedemption(config, args.request, {
      balance: fresh.balance,
      cartSubtotalMinor: args.cartSubtotalMinor,
      shippingMinor: args.shippingMinor,
    });
    if (!result.ok) return { kind: "rejected" as const, reason: result.reason };

    let discount: DiscountSpec = result.discount;
    if (pos) {
      // The cashier app can only apply a fixed amount to the sale, and there is no shipping in store.
      if (discount.type === "free_shipping") return { kind: "rejected" as const, reason: "not_available_in_store" as const };
      if (discount.type === "percentage") discount = { type: "fixed_amount", amountMinor: discount.estimatedMinor };
    }
    const holdMinutes = pos ? POS_HOLD_MINUTES : config.redemption.codeTtlMinutes;
    const expiresAt = new Date(Date.now() + holdMinutes * 60_000);
    const amountMinor = discount.type === "fixed_amount" ? discount.amountMinor : discount.estimatedMinor;
    const redemption = await tx.redemption.create({
      data: {
        shopId: shop.id,
        customerId: customer.id,
        requestId: args.requestId,
        code: codeFromBytes(randomBytes(10)),
        points: result.pointsToSpend,
        discountType: discount.type,
        amountMinor,
        expiresAt,
      },
    });
    await tx.ledgerEntry.create({
      data: {
        shopId: shop.id,
        customerId: customer.id,
        type: "REDEEM",
        points: -result.pointsToSpend,
        idempotencyKey: `redeem:${args.requestId}`,
        meta: { redemptionId: redemption.id, code: redemption.code, discountType: discount.type, amountMinor, channel: pos ? "pos" : "online" },
      },
    });
    const updated = await tx.customer.update({ where: { id: customer.id }, data: { balance: { decrement: result.pointsToSpend } } });
    return { kind: "reserved" as const, redemption, discount, balance: updated.balance };
  });

  if (reserved.kind === "rejected") return { ok: false, reason: reserved.reason };

  if (reserved.kind === "existing") {
    // Same request id again (double click / retry): return the same code instead of making another.
    if (reserved.prior.status === "FAILED") return { ok: false, reason: "request_failed_earlier" };
    return {
      ok: true,
      code: reserved.prior.code,
      pointsSpent: reserved.prior.points,
      balance: reserved.balance,
      expiresAt: reserved.prior.expiresAt.toISOString(),
      discountType: reserved.prior.discountType,
      amountMinor: reserved.prior.amountMinor,
    };
  }

  // ---- 2. create the code in Shopify; on failure give the points back
  const { redemption } = reserved;
  if (pos) {
    return {
      ok: true,
      code: redemption.code,
      pointsSpent: redemption.points,
      balance: reserved.balance,
      expiresAt: redemption.expiresAt.toISOString(),
      discountType: redemption.discountType,
      amountMinor: redemption.amountMinor,
    };
  }
  const spec: DiscountSpec = reserved.discount;
  const cfg = config.redemption;
  // Enforce "max % of order" at checkout too: Shopify refuses the code on a cart that's too small.
  const minSubtotalMinor =
    args.request.kind === "rate" && cfg.maxPercentOfOrderBp < 10000 && spec.type === "fixed_amount"
      ? Math.ceil((spec.amountMinor * 10000) / cfg.maxPercentOfOrderBp)
      : undefined;

  try {
    const { discountId } = await createDiscountCode(admin, spec, {
      code: redemption.code,
      title: `RewardHub ${redemption.code}`,
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: redemption.expiresAt.toISOString(),
      customerGid: args.customerGid,
      decimals: args.decimals,
      minSubtotalMinor,
    });
    await prisma.redemption.update({ where: { id: redemption.id }, data: { shopifyDiscountId: discountId } });
  } catch (e) {
    console.error("[redeem] discount creation failed, returning points", e);
    await returnPoints(redemption.id, "FAILED", `redeem-fail:${args.requestId}`);
    return { ok: false, reason: "discount_creation_failed" };
  }

  return {
    ok: true,
    code: redemption.code,
    pointsSpent: redemption.points,
    balance: reserved.balance,
    expiresAt: redemption.expiresAt.toISOString(),
    discountType: redemption.discountType,
    amountMinor: redemption.amountMinor,
  };
}

/** PENDING -> FAILED/EXPIRED exactly once, returning the reserved points. Safe to call repeatedly. */
async function returnPoints(redemptionId: string, to: "FAILED" | "EXPIRED", ledgerKey: string, reason?: string) {
  await prisma.$transaction(async (tx: Tx) => {
    const r = await tx.redemption.findUnique({ where: { id: redemptionId } });
    if (!r) return;
    await lockCustomer(tx, r.customerId);
    // The status flip is the guard: only one caller can move PENDING away.
    const flipped = await tx.redemption.updateMany({ where: { id: redemptionId, status: "PENDING" }, data: { status: to } });
    if (flipped.count === 0) return;
    await tx.ledgerEntry.create({
      data: {
        shopId: r.shopId,
        customerId: r.customerId,
        type: "REDEEM_REVERSAL",
        points: r.points,
        idempotencyKey: ledgerKey,
        meta: { redemptionId: r.id, code: r.code, reason: reason ?? (to === "FAILED" ? "discount creation failed" : "code expired unused") },
      },
    });
    await tx.customer.update({ where: { id: r.customerId }, data: { balance: { increment: r.points } } });
  });
}

/** Called from the orders/paid webhook: codes used on an order are final, their points stay spent. */
export async function markRedemptionsUsed(shopDomain: string, codes: string[], orderId: string) {
  const clean = codes.map((c) => String(c).trim().toUpperCase()).filter((c) => c.startsWith("RH-"));
  if (clean.length === 0) return 0;
  const shop = await prisma.shop.findUnique({ where: { domain: shopDomain } });
  if (!shop) return 0;
  const res = await prisma.redemption.updateMany({
    where: { shopId: shop.id, code: { in: clean }, status: "PENDING" },
    data: { status: "USED", usedOrderId: orderId },
  });
  return res.count;
}

/**
 * Returns points for codes that expired unused. Asks Shopify first, so a code that WAS used
 * (but whose webhook we missed) is marked used instead of refunded.
 */
export async function sweepExpiredRedemptions(admin: AdminApiContext, shopDomain: string, limit = 25) {
  const shop = await prisma.shop.findUnique({ where: { domain: shopDomain } });
  if (!shop) return { refunded: 0, markedUsed: 0 };
  const due = await prisma.redemption.findMany({
    where: { shopId: shop.id, status: "PENDING", expiresAt: { lt: new Date(Date.now() - SWEEP_GRACE_MS) } },
    take: limit,
    orderBy: { expiresAt: "asc" },
  });
  let refunded = 0;
  let markedUsed = 0;
  for (const r of due) {
    try {
      const usage = await getCodeUsage(admin, r.code);
      if (usage.found && usage.usageCount > 0) {
        const res = await prisma.redemption.updateMany({ where: { id: r.id, status: "PENDING" }, data: { status: "USED" } });
        markedUsed += res.count;
      } else {
        await returnPoints(r.id, "EXPIRED", `redeem-expire:${r.id}`);
        refunded += 1;
      }
    } catch (e) {
      console.error("[sweep] could not check code, leaving it pending", r.code, e);
    }
  }
  return { refunded, markedUsed };
}

const lastSweep = new Map<string, number>();

/**
 * Sweep at most once a minute per shop. Called from storefront balance requests and the dashboard,
 * so points held by expired codes come back without any cron job.
 */
export async function maybeSweep(admin: AdminApiContext, shopDomain: string, everyMs = 60_000) {
  if (Date.now() - (lastSweep.get(shopDomain) ?? 0) < everyMs) return;
  lastSweep.set(shopDomain, Date.now());
  try {
    await sweepExpiredRedemptions(admin, shopDomain);
  } catch (e) {
    console.error("[sweep]", e);
  }
}

/**
 * Cashier closes out an in-store redemption: "used" keeps the points spent, "cancel" returns them.
 * Only for code-less (POS) redemptions; online codes are settled by Shopify's own usage count.
 */
export async function settlePosRedemption(
  shopId: string,
  redemptionId: string,
  action: "used" | "cancel"
): Promise<{ ok: true } | { ok: false; reason: "not_found" | "online_code" | "already_settled" }> {
  const r = await prisma.redemption.findFirst({ where: { id: redemptionId, shopId } });
  if (!r) return { ok: false, reason: "not_found" };
  if (r.shopifyDiscountId) return { ok: false, reason: "online_code" };
  if (r.status !== "PENDING") return { ok: false, reason: "already_settled" };
  if (action === "used") {
    const res = await prisma.redemption.updateMany({ where: { id: r.id, status: "PENDING" }, data: { status: "USED" } });
    return res.count === 1 ? { ok: true } : { ok: false, reason: "already_settled" };
  }
  await returnPoints(r.id, "EXPIRED", `redeem-cancel:${r.id}`, "cancelled at the counter");
  return { ok: true };
}
