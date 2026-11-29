/**
 * End-to-end check of the points ledger, redemption and refund logic against a REAL Postgres,
 * with a fake Shopify Admin API. Safe to run on a dev database: it uses a throwaway shop
 * and deletes it (cascading) when done.
 *
 *   npx tsx --env-file=.env scripts/db-check.ts
 */
import { PrismaClient } from "@prisma/client";
import type { EarnEvent } from "../app/engine";

// Optional: engine-less client (used where Prisma's binary engine can't be downloaded).
if (process.env.RH_TEST_PG_ADAPTER) {
  const adapterModule = "@prisma/adapter-pg"; // not a dependency of the app; only needed in engine-less sandboxes
  const { PrismaPg } = await import(adapterModule);
  (globalThis as any).prismaGlobal = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) } as any);
}

const { default: prisma } = await import("../app/db.server");
const R = await import("../app/rewards.server");
const D = await import("../app/redemption.server");

const shopDomain = `rh-check-${Date.now()}.myshopify.com`;
let failures = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + JSON.stringify(extra)}`);
};

const cust = (n: number) => `gid://shopify/Customer/${n}`;
const order = (id: string, customer: string, dollars: number, at = new Date().toISOString()): EarnEvent =>
  ({
    type: "order_paid",
    orderId: `gid://shopify/Order/${id}`,
    occurredAt: at,
    channel: "online",
    customer: { id: customer, tags: [] },
    lines: [{ id: "l", collectionIds: [], tags: [], grossMinor: dollars * 100, discountMinor: 0, taxMinor: 0 }],
    shippingMinor: 0,
    isFirstOrder: false,
  });
const balanceOf = async (shopId: string, c: string) =>
  (await prisma.customer.findUnique({ where: { shopId_shopifyCustomerId: { shopId, shopifyCustomerId: c } } }))?.balance ?? 0;

function mockAdmin(opts: { failCreate?: boolean; usage?: Record<string, number> } = {}) {
  const calls: { query: string; variables: any }[] = [];
  return {
    calls,
    graphql: async (query: string, o?: { variables?: any }) => {
      calls.push({ query, variables: o?.variables });
      let body: unknown;
      if (query.includes("discountCode")) {
        const key = query.includes("discountCodeFreeShippingCreate") ? "discountCodeFreeShippingCreate" : "discountCodeBasicCreate";
        body = opts.failCreate
          ? { data: { [key]: { codeDiscountNode: null, userErrors: [{ message: "boom" }] } } }
          : { data: { [key]: { codeDiscountNode: { id: `gid://shopify/DiscountCodeNode/${calls.length}` }, userErrors: [] } } };
      } else {
        const n = opts.usage?.[o?.variables?.code];
        body = { data: { codeDiscountNodeByCode: n === undefined ? null : { codeDiscount: { asyncUsageCount: n } } } };
      }
      return { json: async () => body };
    },
  } as any;
}

