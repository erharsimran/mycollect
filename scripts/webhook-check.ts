// Webhook checks for RewardHub — reconstructed payloads, real Postgres rows.
// Run: npx tsx scripts/webhook-check.ts
//
// These payloads are reconstructions of the Shopify REST shapes for
// orders/paid and refunds/create, not a live webhook from a store: the
// live test (a real $50 order on the dev store) still has to happen on
// the user's Mac. What this proves is the whole path below the
// signature check — mapping, shop/config setup, engine, ledger —
// including the duplicate-delivery cases Shopify is famous for.
//
// Everything runs against a throwaway shop row that is deleted at the
// end, so the check is safe to re-run.

import { readFileSync } from "node:fs";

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
  earnForOrder,
  refundForOrder,
} = await import("../app/engine/index");
const {
  mapPaidOrder,
  mapRefund,
  WebhookMappingError,
} = await import("../app/shopify-mappers.server");

const SHOP = "webhook-check-test.myshopify.com";
const CUSTOMER_A = "gid://shopify/Customer/1001";
const CUSTOMER_B = "gid://shopify/Customer/1002";

// Realistic reconstructions of the Shopify REST payloads. total_price
// deliberately includes tax and shipping, to prove the mapper earns on
// the subtotal and not on the headline total.
const ORDER_5001 = {
  id: 5001,
  currency: "USD",
  subtotal_price: "50.00",
  total_discounts: "0.00",
  total_price: "58.00",
  total_tax: "5.00",
  customer: { id: 1001, email: "a@example.com" },
  line_items: [{ id: 1, price: "50.00", quantity: 1, title: "Tee" }],
};
const ORDER_5002 = {
  id: 5002,
  currency: "USD",
  subtotal_price: "50.00",
  total_discounts: "10.00",
  total_price: "48.00",
  total_tax: "5.00",
  customer: { id: 1001, email: "a@example.com" },
  line_items: [{ id: 2, price: "50.00", quantity: 1, title: "Tee" }],
};
const ORDER_5003_GUEST = {
  id: 5003,
  currency: "USD",
  subtotal_price: "30.00",
  total_discounts: "0.00",
  total_price: "30.00",
  customer: null,
  line_items: [{ id: 3, price: "30.00", quantity: 1, title: "Cap" }],
};
const ORDER_5004_NO_SUBTOTAL = {
  id: 5004,
  currency: "USD",
  total_discounts: "0.00",
  total_price: "58.00",
  customer: { id: 1002, email: "b@example.com" },
  line_items: [{ id: 4, price: "25.00", quantity: 2, title: "Socks" }],
};
const REFUND_9001_HALF = {
  id: 9001,
  order_id: 5001,
  refund_line_items: [{ id: 11, line_item_id: 1, quantity: 1, subtotal: "25.00" }],
};
const REFUND_9002_HALF = {
  id: 9002,
  order_id: 5001,
  refund_line_items: [{ id: 12, line_item_id: 1, quantity: 1, subtotal: "25.00" }],
};
const REFUND_9003_SHIPPING_ONLY = {
  id: 9003,
  order_id: 5001,
  refund_line_items: [],
};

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

