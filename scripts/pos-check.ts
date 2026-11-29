// POS Counter checks — the server logic the Counter page depends on.
// Run: npx tsx scripts/pos-check.ts
// Everything runs against a throwaway shop row that is deleted at the
// end, so the check is safe to re-run.
//
// What this covers (the Counter flow, server-side only):
// - customer search result mapping: a search joins Shopify customer
//   GIDs to program rows; a customer with no row shows 0 points and
//   searching alone creates no rows.
// - POS redeem hold creation: 600 pts = $6, no Shopify code, 3h hold.
// - hold settle used / cancel round-trips, and double-settle behaviour.
// - free-shipping refusal at the till.
// - even-money options and the balance math.
//
// What it deliberately does NOT cover: the POS cart API call itself
// (shopify.pos.cart.applyCartDiscount) — there is no POS device here.
// That call is best-effort in the page and reports applied / failed /
// not-in-POS honestly; it needs a real POS test on a device.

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
  earnForOrder,
  redeemPoints,
  settlePosRedemption,
  evenMoneyOptions,
  maxPlan,
  RewardHubError,
} = await import("../app/engine/index");

const SHOP = "pos-check-test.myshopify.com";
// A: enrolled member (has a program row). B: a Shopify customer the
// search would find, but with no program row yet.
const CUSTOMER_A = "gid://shopify/Customer/3001";
const CUSTOMER_B = "gid://shopify/Customer/3002";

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

async function balanceOf(shopId: string, customerGid: string): Promise<number | null> {
  const row = await prisma.customer.findUnique({
    where: { shopId_shopifyCustomerGid: { shopId, shopifyCustomerGid: customerGid } },
    select: { balance: true },
  });
  return row?.balance ?? null;
}

async function ledgerSum(shopId: string, customerGid: string): Promise<number> {
  const customer = await prisma.customer.findUniqueOrThrow({
    where: { shopId_shopifyCustomerGid: { shopId, shopifyCustomerGid: customerGid } },
    select: { id: true },
  });
  const rows = await prisma.ledgerEntry.findMany({
    where: { customerId: customer.id },
    select: { points: true },
  });
  return rows.reduce((sum, row) => sum + row.points, 0);
}

async function ledgerCount(shopId: string, customerGid: string, type: string): Promise<number> {
  const customer = await prisma.customer.findUniqueOrThrow({
    where: { shopId_shopifyCustomerGid: { shopId, shopifyCustomerGid: customerGid } },
    select: { id: true },
  });
  return prisma.ledgerEntry.count({
    where: { customerId: customer.id, type: type as never },
  });
}