try {
  const shop = await R.getOrCreateShop(shopDomain);

  // ---------------------------------------------------------------- earning
  const { config } = await R.getActiveConfig(shop.id);
  check("default program seeded (1 pt per $1)", config.earnRules[0]?.id === "spend");

  await R.applyEarnEvent(shopDomain, order("1", cust(1), 50));
  check("$50 order earns 50", (await balanceOf(shop.id, cust(1))) === 50);

  await R.applyEarnEvent(shopDomain, order("1", cust(1), 50));
  check("replayed webhook is ignored", (await balanceOf(shop.id, cust(1))) === 50);

  await Promise.all(Array.from({ length: 8 }, () => R.applyEarnEvent(shopDomain, order("2", cust(2), 30))));
  check("8 concurrent duplicates of one order credit once", (await balanceOf(shop.id, cust(2))) === 30, await balanceOf(shop.id, cust(2)));

  await Promise.all(Array.from({ length: 10 }, (_, i) => R.applyEarnEvent(shopDomain, order(`par-${i}`, cust(3), 10))));
  check("10 concurrent different orders all credit (100)", (await balanceOf(shop.id, cust(3))) === 100, await balanceOf(shop.id, cust(3)));

  // custom rules: visit once/day + weekend double
  await R.saveConfig(shop.id, {
    timezone: "America/Toronto",
    earnRules: [
      { id: "spend", name: "spend", trigger: "order_paid", reward: { type: "per_currency", rate: { points: 1, perMinor: 100 } } },
      { id: "visit", name: "visit", trigger: "visit", reward: { type: "flat", points: 5 } },
      { id: "wk", name: "weekend x2", trigger: "order_paid", conditions: { daysOfWeek: [0, 6] }, reward: { type: "multiplier", multiplierBp: 20000 } },
    ],
    redemption: { rate: { points: 100, valueMinor: 100 }, minPoints: 100, stepPoints: 100, maxPercentOfOrderBp: 5000 },
  });
  const visit = (c: string, at: string): EarnEvent => ({ type: "visit", occurredAt: at, channel: "online", customer: { id: c, tags: [] } });
  const v1 = await R.applyEarnEvent(shopDomain, visit(cust(4), "2026-11-24T15:00:00Z"));
  const v2 = await R.applyEarnEvent(shopDomain, visit(cust(4), "2026-11-24T20:00:00Z"));
  const v3 = await R.applyEarnEvent(shopDomain, visit(cust(4), "2026-11-25T15:00:00Z"));
  check("visit: +5, same day again +0, next day +5", v1.awardedPoints === 5 && v2.awardedPoints === 0 && v3.awardedPoints === 5, [v1.awardedPoints, v2.awardedPoints, v3.awardedPoints]);

  const sat = await R.applyEarnEvent(shopDomain, order("sat", cust(5), 40, "2026-11-21T15:00:00Z"));
  check("weekend double: $40 on Saturday = 80", sat.awardedPoints === 80, sat.awardedPoints);

  // ---------------------------------------------------------------- refunds
  await R.applyEarnEvent(shopDomain, order("ref", cust(6), 50, "2026-11-25T15:00:00Z")); // Wed: 50
  await R.applyRefund(shopDomain, { orderId: "gid://shopify/Order/ref", refundId: "gid://shopify/Refund/1", refundedMinor: 2000 });
  check("refund $20 of $50 takes back 20", (await balanceOf(shop.id, cust(6))) === 30);
  await R.applyRefund(shopDomain, { orderId: "gid://shopify/Order/ref", refundId: "gid://shopify/Refund/1", refundedMinor: 2000 });
  check("replayed refund ignored", (await balanceOf(shop.id, cust(6))) === 30);
  await R.applyRefund(shopDomain, { orderId: "gid://shopify/Order/ref", refundId: "gid://shopify/Refund/2", refundedMinor: 3000 });
  check("rest of the order refunded -> 0", (await balanceOf(shop.id, cust(6))) === 0);

  // ---------------------------------------------------------------- adjustments
  const c7 = await prisma.customer.findFirstOrThrow({ where: { shopId: shop.id, shopifyCustomerId: cust(3) } });
  const a1 = await R.applyAdjustment({ shopId: shop.id, customerId: c7.id, points: -9999, reason: "x", requestId: "adj-1" });
  check("adjustment below zero rejected", !a1.ok && a1.reason === "would_go_negative");
  const a2 = await R.applyAdjustment({ shopId: shop.id, customerId: c7.id, points: 25, reason: "goodwill", requestId: "adj-2" });
  const a3 = await R.applyAdjustment({ shopId: shop.id, customerId: c7.id, points: 25, reason: "goodwill", requestId: "adj-2" });
  check("adjustment applies once per request id", a2.ok && a3.ok && (await balanceOf(shop.id, cust(3))) === 125);

  // ---------------------------------------------------------------- redemption
  const admin = mockAdmin();
  await R.applyEarnEvent(shopDomain, order("red", cust(8), 6, "2026-11-25T15:00:00Z")); // 6 pts: too few
  await prisma.customer.updateMany({ where: { shopId: shop.id, shopifyCustomerId: cust(8) }, data: { balance: 600 } });
  await prisma.ledgerEntry.create({ data: { shopId: shop.id, customerId: (await prisma.customer.findFirstOrThrow({ where: { shopId: shop.id, shopifyCustomerId: cust(8) } })).id, type: "ADJUST", points: 594, idempotencyKey: "seed-8" } });

  const base = { shopDomain, customerGid: cust(8), cartSubtotalMinor: 20000, shippingMinor: 600, decimals: 2 };
  const r1 = await D.redeemPoints(admin, { ...base, requestId: "req-aaaaaaaa", request: { kind: "rate", points: 600 } });
  check("redeem 600 points -> code, balance 0", r1.ok && r1.pointsSpent === 600 && r1.balance === 0, r1);
  const sent = admin.calls.find((c: any) => c.query.includes("discountCodeBasicCreate"))?.variables?.d;
  check("Shopify got $6.00, one use, locked to the customer", sent?.customerGets?.value?.discountAmount?.amount === "6.00" && sent?.usageLimit === 1 && sent?.customerSelection?.customers?.add?.[0] === cust(8), sent);
  check("50% order cap enforced via minimum subtotal ($12.00)", sent?.minimumRequirement?.subtotal?.greaterThanOrEqualToSubtotal === "12.00", sent?.minimumRequirement);
  const r1b = await D.redeemPoints(admin, { ...base, requestId: "req-aaaaaaaa", request: { kind: "rate", points: 600 } });
  check("same request id returns the same code, no second charge", r1.ok && r1b.ok && r1.code === r1b.code && (await balanceOf(shop.id, cust(8))) === 0, [r1, r1b]);

  // double spend race: 600 points, two different requests at once
  await R.applyAdjustment({ shopId: shop.id, customerId: (await prisma.customer.findFirstOrThrow({ where: { shopId: shop.id, shopifyCustomerId: cust(8) } })).id, points: 600, reason: "top up", requestId: "topup-8" });
  const race = await Promise.all(["req-race-0001", "req-race-0002", "req-race-0003"].map((requestId) => D.redeemPoints(mockAdmin(), { ...base, requestId, request: { kind: "rate", points: 600 } })));
  check("3 simultaneous redemptions of the same 600 points: exactly one wins", race.filter((r) => r.ok).length === 1 && (await balanceOf(shop.id, cust(8))) === 0, race);

  // Shopify failure returns points
  await R.applyAdjustment({ shopId: shop.id, customerId: (await prisma.customer.findFirstOrThrow({ where: { shopId: shop.id, shopifyCustomerId: cust(8) } })).id, points: 300, reason: "top up", requestId: "topup-8b" });
  const bad = await D.redeemPoints(mockAdmin({ failCreate: true }), { ...base, requestId: "req-fail-0001", request: { kind: "rate", points: 300 } });
  check("Shopify refuses code -> points returned", !bad.ok && bad.reason === "discount_creation_failed" && (await balanceOf(shop.id, cust(8))) === 300, bad);
  const again = await D.redeemPoints(mockAdmin(), { ...base, requestId: "req-fail-0001", request: { kind: "rate", points: 300 } });
  check("retrying a failed request id is refused", !again.ok && again.reason === "request_failed_earlier", again);

  // catalog free shipping + code usage + sweep
  await R.saveConfig(shop.id, {
    ...config,
    timezone: "UTC",
    earnRules: [{ id: "spend", name: "spend", trigger: "order_paid", reward: { type: "per_currency", rate: { points: 1, perMinor: 100 } } }],
    redemption: { rate: { points: 100, valueMinor: 100 }, catalog: [{ id: "ship", name: "Free shipping", type: "free_shipping", pointsCost: 100 }] },
  });
  const ship = await D.redeemPoints(admin, { ...base, requestId: "req-ship-0001", request: { kind: "catalog", rewardId: "ship" } });
  check("free shipping reward uses the free-shipping mutation", ship.ok && admin.calls.some((c: any) => c.query.includes("discountCodeFreeShippingCreate")), ship);

  const used = await D.markRedemptionsUsed(shopDomain, [r1.ok ? r1.code.toLowerCase() : "", "NOT-OURS"], "gid://shopify/Order/9");
  check("order using a code marks it USED (case-insensitive)", used === 1);

  // sweep: expired + unused -> refund; expired + used in Shopify -> USED
  const pend = await prisma.redemption.findMany({ where: { shopId: shop.id, status: "PENDING" } });
  const shipRow = pend.find((p) => p.discountType === "free_shipping")!;
  const bal0 = await balanceOf(shop.id, cust(8));
  await prisma.redemption.update({ where: { id: shipRow.id }, data: { expiresAt: new Date(Date.now() - 3600_000) } });
  const s1 = await D.sweepExpiredRedemptions(mockAdmin({ usage: { [shipRow.code]: 0 } }), shopDomain);
  const s2 = await D.sweepExpiredRedemptions(mockAdmin({ usage: { [shipRow.code]: 0 } }), shopDomain);
  check("sweep returns points once", s1.refunded === 1 && s2.refunded === 0 && (await balanceOf(shop.id, cust(8))) === bal0 + 100, [s1, s2]);

  const second = await D.redeemPoints(admin, { ...base, requestId: "req-ship-0002", request: { kind: "catalog", rewardId: "ship" } });
  const secondRow = await prisma.redemption.findFirstOrThrow({ where: { shopId: shop.id, requestId: "req-ship-0002" } });
  await prisma.redemption.update({ where: { id: secondRow.id }, data: { expiresAt: new Date(Date.now() - 3600_000) } });
  const bal1 = await balanceOf(shop.id, cust(8));
  const s3 = await D.sweepExpiredRedemptions(mockAdmin({ usage: { [secondRow.code]: 1 } }), shopDomain);
  check("expired code that Shopify says was used is NOT refunded", second.ok && s3.markedUsed === 1 && s3.refunded === 0 && (await balanceOf(shop.id, cust(8))) === bal1, s3);

  // ---------------------------------------------------------------- in-store (POS) redemption
  const M = await import("../app/shopify-mappers.server");
  await R.saveConfig(shop.id, {
    timezone: "UTC",
    earnRules: [{ id: "spend", name: "spend", trigger: "order_paid", reward: { type: "per_currency", rate: { points: 1, perMinor: 100 } } }],
    redemption: {
      rate: { points: 100, valueMinor: 100 },
      minPoints: 100,
      stepPoints: 100,
      maxPercentOfOrderBp: 5000,
      catalog: [
        { id: "ship", name: "Free shipping", type: "free_shipping", pointsCost: 100 },
        { id: "ten", name: "10% off", type: "percentage", pointsCost: 200, percentBp: 1000 },
      ],
    },
  });
  const c9 = (await prisma.customer.findFirst({ where: { shopId: shop.id, shopifyCustomerId: cust(9) } })) ?? (await R.applyEarnEvent(shopDomain, order("seed9", cust(9), 1)), await prisma.customer.findFirstOrThrow({ where: { shopId: shop.id, shopifyCustomerId: cust(9) } }));
  await R.applyAdjustment({ shopId: shop.id, customerId: c9.id, points: 1500, reason: "seed", requestId: "seed-9" });
  const posAdmin = mockAdmin();
  const posBase = { shopDomain, customerGid: cust(9), cartSubtotalMinor: 20000, shippingMinor: 0, decimals: 2, channel: "pos" as const };

  const p1 = await D.redeemPoints(posAdmin, { ...posBase, requestId: "pos-req-0001", request: { kind: "rate", points: 600 } });
  check("POS: 600 points -> $6.00, fixed amount, no Shopify call", p1.ok && p1.amountMinor === 600 && p1.discountType === "fixed_amount" && posAdmin.calls.length === 0, [p1, posAdmin.calls.length]);
  check("POS: balance down by 600", (await balanceOf(shop.id, cust(9))) === 901, await balanceOf(shop.id, cust(9)));
  const p1b = await D.redeemPoints(posAdmin, { ...posBase, requestId: "pos-req-0001", request: { kind: "rate", points: 600 } });
  check("POS: double tap (same request id) charges once", p1.ok && p1b.ok && p1.code === p1b.code && (await balanceOf(shop.id, cust(9))) === 901);
  const pHold = p1.ok ? await prisma.redemption.findFirstOrThrow({ where: { code: p1.code } }) : null;
  check("POS: points held ~3h, no Shopify discount id", !!pHold && pHold.shopifyDiscountId === null && pHold.expiresAt.getTime() - Date.now() > 170 * 60_000, pHold);

  const pShip = await D.redeemPoints(posAdmin, { ...posBase, requestId: "pos-req-0002", request: { kind: "catalog", rewardId: "ship" } });
  check("POS: free shipping refused, nothing charged", !pShip.ok && pShip.reason === "not_available_in_store" && (await balanceOf(shop.id, cust(9))) === 901, pShip);
  const pPct = await D.redeemPoints(posAdmin, { ...posBase, requestId: "pos-req-0003", request: { kind: "catalog", rewardId: "ten" } });
  check("POS: 10% off becomes a fixed $20.00 on a $200 sale", pPct.ok && pPct.discountType === "fixed_amount" && pPct.amountMinor === 2000 && (await balanceOf(shop.id, cust(9))) === 701, pPct);
  const pCap = await D.redeemPoints(posAdmin, { ...posBase, cartSubtotalMinor: 1000, requestId: "pos-req-0004", request: { kind: "rate", points: 700 } });
  check("POS: $10 sale caps points at 50% ($5.00 = 500 points)", pCap.ok && pCap.pointsSpent === 500 && pCap.amountMinor === 500 && (await balanceOf(shop.id, cust(9))) === 201, pCap);

  // the sale finishes: manual discount named after the code is recognised on the paid order
  const payload = { discount_codes: [], discount_applications: [{ type: "manual", title: `RewardHub ${p1.ok ? p1.code.toLowerCase() : ""}`, value: "6.0" }, { type: "manual", title: "Staff discount" }] };
  const codes = M.redemptionCodesFromPayload(payload);
  check("order payload: our code is found in a manual discount title", p1.ok && codes.length === 1 && codes[0] === p1.code, codes);
  check("order payload: real discount codes are found too", M.redemptionCodesFromPayload({ discount_codes: [{ code: "rh-abcde-fghjk" }] })[0] === "RH-ABCDE-FGHJK");
  const usedPos = await D.markRedemptionsUsed(shopDomain, codes, "gid://shopify/Order/pos1");
  check("POS sale marks the redemption USED", usedPos === 1);

  // cashier buttons
  const pendingId = async (code: string) => (await prisma.redemption.findFirstOrThrow({ where: { code } })).id;
  const balBefore = await balanceOf(shop.id, cust(9));
  const cancel = await D.settlePosRedemption(shop.id, await pendingId(pPct.ok ? pPct.code : ""), "cancel");
  const cancelAgain = await D.settlePosRedemption(shop.id, await pendingId(pPct.ok ? pPct.code : ""), "cancel");
  check("cashier cancel returns the points once", cancel.ok && !cancelAgain.ok && (await balanceOf(shop.id, cust(9))) === balBefore + 200, [cancel, cancelAgain]);
  const done = await D.settlePosRedemption(shop.id, await pendingId(pCap.ok ? pCap.code : ""), "used");
  const cancelUsed = await D.settlePosRedemption(shop.id, await pendingId(pCap.ok ? pCap.code : ""), "cancel");
  check("a finished sale can't be cancelled afterwards", done.ok && !cancelUsed.ok && cancelUsed.reason === "already_settled", [done, cancelUsed]);
  const online = await prisma.redemption.findFirst({ where: { shopId: shop.id, shopifyDiscountId: { not: null } } });
  const settleOnline = online ? await D.settlePosRedemption(shop.id, online.id, "cancel") : null;
  check("online codes can't be settled from the counter", !!settleOnline && !settleOnline.ok && settleOnline.reason === "online_code", settleOnline);

  // a POS hold that nobody finished comes back after it expires
  const stale = await D.redeemPoints(posAdmin, { ...posBase, requestId: "pos-req-0005", request: { kind: "rate", points: 100 } });
  const staleId = await pendingId(stale.ok ? stale.code : "");
  await prisma.redemption.update({ where: { id: staleId }, data: { expiresAt: new Date(Date.now() - 3600_000) } });
  const balStale = await balanceOf(shop.id, cust(9));
  const swept = await D.sweepExpiredRedemptions(mockAdmin(), shopDomain);
  check("abandoned in-store hold is returned after it expires", stale.ok && swept.refunded >= 1 && (await balanceOf(shop.id, cust(9))) === balStale + 100, [swept, balStale]);

  // ---------------------------------------------------------------- global invariant
  const customers = await prisma.customer.findMany({ where: { shopId: shop.id } });
  let drift = 0;
  for (const c of customers) {
    const sum = await prisma.ledgerEntry.aggregate({ where: { customerId: c.id }, _sum: { points: true } });
    if ((sum._sum.points ?? 0) !== c.balance) drift++;
  }
  check(`ledger sum == cached balance for all ${customers.length} customers`, drift === 0, { drift });
} finally {
  await prisma.shop.deleteMany({ where: { domain: shopDomain } });
  await prisma.$disconnect();
}
console.log(failures ? `\n${failures} FAILED` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
