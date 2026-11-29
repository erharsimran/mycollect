// Database-backed checks for the RewardHub engine — real Postgres rows.
// Run: npx tsx scripts/db-check.ts
// Everything runs against a throwaway shop row that is deleted at the end,
// so the check is safe to re-run. A failure here means the engine and the
// database disagree — the ledger, the cached balance, or a uniqueness
// constraint is not doing its job.

import { readFileSync } from "node:fs";
import { Prisma } from "@prisma/client";

// Prisma Client reads DATABASE_URL from process.env, and nothing loads
// .env for a bare script — so this file does it itself, ten lines, no
// new dependency. (The app server loads .env through the Shopify CLI.)
for (const line of readFileSync(new URL("../.env", import.meta.url), "utf8").split("\n")) {
  const match = /^([A-Z_]+)=(?:"([^"]*)"|(.*))$/.exec(line.trim());
  if (match && process.env[match[1]] === undefined) {
    process.env[match[1]] = match[2] ?? match[3] ?? "";
  }
}

const { default: prisma } = await import("../app/db.server");
const {
  ensureShop,
  getActiveConfig,
  saveConfig,
  defaultProgramConfig,
  earnForOrder,
  refundForOrder,
  redeemPoints,
  settlePosRedemption,
  expireDueRedemptions,
  RewardHubError,
} = await import("../app/engine/index");

const SHOP = "engine-check-test.myshopify.com";
const CUSTOMER_A = "gid://shopify/Customer/1001";
const CUSTOMER_B = "gid://shopify/Customer/1002";
const CUSTOMER_C = "gid://shopify/Customer/1003";
const ORDER_1 = "gid://shopify/Order/5001";
const ORDER_2 = "gid://shopify/Order/5002";

let passed = 0;
let failed = 0;

