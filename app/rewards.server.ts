/**
 * Adapter between the pure rules engine (./engine) and Postgres.
 *
 * Concurrency model: every write that changes a customer's points first locks that
 * customer's row (SELECT ... FOR UPDATE), then checks idempotency keys, then inserts.
 * Two requests for the same customer therefore serialize, and duplicates are skipped
 * (not errors), even when one event produces several grants.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "./db.server";
import {
  ProgramConfigSchema,
  computeEarn,
  computeRefundReversal,
  spendPreset,
  type EarnEvent,
  type ProgramConfig,
} from "./engine";

export type Tx = Prisma.TransactionClient;

// ---------------------------------------------------------------- shop + config

/**
 * Race-proof get-or-create. Prisma's upsert is not atomic under concurrent first requests
 * (duplicate webhooks do arrive together), so use INSERT ... ON CONFLICT.
 */
export async function getOrCreateShop(domain: string) {
  await prisma.$executeRaw`
    INSERT INTO "Shop" (id, domain, active) VALUES (${`s_${randomUUID()}`}, ${domain}, true)
    ON CONFLICT (domain) DO UPDATE SET active = true`;
  return prisma.shop.findUniqueOrThrow({ where: { domain } });
}

/** Race-proof get-or-create for a customer, inside a transaction. */
export async function ensureCustomer(tx: Tx, shopId: string, shopifyCustomerId: string) {
  await tx.$executeRaw`
    INSERT INTO "Customer" (id, "shopId", "shopifyCustomerId") VALUES (${`c_${randomUUID()}`}, ${shopId}, ${shopifyCustomerId})
    ON CONFLICT ("shopId", "shopifyCustomerId") DO NOTHING`;
  return tx.customer.findUniqueOrThrow({ where: { shopId_shopifyCustomerId: { shopId, shopifyCustomerId } } });
}

/** The live program. First use seeds a default (1 point per $1, 100 points = $1). */
export async function getActiveConfig(
  shopId: string,
  opts: { timezone?: string } = {}
): Promise<{ config: ProgramConfig; version: number }> {
  const row = await prisma.programConfig.findFirst({ where: { shopId }, orderBy: { version: "desc" } });
  if (row) return { config: ProgramConfigSchema.parse(row.config), version: row.version };
  const config = await saveConfig(shopId, spendPreset({ timezone: opts.timezone }));
  return { config, version: 1 };
}

/** Validates, then appends a new version. Throws ZodError with per-field paths for the dashboard form. */
export async function saveConfig(shopId: string, input: unknown): Promise<ProgramConfig> {
  const config = ProgramConfigSchema.parse(input);
  for (let attempt = 0; attempt < 3; attempt++) {
    const last = await prisma.programConfig.findFirst({ where: { shopId }, orderBy: { version: "desc" } });
    try {
      await prisma.programConfig.create({
        data: { shopId, version: (last?.version ?? 0) + 1, config: config as unknown as Prisma.InputJsonValue },
      });
      return config;
    } catch (e) {
      if ((e as { code?: string })?.code !== "P2002") throw e; // two saves raced for the same version: retry
    }
  }
  throw new Error("Could not save program config");
}

export async function getConfigVersion(shopId: string): Promise<number> {
  const row = await prisma.programConfig.findFirst({ where: { shopId }, orderBy: { version: "desc" }, select: { version: true } });
  return row?.version ?? 0;
}

// ---------------------------------------------------------------- locking helper