function checkThrowsMapping(name: string, fn: () => unknown): void {
  try {
    fn();
    failed++;
    console.log(`  FAIL ${name}: expected a WebhookMappingError, got a result`);
  } catch (error) {
    if (error instanceof WebhookMappingError) {
      passed++;
      console.log(`  PASS ${name}`);
    } else {
      failed++;
      console.log(`  FAIL ${name}: expected WebhookMappingError, got ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

let shop: { id: string };

async function balanceOf(customerGid: string): Promise<number> {
  const row = await prisma.customer.findUniqueOrThrow({
    where: { shopId_shopifyCustomerGid: { shopId: shop.id, shopifyCustomerGid: customerGid } },
    select: { balance: true },
  });
  return row.balance;
}

async function earnRowsFor(orderGid: string): Promise<number> {
  return prisma.ledgerEntry.count({
    where: { shopId: shop.id, orderId: orderGid, type: "EARN" },
  });
}

try {
  shop = await ensureShop(prisma, SHOP, "Webhook Check Shop");

  console.log("webhook-check: mapping orders/paid");
  const mapped5001 = mapPaidOrder(ORDER_5001);
  check("$50 order maps to 5000 net cents", mapped5001, {
    orderId: "gid://shopify/Order/5001",
    shopifyCustomerGid: CUSTOMER_A,
    netSubtotalCents: 5000,
    currency: "USD",
  });
  const mapped5002 = mapPaidOrder(ORDER_5002);
  check("$50 gross with $10 discount maps to 4000 net cents", mapped5002?.netSubtotalCents, 4000);
  check("guest order maps to null (skipped)", mapPaidOrder(ORDER_5003_GUEST), null);
  const mapped5004 = mapPaidOrder(ORDER_5004_NO_SUBTOTAL);
  check("order without subtotal_price falls back to line items (2 x $25)", mapped5004?.netSubtotalCents, 5000);
  checkThrowsMapping("order with no id throws a mapping error", () => mapPaidOrder({ customer: { id: 1 } }));
  checkThrowsMapping("order with discounts above the subtotal throws", () =>
    mapPaidOrder({ id: 1, subtotal_price: "10.00", total_discounts: "20.00", customer: { id: 1 } }),
  );

  console.log("webhook-check: earning through the mapped payload");
  await getActiveConfig(prisma, shop.id);
  const earn1 = await earnForOrder(prisma, {
    shopId: shop.id,
    customerGid: mapped5001!.shopifyCustomerGid,
    orderGid: mapped5001!.orderId,
    netSubtotalCents: mapped5001!.netSubtotalCents,
  });
  check("$50 order earns 50 points", { earned: earn1.earned, points: earn1.points }, { earned: true, points: 50 });
  check("balance is 50 after earn", await balanceOf(CUSTOMER_A), 50);
  check("exactly one EARN row for the order", await earnRowsFor("gid://shopify/Order/5001"), 1);

  const earnDup = await earnForOrder(prisma, {
    shopId: shop.id,
    customerGid: mapped5001!.shopifyCustomerGid,
    orderGid: mapped5001!.orderId,
    netSubtotalCents: mapped5001!.netSubtotalCents,
  });
  check("same payload twice earns once (duplicate webhook)", { earned: earnDup.earned, points: earnDup.points }, { earned: false, points: 50 });
  check("balance still 50 after the duplicate", await balanceOf(CUSTOMER_A), 50);
  check("still exactly one EARN row after the duplicate", await earnRowsFor("gid://shopify/Order/5001"), 1);

  const earn2 = await earnForOrder(prisma, {
    shopId: shop.id,
    customerGid: mapped5002!.shopifyCustomerGid,
    orderGid: mapped5002!.orderId,
    netSubtotalCents: mapped5002!.netSubtotalCents,
  });
  check("$50 gross with $10 discount earns 40", { earned: earn2.earned, points: earn2.points }, { earned: true, points: 40 });
  check("balance is 90 after the discounted order", await balanceOf(CUSTOMER_A), 90);

  const earn4 = await earnForOrder(prisma, {
    shopId: shop.id,
    customerGid: mapped5004!.shopifyCustomerGid,
    orderGid: mapped5004!.orderId,
    netSubtotalCents: mapped5004!.netSubtotalCents,
  });
  check("line-item fallback order earns 50", { earned: earn4.earned, points: earn4.points }, { earned: true, points: 50 });
  check("customer B balance is 50", await balanceOf(CUSTOMER_B), 50);

  console.log("webhook-check: mapping refunds/create");
  const refundHalf = mapRefund(REFUND_9001_HALF);
  check("half refund maps to 2500 cents", refundHalf, {
    refundId: "gid://shopify/Refund/9001",
    orderId: "gid://shopify/Order/5001",
    refundAmountCents: 2500,
  });
  check("shipping-only refund maps to 0 cents", mapRefund(REFUND_9003_SHIPPING_ONLY).refundAmountCents, 0);
  checkThrowsMapping("refund with no id throws a mapping error", () => mapRefund({ order_id: 5001, refund_line_items: [] }));
  checkThrowsMapping("refund with no refund_line_items throws", () => mapRefund({ id: 9001, order_id: 5001 }));

  console.log("webhook-check: reversing through the mapped refund");
  // The route recovers the customer and the order's net subtotal from
  // the original EARN row — prove that lookup works here too.
  const earnRow = await prisma.ledgerEntry.findFirst({
    where: { shopId: shop.id, orderId: "gid://shopify/Order/5001", type: "EARN" },
    select: { customerId: true, metadata: true },
  });
  const earnMetadata = earnRow?.metadata as { netSubtotalCents?: unknown } | null;
  check("EARN row lookup finds the order's net subtotal", earnMetadata?.netSubtotalCents, 5000);
  const noEarnRow = await prisma.ledgerEntry.findFirst({
    where: { shopId: shop.id, orderId: "gid://shopify/Order/9999", type: "EARN" },
  });
  check("EARN row lookup for an unknown order finds nothing (route skips)", noEarnRow, null);

  const refund1 = await refundForOrder(prisma, {
    shopId: shop.id,
    customerGid: CUSTOMER_A,
    orderGid: refundHalf.orderId,
    refundGid: refundHalf.refundId,
    refundAmountCents: refundHalf.refundAmountCents,
    orderNetSubtotalCents: 5000,
  });
  check("half refund reverses 25", { reversed: refund1.reversed, now: refund1.reversedNow }, { reversed: 25, now: true });
  check("balance is 65 after the half refund", await balanceOf(CUSTOMER_A), 65);

  const refundDup = await refundForOrder(prisma, {
    shopId: shop.id,
    customerGid: CUSTOMER_A,
    orderGid: refundHalf.orderId,
    refundGid: refundHalf.refundId,
    refundAmountCents: refundHalf.refundAmountCents,
    orderNetSubtotalCents: 5000,
  });
  check("same refund twice reverses once", { reversed: refundDup.reversed, now: refundDup.reversedNow }, { reversed: 25, now: false });
  check("balance still 65 after the duplicate refund", await balanceOf(CUSTOMER_A), 65);

  const refundHalf2 = mapRefund(REFUND_9002_HALF);
  const refund2 = await refundForOrder(prisma, {
    shopId: shop.id,
    customerGid: CUSTOMER_A,
    orderGid: refundHalf2.orderId,
    refundGid: refundHalf2.refundId,
    refundAmountCents: refundHalf2.refundAmountCents,
    orderNetSubtotalCents: 5000,
  });
  check("second half refund reverses the other 25", refund2.reversed, 25);
  check("balance is 40 after the full refund", await balanceOf(CUSTOMER_A), 40);

  const shippingOnly = mapRefund(REFUND_9003_SHIPPING_ONLY);
  const refund3 = await refundForOrder(prisma, {
    shopId: shop.id,
    customerGid: CUSTOMER_A,
    orderGid: shippingOnly.orderId,
    refundGid: shippingOnly.refundId,
    refundAmountCents: shippingOnly.refundAmountCents,
    orderNetSubtotalCents: 5000,
  });
  check("shipping-only refund reverses nothing", { reversed: refund3.reversed, now: refund3.reversedNow }, { reversed: 0, now: false });
  check("balance still 40 after the shipping-only refund", await balanceOf(CUSTOMER_A), 40);

  console.log("webhook-check: cached balances match the ledger");
  for (const gid of [CUSTOMER_A, CUSTOMER_B]) {
    const customer = await prisma.customer.findUniqueOrThrow({
      where: { shopId_shopifyCustomerGid: { shopId: shop.id, shopifyCustomerGid: gid } },
      select: { id: true, balance: true },
    });
    const rows = await prisma.ledgerEntry.findMany({ where: { customerId: customer.id }, select: { points: true } });
    const sum = rows.reduce((total, row) => total + row.points, 0);
    check(`balance == ledger sum for ${gid}`, customer.balance, sum);
  }
} finally {
  // The whole check runs in one throwaway shop; cascade-delete it so a
  // re-run starts clean and no test data lingers in the local database.
  await prisma.shop.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
}

console.log(`\nwebhook-check: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