try {
  const shop = await ensureShop(prisma, SHOP, "POS Check Shop");
  const shopId = shop.id;

  console.log("pos-check: customer search result mapping");
  await earnForOrder(prisma, {
    shopId, customerGid: CUSTOMER_A, orderGid: "gid://shopify/Order/8001", netSubtotalCents: 60000,
  });
  check("customer A earned 600 points", await balanceOf(shopId, CUSTOMER_A), 600);
  check("customer B has no program row", await balanceOf(shopId, CUSTOMER_B), null);

  // This is the join the Counter loader runs after a Shopify search:
  // Shopify returns the GIDs, the database supplies the balances.
  // Searching must not create rows — B stays row-less.
  const gids = [CUSTOMER_A, CUSTOMER_B];
  const rows = await prisma.customer.findMany({
    where: { shopId, shopifyCustomerGid: { in: gids } },
    select: { shopifyCustomerGid: true, balance: true },
  });
  const balanceByGid = new Map(rows.map((row) => [row.shopifyCustomerGid, row.balance]));
  check("search join finds A's balance", balanceByGid.get(CUSTOMER_A), 600);
  check("search join finds no row for B", balanceByGid.has(CUSTOMER_B), false);
  check(
    "search alone created no rows",
    await prisma.customer.count({ where: { shopId } }),
    1,
  );

  await checkThrows(
    "redeem for a customer with no row is refused",
    () => redeemPoints(prisma, { shopId, customerGid: CUSTOMER_B, points: 100, channel: "pos", saleSubtotalCents: 2000 }),
    "customer_not_found",
  );

  console.log("pos-check: even-money options for the till");
  const options = evenMoneyOptions({
    balance: 600, pointsPerDollarValue: 100, saleSubtotalCents: 2000, maxPercentOfOrder: null,
  });
  check("options run $6 down to $1", options.map((o) => o.amountCents), [600, 500, 400, 300, 200, 100]);
  check("top option is 600 points", { points: options[0].points, amount: options[0].amountCents }, { points: 600, amount: 600 });
  const max = maxPlan({
    balance: 600, pointsPerDollarValue: 100, saleSubtotalCents: 2000, maxPercentOfOrder: null,
  });
  check("max plan is the full 600 points", { points: max.points, amount: max.amountCents }, { points: 600, amount: 600 });

  console.log("pos-check: POS hold creation");
  const hold = await redeemPoints(prisma, {
    shopId, customerGid: CUSTOMER_A, points: 600, channel: "pos", saleSubtotalCents: 2000,
  });
  check("POS redeem 600 pts = $6, PENDING", { amount: hold.amountCents, status: hold.status }, { amount: 600, status: "PENDING" });
  check("POS hold ref looks like POS-XXXXXXXX", /^POS-[A-Z2-9]{8}$/.test(hold.discountCode), true);
  check("POS hold has no Shopify discount id", hold.shopifyDiscountId, null);
  check("POS hold expires in ~180 min", Math.abs(hold.expiresAt.getTime() - (Date.now() + 180 * 60_000)) < 10_000, true);
  check("balance is 0 while the hold is open", await balanceOf(shopId, CUSTOMER_A), 0);
  const redeemRow = await prisma.ledgerEntry.findFirstOrThrow({
    where: { shopId, idempotencyKey: `redeem:${hold.id}` },
  });
  check("REDEEM ledger row holds -600", redeemRow.points, -600);

  console.log("pos-check: settle used");
  const settled = await settlePosRedemption(prisma, { shopId, redemptionId: hold.id, outcome: "used" });
  check("settling the hold marks it USED", { settled: settled.settled, status: settled.redemption.status }, { settled: true, status: "USED" });
  check("balance stays 0 after the sale", await balanceOf(shopId, CUSTOMER_A), 0);

  const settledAgain = await settlePosRedemption(prisma, { shopId, redemptionId: hold.id, outcome: "used" });
  check("double-settle returns the current state, no error", { settled: settledAgain.settled, status: settledAgain.redemption.status }, { settled: false, status: "USED" });
  check("double-settle wrote no second REDEEM row", await ledgerCount(shopId, CUSTOMER_A, "REDEEM"), 1);
  check("balance still 0 after double-settle", await balanceOf(shopId, CUSTOMER_A), 0);

  console.log("pos-check: cancel round-trip");
  await earnForOrder(prisma, {
    shopId, customerGid: CUSTOMER_A, orderGid: "gid://shopify/Order/8002", netSubtotalCents: 20000,
  });
  check("balance is 200 after a $200 top-up", await balanceOf(shopId, CUSTOMER_A), 200);
  const hold2 = await redeemPoints(prisma, {
    shopId, customerGid: CUSTOMER_A, points: 200, channel: "pos", saleSubtotalCents: 2000,
  });
  check("second hold is PENDING for 200 points", { status: hold2.status, points: hold2.points }, { status: "PENDING", points: 200 });
  const cancelled = await settlePosRedemption(prisma, { shopId, redemptionId: hold2.id, outcome: "cancel" });
  check("cancelling the hold returns the points", { settled: cancelled.settled, status: cancelled.redemption.status }, { settled: true, status: "EXPIRED" });
  check("balance is 200 after the cancel", await balanceOf(shopId, CUSTOMER_A), 200);
  const reversalRow = await prisma.ledgerEntry.findFirst({
    where: { shopId, idempotencyKey: `redeem-reversal:${hold2.id}` },
  });
  check("cancel wrote a REDEEM_REVERSAL row", reversalRow?.points, 200);

  const cancelledAgain = await settlePosRedemption(prisma, { shopId, redemptionId: hold2.id, outcome: "cancel" });
  check("double-cancel returns the current state, no error", { settled: cancelledAgain.settled, status: cancelledAgain.redemption.status }, { settled: false, status: "EXPIRED" });
  check("double-cancel wrote no second reversal", await ledgerCount(shopId, CUSTOMER_A, "REDEEM_REVERSAL"), 1);
  check("balance still 200 after double-cancel", await balanceOf(shopId, CUSTOMER_A), 200);

  console.log("pos-check: till refusals");
  await checkThrows(
    "free shipping refused at the till",
    () => redeemPoints(prisma, { shopId, customerGid: CUSTOMER_A, points: 100, channel: "pos", saleSubtotalCents: 2000, reward: { kind: "free_shipping" } }),
    "not_available_in_store",
  );
  check("balance unchanged after the refused redeem", await balanceOf(shopId, CUSTOMER_A), 200);

  console.log("pos-check: settle guards");
  const online = await redeemPoints(prisma, {
    shopId, customerGid: CUSTOMER_A, points: 100, channel: "online", saleSubtotalCents: 10000,
  });
  await checkThrows(
    "an online code cannot be settled at the till",
    () => settlePosRedemption(prisma, { shopId, redemptionId: online.id, outcome: "used" }),
    "invalid_channel",
  );
  await checkThrows(
    "an unknown hold cannot be settled",
    () => settlePosRedemption(prisma, { shopId, redemptionId: "cm0000000000000000000000", outcome: "used" }),
    "redemption_not_found",
  );

  console.log("pos-check: cached balance matches the ledger");
  check("balance == ledger sum for A", await balanceOf(shopId, CUSTOMER_A), await ledgerSum(shopId, CUSTOMER_A));
} finally {
  // The whole check runs in one throwaway shop; cascade-delete it so a
  // re-run starts clean and no test data lingers in the local database.
  await prisma.shop.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
}

console.log(`\npos-check: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