export const lockCustomer = (tx: Tx, customerId: string) =>
  tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${customerId} FOR UPDATE`;

// ---------------------------------------------------------------- earning

export async function applyEarnEvent(shopDomain: string, event: EarnEvent) {
  const shop = await getOrCreateShop(shopDomain);
  const { config, version } = await getActiveConfig(shop.id);
  const result = computeEarn(config, event);
  let awardedPoints = 0;
  if (result.grants.length === 0) return { ...result, awardedPoints };

  await prisma.$transaction(async (tx) => {
    const customer = await ensureCustomer(tx, shop.id, event.customer.id);
    await lockCustomer(tx, customer.id);

    const existing = await tx.ledgerEntry.findMany({
      where: { shopId: shop.id, idempotencyKey: { in: result.grants.map((g) => g.idempotencyKey) } },
      select: { idempotencyKey: true },
    });
    const seen = new Set(existing.map((e) => e.idempotencyKey));
    const fresh = result.grants.filter((g) => !seen.has(g.idempotencyKey));
    if (fresh.length === 0) return;

    await tx.ledgerEntry.createMany({
      data: fresh.map((g) => ({
        shopId: shop.id,
        customerId: customer.id,
        type: "EARN" as const,
        points: g.points,
        orderId: event.type === "order_paid" ? event.orderId : null,
        ruleId: g.ruleId,
        configVersion: version,
        idempotencyKey: g.idempotencyKey,
        meta: {
          ruleName: g.ruleName,
          basePoints: g.basePoints,
          multiplierBp: g.multiplierBp,
          spendBasisMinor: g.spendBasisMinor ?? null,
          refundBasisMinor: result.orderSubtotalMinor ?? null,
        },
      })),
    });
    awardedPoints = fresh.reduce((s, g) => s + g.points, 0);
    await tx.customer.update({ where: { id: customer.id }, data: { balance: { increment: awardedPoints } } });
  });
  return { ...result, awardedPoints };
}

// ---------------------------------------------------------------- refunds

export async function applyRefund(
  shopDomain: string,
  refund: { orderId: string; refundId: string; refundedMinor: number }
) {
  const shop = await prisma.shop.findUnique({ where: { domain: shopDomain } });
  if (!shop) return;
  const { config } = await getActiveConfig(shop.id);

  await prisma.$transaction(async (tx) => {
    const earns = await tx.ledgerEntry.findMany({
      where: { shopId: shop.id, orderId: refund.orderId, type: "EARN" },
    });
    if (earns.length === 0) return;
    await lockCustomer(tx, earns[0]!.customerId);

    let totalReversed = 0;
    for (const earn of earns) {
      const key = `refund:${refund.refundId}:${earn.id}`;
      if (await tx.ledgerEntry.findUnique({ where: { shopId_idempotencyKey: { shopId: shop.id, idempotencyKey: key } } })) {
        continue; // this refund was already processed
      }
      const prior = await tx.ledgerEntry.findMany({
        where: { shopId: shop.id, type: "REFUND_REVERSAL", reversesEntryId: earn.id },
      });
      const alreadyReversedPoints = -prior.reduce((s, p) => s + p.points, 0);
      const refundedBeforeMinor = prior.reduce((s, p) => s + Number((p.meta as { refundedMinor?: number } | null)?.refundedMinor ?? 0), 0);
      const basisMinor = Number((earn.meta as { refundBasisMinor?: number } | null)?.refundBasisMinor ?? 0);

      const points = computeRefundReversal({
        policy: config.refunds.policy,
        earnedPoints: earn.points,
        basisMinor,
        refundedMinor: refund.refundedMinor,
        refundedBeforeMinor,
        alreadyReversedPoints,
      });
      // Record the refund even when 0 points reverse, so later partial refunds see the cumulative amount.
      await tx.ledgerEntry.create({
        data: {
          shopId: shop.id,
          customerId: earn.customerId,
          type: "REFUND_REVERSAL",
          points: -points,
          orderId: refund.orderId,
          ruleId: earn.ruleId,
          reversesEntryId: earn.id,
          idempotencyKey: key,
          meta: { refundedMinor: refund.refundedMinor, refundId: refund.refundId },
        },
      });
      totalReversed += points;
    }
    if (totalReversed > 0) {
      await tx.customer.update({ where: { id: earns[0]!.customerId }, data: { balance: { decrement: totalReversed } } });
    }
  });
}

// ---------------------------------------------------------------- manual adjustments

export type AdjustResult = { ok: true; balance: number } | { ok: false; reason: "would_go_negative" | "invalid" | "not_found" };

/** Merchant gives or removes points by hand. `requestId` makes double submits harmless. */
export async function applyAdjustment(args: {
  shopId: string;
  customerId: string;
  points: number;
  reason: string;
  requestId: string;
}): Promise<AdjustResult> {
  if (!Number.isInteger(args.points) || args.points === 0 || Math.abs(args.points) > 1_000_000) {
    return { ok: false, reason: "invalid" };
  }
  return prisma.$transaction(async (tx) => {
    const customer = await tx.customer.findFirst({ where: { id: args.customerId, shopId: args.shopId } });
    if (!customer) return { ok: false, reason: "not_found" } as const;
    await lockCustomer(tx, customer.id);

    const key = `adjust:${args.requestId}`;
    const dup = await tx.ledgerEntry.findUnique({ where: { shopId_idempotencyKey: { shopId: args.shopId, idempotencyKey: key } } });
    const fresh = await tx.customer.findUniqueOrThrow({ where: { id: customer.id } });
    if (dup) return { ok: true, balance: fresh.balance } as const;
    if (fresh.balance + args.points < 0) return { ok: false, reason: "would_go_negative" } as const;

    await tx.ledgerEntry.create({
      data: {
        shopId: args.shopId,
        customerId: customer.id,
        type: "ADJUST",
        points: args.points,
        idempotencyKey: key,
        meta: { reason: args.reason.slice(0, 200) },
      },
    });
    const updated = await tx.customer.update({ where: { id: customer.id }, data: { balance: { increment: args.points } } });
    return { ok: true, balance: updated.balance } as const;
  });
}