function check(name: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    passed++;
    console.log(`  PASS ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function checkThrows(
  name: string,
  fn: () => Promise<unknown>,
  code: string,
): Promise<void> {
  try {
    await fn();
    failed++;
    console.log(`  FAIL ${name}: expected error ${code}, got a result`);
  } catch (error) {
    if (error instanceof RewardHubError && error.code === code) {
      passed++;
      console.log(`  PASS ${name}`);
    } else {
      failed++;
      console.log(
        `  FAIL ${name}: expected error ${code}, got ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function balanceOf(customerGid: string): Promise<number> {
  const row = await prisma.customer.findUniqueOrThrow({
    where: { shopId_shopifyCustomerGid: { shopId: (await shop).id, shopifyCustomerGid: customerGid } },
    select: { balance: true },
  });
  return row.balance;
}

async function ledgerSum(customerGid: string): Promise<number> {
  const customer = await prisma.customer.findUniqueOrThrow({
    where: { shopId_shopifyCustomerGid: { shopId: (await shop).id, shopifyCustomerGid: customerGid } },
    select: { id: true },
  });
  const rows = await prisma.ledgerEntry.findMany({
    where: { customerId: customer.id },
    select: { points: true },
  });
  return rows.reduce((sum, row) => sum + row.points, 0);
}

let shop: Promise<{ id: string }>;

try {
  const created = await ensureShop(prisma, SHOP, "Engine Check Shop");
  shop = Promise.resolve(created);

  console.log("db-check: shop and config");
  const active1 = await getActiveConfig(prisma, created.id);
  check("first config is v1 with 1 pt/$1", { v: active1.version, p: active1.config.pointsPerDollar }, { v: 1, p: 1 });
  await saveConfig(prisma, created.id, { ...defaultProgramConfig, maxPercentOfOrder: 50 });
  const active2 = await getActiveConfig(prisma, created.id);
  check("saved config becomes live v2 with 50% cap", { v: active2.version, cap: active2.config.maxPercentOfOrder }, { v: 2, cap: 50 });

  console.log("db-check: earning");
  const earn1 = await earnForOrder(prisma, {
    shopId: created.id, customerGid: CUSTOMER_A, orderGid: ORDER_1, netSubtotalCents: 5000,
  });
  check("$50 order earns 50 points", { earned: earn1.earned, points: earn1.points }, { earned: true, points: 50 });
  check("balance is 50 after earn", await balanceOf(CUSTOMER_A), 50);
  const earnRow = await prisma.ledgerEntry.findUniqueOrThrow({ where: { id: earn1.entry!.id } });
  check("EARN row records config v2", earnRow.configVersion, 2);
  check("EARN row records the order", earnRow.orderId, ORDER_1);

  const earnDup = await earnForOrder(prisma, {
    shopId: created.id, customerGid: CUSTOMER_A, orderGid: ORDER_1, netSubtotalCents: 5000,
  });
  check("duplicate order earns once (same row, no new earn)", { earned: earnDup.earned, sameRow: earnDup.entry?.id === earn1.entry?.id }, { earned: false, sameRow: true });
  check("balance still 50 after duplicate webhook", await balanceOf(CUSTOMER_A), 50);
  const earnRows = await prisma.ledgerEntry.count({ where: { shopId: created.id, orderId: ORDER_1, type: "EARN" } });
  check("exactly one EARN row for the order", earnRows, 1);

  await earnForOrder(prisma, {
    shopId: created.id, customerGid: CUSTOMER_A, orderGid: ORDER_2, netSubtotalCents: 4000,
  });
  check("$50 gross with $10 discount earns 40", await balanceOf(CUSTOMER_A), 90);

  console.log("db-check: refunds");
  const refund1 = await refundForOrder(prisma, {
    shopId: created.id, customerGid: CUSTOMER_A, orderGid: ORDER_1,
    refundGid: "gid://shopify/Refund/9001", refundAmountCents: 2500, orderNetSubtotalCents: 5000,
  });
  check("half refund reverses 25", { reversed: refund1.reversed, now: refund1.reversedNow }, { reversed: 25, now: true });
  check("balance is 65 after half refund", await balanceOf(CUSTOMER_A), 65);
  const refund2 = await refundForOrder(prisma, {
    shopId: created.id, customerGid: CUSTOMER_A, orderGid: ORDER_1,
    refundGid: "gid://shopify/Refund/9002", refundAmountCents: 2500, orderNetSubtotalCents: 5000,
  });
  check("second half refund reverses the other 25", refund2.reversed, 25);
  check("balance is 40 after full refund", await balanceOf(CUSTOMER_A), 40);
  const refundDup = await refundForOrder(prisma, {
    shopId: created.id, customerGid: CUSTOMER_A, orderGid: ORDER_1,
    refundGid: "gid://shopify/Refund/9001", refundAmountCents: 2500, orderNetSubtotalCents: 5000,
  });
  check("duplicate refund reverses nothing", { reversed: refundDup.reversed, now: refundDup.reversedNow }, { reversed: 25, now: false });
  check("balance still 40 after duplicate refund", await balanceOf(CUSTOMER_A), 40);
  const noCustomer = await refundForOrder(prisma, {
    shopId: created.id, customerGid: "gid://shopify/Customer/9999", orderGid: ORDER_1,
    refundGid: "gid://shopify/Refund/9003", refundAmountCents: 100, orderNetSubtotalCents: 5000,
  });
  check("refund for an unknown customer reverses nothing", noCustomer.reversed, 0);

  console.log("db-check: online redemption");
  await earnForOrder(prisma, {
    shopId: created.id, customerGid: CUSTOMER_B, orderGid: "gid://shopify/Order/6001", netSubtotalCents: 60000,
  });
  check("customer B earned 600 points", await balanceOf(CUSTOMER_B), 600);
  const redemption = await redeemPoints(prisma, {
    shopId: created.id, customerGid: CUSTOMER_B, points: 500, channel: "online", saleSubtotalCents: 10000,
  });
  check("redeem 500 pts = $5 off, PENDING", { amount: redemption.amountCents, status: redemption.status }, { amount: 500, status: "PENDING" });
  check("online code looks like RH-XXXXXXXX", /^RH-[A-Z2-9]{8}$/.test(redemption.discountCode), true);
  check("online code expires in ~30 min", Math.abs(redemption.expiresAt.getTime() - (Date.now() + 30 * 60_000)) < 10_000, true);
  check("balance is 100 after reserving 500", await balanceOf(CUSTOMER_B), 100);
  const redeemRow = await prisma.ledgerEntry.findFirstOrThrow({
    where: { shopId: created.id, idempotencyKey: `redeem:${redemption.id}` },
  });
  check("REDEEM ledger row holds -500", redeemRow.points, -500);

  await checkThrows(
    "over-balance redeem rejected",
    () => redeemPoints(prisma, { shopId: created.id, customerGid: CUSTOMER_B, points: 200, channel: "online", saleSubtotalCents: 10000 }),
    "insufficient_points",
  );
  check("balance unchanged after refused redeem", await balanceOf(CUSTOMER_B), 100);

  console.log("db-check: max-percent cap");
  await earnForOrder(prisma, {
    shopId: created.id, customerGid: CUSTOMER_B, orderGid: "gid://shopify/Order/6002", netSubtotalCents: 60000,
  });
  check("customer B topped up to 700", await balanceOf(CUSTOMER_B), 700);
  await checkThrows(
    "$5 reward refused on an $8 sale at 50% cap",
    () => redeemPoints(prisma, { shopId: created.id, customerGid: CUSTOMER_B, points: 500, channel: "online", saleSubtotalCents: 800 }),
    "max_percent_exceeded",
  );
  const cappedOk = await redeemPoints(prisma, {
    shopId: created.id, customerGid: CUSTOMER_B, points: 500, channel: "online", saleSubtotalCents: 1000,
  });
  check("$5 reward allowed on a $10 sale at 50% cap", cappedOk.amountCents, 500);
  check("balance is 200 after the capped redeem", await balanceOf(CUSTOMER_B), 200);

  console.log("db-check: POS redemption");
  await earnForOrder(prisma, {
    shopId: created.id, customerGid: CUSTOMER_B, orderGid: "gid://shopify/Order/6003", netSubtotalCents: 60000,
  });
  const posHold = await redeemPoints(prisma, {
    shopId: created.id, customerGid: CUSTOMER_B, points: 600, channel: "pos", saleSubtotalCents: 2000,
  });
  check("POS redeem 600 pts = $6, no Shopify code", { amount: posHold.amountCents, code: posHold.discountCode.startsWith("POS-"), shopifyId: posHold.shopifyDiscountId }, { amount: 600, code: true, shopifyId: null });
  check("POS hold expires in ~180 min", Math.abs(posHold.expiresAt.getTime() - (Date.now() + 180 * 60_000)) < 10_000, true);
  check("balance is 200 while the hold is open", await balanceOf(CUSTOMER_B), 200);
  const settled = await settlePosRedemption(prisma, { shopId: created.id, redemptionId: posHold.id, outcome: "used" });
  check("settling the hold marks it USED", { settled: settled.settled, status: settled.redemption.status }, { settled: true, status: "USED" });
  const settledAgain = await settlePosRedemption(prisma, { shopId: created.id, redemptionId: posHold.id, outcome: "used" });
  check("double-settle returns the current state, no error", { settled: settledAgain.settled, status: settledAgain.redemption.status }, { settled: false, status: "USED" });

  const posHold2 = await redeemPoints(prisma, {
    shopId: created.id, customerGid: CUSTOMER_B, points: 200, channel: "pos", saleSubtotalCents: 2000,
  });
  check("balance is 0 with the second hold open", await balanceOf(CUSTOMER_B), 0);
  const cancelled = await settlePosRedemption(prisma, { shopId: created.id, redemptionId: posHold2.id, outcome: "cancel" });
  check("cancelling the hold returns the points", { settled: cancelled.settled, status: cancelled.redemption.status }, { settled: true, status: "EXPIRED" });
  check("balance is 200 after the cancel", await balanceOf(CUSTOMER_B), 200);
  const reversalRow = await prisma.ledgerEntry.findFirst({
    where: { shopId: created.id, idempotencyKey: `redeem-reversal:${posHold2.id}` },
  });
  check("cancel wrote a REDEEM_REVERSAL row", reversalRow?.points, 200);

  await checkThrows(
    "free shipping refused at the till",
    () => redeemPoints(prisma, { shopId: created.id, customerGid: CUSTOMER_B, points: 100, channel: "pos", saleSubtotalCents: 2000, reward: { kind: "free_shipping" } }),
    "not_available_in_store",
  );

  console.log("db-check: percentage reward");
  await earnForOrder(prisma, {
    shopId: created.id, customerGid: CUSTOMER_C, orderGid: "gid://shopify/Order/7001", netSubtotalCents: 200000,
  });
  const percent = await redeemPoints(prisma, {
    shopId: created.id, customerGid: CUSTOMER_C, points: 2000, channel: "online",
    saleSubtotalCents: 20000, reward: { kind: "percent", percent: 10 },
  });
  check("10% reward on a $200 sale is $20 for 2000 pts", { amount: percent.amountCents, points: percent.points }, { amount: 2000, points: 2000 });
  check("balance is 0 after the percent redeem", await balanceOf(CUSTOMER_C), 0);
  await earnForOrder(prisma, {
    shopId: created.id, customerGid: CUSTOMER_C, orderGid: "gid://shopify/Order/7002", netSubtotalCents: 200000,
  });
  await checkThrows(
    "10% reward refused when the customer only offers 1000 pts",
    () => redeemPoints(prisma, {
      shopId: created.id, customerGid: CUSTOMER_C, points: 1000, channel: "online",
      saleSubtotalCents: 20000, reward: { kind: "percent", percent: 10 },
    }),
    "insufficient_points",
  );

  console.log("db-check: expiry sweep");
  const expiring = await redeemPoints(prisma, {
    shopId: created.id, customerGid: CUSTOMER_B, points: 100, channel: "online", saleSubtotalCents: 10000,
  });
  check("balance is 100 with the code open", await balanceOf(CUSTOMER_B), 100);
  await prisma.redemption.update({
    where: { id: expiring.id },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });
  const sweep = await expireDueRedemptions(prisma, created.id);
  check("sweep expired 1 code and returned 100 points", sweep, { expiredCount: 1, returnedPoints: 100 });
  check("balance is 200 after the sweep", await balanceOf(CUSTOMER_B), 200);
  const swept = await prisma.redemption.findUniqueOrThrow({ where: { id: expiring.id } });
  check("swept redemption is EXPIRED", swept.status, "EXPIRED");

  console.log("db-check: uniqueness enforced by the database");
  try {
    await prisma.ledgerEntry.create({
      data: {
        shopId: created.id,
        customerId: (await prisma.customer.findUniqueOrThrow({ where: { shopId_shopifyCustomerGid: { shopId: created.id, shopifyCustomerGid: CUSTOMER_A } } })).id,
        type: "EARN",
        points: 50,
        orderId: ORDER_1,
        idempotencyKey: `earn:${ORDER_1}`,
        configVersion: 2,
      },
    });
    failed++;
    console.log("  FAIL duplicate idempotency key was accepted by the database");
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      passed++;
      console.log("  PASS duplicate idempotency key rejected with P2002");
    } else {
      failed++;
      console.log(`  FAIL duplicate key failed with the wrong error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log("db-check: cached balance matches the ledger");
  for (const gid of [CUSTOMER_A, CUSTOMER_B, CUSTOMER_C]) {
    check(`balance == ledger sum for ${gid}`, await balanceOf(gid), await ledgerSum(gid));
  }

  const v3 = await saveConfig(prisma, created.id, { ...defaultProgramConfig, pointsPerDollar: 2 });
  check("config versions keep incrementing (v3)", v3.version, 3);
} finally {
  // The whole check runs in one throwaway shop; cascade-delete it so a
  // re-run starts clean and no test data lingers in the local database.
  await prisma.shop.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
}

console.log(`\ndb-check: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
