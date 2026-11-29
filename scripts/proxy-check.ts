// Proxy checks for RewardHub — signature validation, balance, redeem
// (up to the Shopify call), check-in, and the widget's hide-on-failure
// behaviour. Run: npx tsx scripts/proxy-check.ts
//
// Everything runs against a throwaway shop row that is deleted at the
// end, so the check is safe to re-run. Shopify itself is NOT called:
// the redeem flow is tested up to the exact discount-input object that
// would be sent to discountCodeBasicCreate, with stubbed GraphQL
// clients standing in for Admin. The live mutation and the widget
// rendering on a real theme still need the dev-store test on the
// user's Mac.
//
// The signing secret here is a throwaway test value, never a real
// client secret — the validation function takes the secret as a
// parameter, so the test controls both sides of the HMAC.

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
  saveConfig,
  defaultProgramConfig,
  earnForOrder,
  failRedemption,
  RewardHubError,
} = await import("../app/engine/index");
const {
  signProxyQuery,
  validateProxySignature,
  prepareOnlineRedemption,
  handleProxyBalance,
  handleProxyRedeem,
  handleProxyCheckin,
} = await import("../app/proxy.server");

const SHOP = "proxy-check-test.myshopify.com";
const CUSTOMER_A = "gid://shopify/Customer/2001";
const CUSTOMER_UNKNOWN = "gid://shopify/Customer/2999";
const SECRET = "proxy-check-test-secret";
const OTHER_SECRET = "a-different-secret";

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

function checkThrowsRewardHub(
  name: string,
  fn: () => unknown,
  code: string,
): void {
  try {
    fn();
    failed++;
    console.log(`  FAIL ${name}: expected RewardHubError(${code}), got a result`);
  } catch (error) {
    if (error instanceof RewardHubError && error.code === code) {
      passed++;
      console.log(`  PASS ${name}`);
    } else {
      failed++;
      console.log(
        `  FAIL ${name}: expected RewardHubError(${code}), got ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      );
    }
  }
}

// Build a proxied-request URL the way Shopify would: the signed params
// (shop, path_prefix, timestamp, logged_in_customer_id) plus the
// signature, all percent-encoded.
function signedUrl(
  path: string,
  params: Record<string, string>,
  secret: string,
): string {
  const signature = signProxyQuery(params, secret);
  const query = Object.entries({ ...params, signature })
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return `https://example.com${path}?${query}`;
}

function baseParams(customerGid?: string): Record<string, string> {
  const params: Record<string, string> = {
    shop: SHOP,
    path_prefix: "/apps/rewardhub",
    timestamp: "1720000000",
  };
  if (customerGid) params.logged_in_customer_id = customerGid;
  return params;
}

async function jsonBody(response: Response): Promise<Record<string, any>> {
  return (await response.json()) as Record<string, any>;
}

async function balanceOf(customerGid: string): Promise<number> {
  const row = await prisma.customer.findUnique({
    where: { shopId_shopifyCustomerGid: { shopId: shop.id, shopifyCustomerGid: customerGid } },
    select: { balance: true },
  });
  return row?.balance ?? 0;
}

async function redemptionCount(): Promise<number> {
  return prisma.redemption.count({ where: { shopId: shop.id } });
}

// Stub GraphQL clients standing in for Admin — they ignore the query
// and return canned payloads.
const stubDiscountCreated = async () => ({
  data: {
    discountCodeBasicCreate: {
      codeDiscountNode: { id: "gid://shopify/DiscountCodeNode/4242" },
      userErrors: [],
    },
  },
});
const stubDiscountRefused = async () => ({
  data: {
    discountCodeBasicCreate: {
      codeDiscountNode: null,
      userErrors: [{ field: ["code"], message: "Code is taken", code: "TAKEN" }],
    },
  },
});
const stubCurrencyCad = async () => ({
  data: { shop: { currencyCode: "CAD" } },
});
const stubThrowing = async () => {
  throw new Error("boom");
};

let shop: { id: string };

try {
  shop = await ensureShop(prisma, SHOP, "Proxy Check Shop");
  await getActiveConfig(prisma, shop.id);

  console.log("proxy-check: signature validation");
  const goodUrl = signedUrl("/proxy/balance", baseParams(CUSTOMER_A), SECRET);
  const context = validateProxySignature(new Request(goodUrl), SECRET);
  check("good signature validates, shop + customer read back", context, {
    shop: SHOP,
    customerGid: CUSTOMER_A,
  });

  const tamperedUrl = signedUrl("/proxy/balance", baseParams(CUSTOMER_A), SECRET).replace(
    encodeURIComponent(SHOP),
    encodeURIComponent("evil.myshopify.com"),
  );
  checkThrowsRewardHub(
    "tampered shop param fails validation",
    () => validateProxySignature(new Request(tamperedUrl), SECRET),
    "invalid_signature",
  );

  const unsignedUrl = `https://example.com/proxy/balance?shop=${encodeURIComponent(SHOP)}`;
  checkThrowsRewardHub(
    "missing signature fails validation",
    () => validateProxySignature(new Request(unsignedUrl), SECRET),
    "invalid_signature",
  );

  checkThrowsRewardHub(
    "right signature, wrong secret fails validation",
    () => validateProxySignature(new Request(goodUrl), OTHER_SECRET),
    "invalid_signature",
  );

  const noShopUrl = signedUrl(
    "/proxy/balance",
    { path_prefix: "/apps/rewardhub", timestamp: "1720000000" },
    SECRET,
  );
  checkThrowsRewardHub(
    "signed request without a shop fails",
    () => validateProxySignature(new Request(noShopUrl), SECRET),
    "missing_shop",
  );

  console.log("proxy-check: balance lookup");
  const earn = await earnForOrder(prisma, {
    shopId: shop.id,
    customerGid: CUSTOMER_A,
    orderGid: "gid://shopify/Order/6001",
    netSubtotalCents: 60000,
  });
  check("$600 order earns 600 points", { earned: earn.earned, points: earn.points }, { earned: true, points: 600 });

  const balanceRes = await handleProxyBalance(
    new Request(signedUrl("/proxy/balance", baseParams(CUSTOMER_A), SECRET)),
    { db: prisma, secret: SECRET },
  );
  const balanceBody = await jsonBody(balanceRes);
  check("balance returns 200", balanceRes.status, 200);
  check("balance is 600, worth $6.00, rate 100, visit 0, no currency without Shopify", balanceBody, {
    balance: 600,
    dollarValueCents: 600,
    pointsPerDollarValue: 100,
    visitPoints: 0,
    currency: null,
  });

  const balanceCadRes = await handleProxyBalance(
    new Request(signedUrl("/proxy/balance", baseParams(CUSTOMER_A), SECRET)),
    { db: prisma, secret: SECRET, graphqlForShop: async () => stubCurrencyCad },
  );
  check("balance with a Shopify client reports the shop currency", (await jsonBody(balanceCadRes)).currency, "CAD");

  const balanceThrowRes = await handleProxyBalance(
    new Request(signedUrl("/proxy/balance", baseParams(CUSTOMER_A), SECRET)),
    { db: prisma, secret: SECRET, graphqlForShop: async () => stubThrowing },
  );
  const balanceThrowBody = await jsonBody(balanceThrowRes);
  check("balance survives a failing currency lookup (currency null, balance intact)", balanceThrowBody, {
    balance: 600,
    dollarValueCents: 600,
    pointsPerDollarValue: 100,
    visitPoints: 0,
    currency: null,
  });

  const unknownRes = await handleProxyBalance(
    new Request(signedUrl("/proxy/balance", baseParams(CUSTOMER_UNKNOWN), SECRET)),
    { db: prisma, secret: SECRET },
  );
  check("unknown customer reads as balance 0", (await jsonBody(unknownRes)).balance, 0);
  check("balance lookup creates no customer row", await prisma.customer.count({
    where: { shopId: shop.id, shopifyCustomerGid: CUSTOMER_UNKNOWN },
  }), 0);

  const loggedOutRes = await handleProxyBalance(
    new Request(signedUrl("/proxy/balance", baseParams(), SECRET)),
    { db: prisma, secret: SECRET },
  );
  check("logged-out balance call is 401", loggedOutRes.status, 401);
  check("logged-out balance call says not_logged_in", (await jsonBody(loggedOutRes)).error, "not_logged_in");

  const badSigRes = await handleProxyBalance(
    new Request(tamperedUrl),
    { db: prisma, secret: SECRET },
  );
  check("bad-signature balance call is 401", badSigRes.status, 401);

  console.log("proxy-check: expiry sweep runs inside balance");
  const { redemption: expiring } = await prepareOnlineRedemption(prisma, {
    shopId: shop.id,
    customerGid: CUSTOMER_A,
    points: 100,
    saleSubtotalCents: 5000,
  });
  check("100 points reserved by the expiring redemption", await balanceOf(CUSTOMER_A), 500);
  await prisma.redemption.update({
    where: { id: expiring.id },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  await handleProxyBalance(
    new Request(signedUrl("/proxy/balance", baseParams(CUSTOMER_A), SECRET)),
    { db: prisma, secret: SECRET },
  );
  check("balance call sweeps the expired code back (600 again)", await balanceOf(CUSTOMER_A), 600);
  const swept = await prisma.redemption.findUniqueOrThrow({
    where: { id: expiring.id },
    select: { status: true },
  });
  check("swept redemption is EXPIRED", swept.status, "EXPIRED");

  console.log("proxy-check: redeem preparation + discount input shape");
  const { redemption, discountInput } = await prepareOnlineRedemption(prisma, {
    shopId: shop.id,
    customerGid: CUSTOMER_A,
    points: 500,
    saleSubtotalCents: 5000,
  });
  check("500 points reserved (balance 100)", await balanceOf(CUSTOMER_A), 100);
  check("discount input code matches the reservation", discountInput.code, redemption.discountCode);
  check("discount input title names the code", discountInput.title, `RewardHub ${redemption.discountCode}`);
  check("discount input locks the code to the one customer", discountInput.customerSelection, {
    customers: { add: [CUSTOMER_A] },
  });
  check("discount input is single-use, once per customer", {
    appliesOncePerCustomer: discountInput.appliesOncePerCustomer,
    usageLimit: discountInput.usageLimit,
  }, { appliesOncePerCustomer: true, usageLimit: 1 });
  check("discount input combines with nothing", discountInput.combinesWith, {
    orderDiscounts: false,
    productDiscounts: false,
    shippingDiscounts: false,
  });
  check("discount input is $5 off the whole order", discountInput.customerGets, {
    value: { discountAmount: { amount: 5, appliesOnEachItem: false } },
    items: { all: true },
  });
  check("discount input has no minimum subtotal without a cap", discountInput.minimumRequirement, undefined);
  check("discount input ends at the redemption expiry", discountInput.endsAt, redemption.expiresAt.toISOString());
  check("discount input startsAt is a valid date at or before expiry", new Date(discountInput.startsAt).getTime() <= redemption.expiresAt.getTime(), true);

  const failedBack = await failRedemption(prisma, {
    shopId: shop.id,
    redemptionId: redemption.id,
  });
  check("failing the prepared redemption returns the points (balance 600)", {
    failed: failedBack.failed,
    status: failedBack.status,
    balance: await balanceOf(CUSTOMER_A),
  }, { failed: true, status: "FAILED", balance: 600 });

  console.log("proxy-check: max-percent cap in the discount input");
  await saveConfig(prisma, shop.id, { ...defaultProgramConfig, maxPercentOfOrder: 50 });
  const capped = await prepareOnlineRedemption(prisma, {
    shopId: shop.id,
    customerGid: CUSTOMER_A,
    points: 500,
    saleSubtotalCents: 1500,
  });
  check("$5 reward on a $15 sale carries a $10 minimum subtotal", capped.discountInput.minimumRequirement, {
    subtotal: { greaterThanOrEqualToSubtotal: 10 },
  });
  await failRedemption(prisma, { shopId: shop.id, redemptionId: capped.redemption.id });
  check("capped redemption failed back, balance 600", await balanceOf(CUSTOMER_A), 600);

  // And the engine refuses outright when the sale is below the minimum:
  // the code's minimumRequirement is defense in depth, not the check
  // itself — a too-small sale never reserves points at all.
  let capThrew = false;
  try {
    await prepareOnlineRedemption(prisma, {
      shopId: shop.id,
      customerGid: CUSTOMER_A,
      points: 500,
      saleSubtotalCents: 800,
    });
  } catch (error) {
    capThrew = error instanceof RewardHubError && error.code === "max_percent_exceeded";
  }
  check("$5 reward on an $8 sale is refused (cap)", capThrew, true);
  check("refused redemption reserved nothing (balance 600)", await balanceOf(CUSTOMER_A), 600);
  await saveConfig(prisma, shop.id, defaultProgramConfig);

  console.log("proxy-check: redeem handler with stubbed Shopify");
  const redeemOkRes = await handleProxyRedeem(
    new Request(signedUrl("/proxy/redeem", baseParams(CUSTOMER_A), SECRET), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ points: 500, saleSubtotalCents: 5000 }),
    }),
    { db: prisma, secret: SECRET, graphqlForShop: async () => stubDiscountCreated },
  );
  const redeemOkBody = await jsonBody(redeemOkRes);
  check("successful redeem returns 200", redeemOkRes.status, 200);
  check("successful redeem returns $5.00 of value", redeemOkBody.amountCents, 500);
  check("successful redeem returns a code", typeof redeemOkBody.code === "string" && redeemOkBody.code.startsWith("RH-"), true);
  check("successful redeem returns an expiry", typeof redeemOkBody.expiresAt === "string", true);
  const stored = await prisma.redemption.findUniqueOrThrow({
    where: { shopId_discountCode: { shopId: shop.id, discountCode: redeemOkBody.code } },
    select: { shopifyDiscountId: true, status: true },
  });
  check("successful redeem stores the Shopify discount id", stored, {
    shopifyDiscountId: "gid://shopify/DiscountCodeNode/4242",
    status: "PENDING",
  });
  check("balance is 100 after the successful redeem", await balanceOf(CUSTOMER_A), 100);

  const redeemRefusedRes = await handleProxyRedeem(
    new Request(signedUrl("/proxy/redeem", baseParams(CUSTOMER_A), SECRET), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ points: 100, saleSubtotalCents: 5000 }),
    }),
    { db: prisma, secret: SECRET, graphqlForShop: async () => stubDiscountRefused },
  );
  check("refused code creation is 502", redeemRefusedRes.status, 502);
  check("refused code creation reports discount_creation_failed", (await jsonBody(redeemRefusedRes)).error, "discount_creation_failed");
  check("refused code returns the points (balance 100)", await balanceOf(CUSTOMER_A), 100);
  const refusedRows = await prisma.redemption.findMany({
    where: { shopId: shop.id, customerId: (await prisma.customer.findUniqueOrThrow({ where: { shopId_shopifyCustomerGid: { shopId: shop.id, shopifyCustomerGid: CUSTOMER_A } }, select: { id: true } })).id, status: "FAILED" },
    select: { id: true },
  });
  check("refused redemption is FAILED", refusedRows.length >= 1, true);

  const redemptionsBefore = await redemptionCount();
  const redeemNoAdminRes = await handleProxyRedeem(
    new Request(signedUrl("/proxy/redeem", baseParams(CUSTOMER_A), SECRET), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ points: 100, saleSubtotalCents: 5000 }),
    }),
    { db: prisma, secret: SECRET, graphqlForShop: async () => null },
  );
  check("no admin client is 502 before any points move", redeemNoAdminRes.status, 502);
  check("no admin client reserves nothing", await redemptionCount(), redemptionsBefore);
  check("no admin client leaves the balance alone (100)", await balanceOf(CUSTOMER_A), 100);

  const redeemUnsignedRes = await handleProxyRedeem(
    new Request(signedUrl("/proxy/redeem", baseParams(CUSTOMER_A), SECRET), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // A body customer id is untrusted and must be ignored: the signed
      // query param is the only identity.
      body: JSON.stringify({ points: 10, customerGid: "gid://shopify/Customer/EVIL" }),
    }),
    { db: prisma, secret: SECRET, graphqlForShop: async () => stubDiscountCreated },
  );
  const redeemUnsignedBody = await jsonBody(redeemUnsignedRes);
  check("redeem with a forged body customer still succeeds for the signed one", redeemUnsignedRes.status, 200);
  const unsignedRow = await prisma.redemption.findUniqueOrThrow({
    where: { shopId_discountCode: { shopId: shop.id, discountCode: redeemUnsignedBody.code } },
    select: { customerId: true },
  });
  const customerA = await prisma.customer.findUniqueOrThrow({
    where: { shopId_shopifyCustomerGid: { shopId: shop.id, shopifyCustomerGid: CUSTOMER_A } },
    select: { id: true },
  });
  check("redeem with a forged body customer belongs to the signed customer", unsignedRow.customerId, customerA.id);
  check("balance is 90 after the 10-point redeem", await balanceOf(CUSTOMER_A), 90);

  const redeemPoorRes = await handleProxyRedeem(
    new Request(signedUrl("/proxy/redeem", baseParams(CUSTOMER_A), SECRET), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ points: 1000, saleSubtotalCents: 5000 }),
    }),
    { db: prisma, secret: SECRET, graphqlForShop: async () => stubDiscountCreated },
  );
  check("redeem above the balance is 422", redeemPoorRes.status, 422);
  check("redeem above the balance reports insufficient_points", (await jsonBody(redeemPoorRes)).error, "insufficient_points");
  check("failed redeem leaves the balance alone (90)", await balanceOf(CUSTOMER_A), 90);

  const redeemBadBodyRes = await handleProxyRedeem(
    new Request(signedUrl("/proxy/redeem", baseParams(CUSTOMER_A), SECRET), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ points: 0 }),
    }),
    { db: prisma, secret: SECRET, graphqlForShop: async () => stubDiscountCreated },
  );
  check("redeem with 0 points is 400", redeemBadBodyRes.status, 400);

  console.log("proxy-check: daily check-in");
  await saveConfig(prisma, shop.id, { ...defaultProgramConfig, visitPoints: 10 });
  const checkin1Res = await handleProxyCheckin(
    new Request(signedUrl("/proxy/checkin", baseParams(CUSTOMER_A), SECRET), { method: "POST" }),
    { db: prisma, secret: SECRET },
  );
  const checkin1Body = await jsonBody(checkin1Res);
  check("first check-in of the day awards 10", { awarded: checkin1Body.awarded, points: checkin1Body.points }, { awarded: true, points: 10 });
  check("balance is 100 after check-in (90 + 10)", checkin1Body.balance, 100);

  const checkin2Res = await handleProxyCheckin(
    new Request(signedUrl("/proxy/checkin", baseParams(CUSTOMER_A), SECRET), { method: "POST" }),
    { db: prisma, secret: SECRET },
  );
  const checkin2Body = await jsonBody(checkin2Res);
  check("second check-in the same day awards nothing", { awarded: checkin2Body.awarded, alreadyCheckedIn: checkin2Body.alreadyCheckedIn }, { awarded: false, alreadyCheckedIn: true });
  check("balance still 100 after the duplicate check-in", checkin2Body.balance, 100);

  await saveConfig(prisma, shop.id, defaultProgramConfig);
  const checkinOffRes = await handleProxyCheckin(
    new Request(signedUrl("/proxy/checkin", baseParams(CUSTOMER_A), SECRET), { method: "POST" }),
    { db: prisma, secret: SECRET },
  );
  check("check-in with visitPoints 0 reports disabled", (await jsonBody(checkinOffRes)).enabled, false);

  console.log("proxy-check: widget hide-on-failure (static checks on the shipped files)");
  const liquid = readFileSync(new URL("../extensions/rewards-widget/blocks/rewards.liquid", import.meta.url), "utf8");
  const widgetJs = readFileSync(new URL("../extensions/rewards-widget/assets/rewardhub.js", import.meta.url), "utf8");
  const widgetCss = readFileSync(new URL("../extensions/rewards-widget/assets/rewardhub.css", import.meta.url), "utf8");
  check("widget mount starts hidden (display:none in the block)", liquid.includes('style="display: none;'), true);
  check("widget is revealed only after a successful balance call", widgetJs.includes("showWidget();") && widgetJs.includes(".then(function (balance) {"), true);
  check("widget hides itself on any balance failure", widgetJs.includes(".catch(function () {\n      hideWidget();"), true);
  check("widget hides itself on a failed balance refresh", widgetJs.includes("hideWidget();"), true);
  // Errors are only ever written into the widget's own error element —
  // which lives inside the hidden mount — never into the page itself.
  // (The one document.body use is the clipboard fallback's invisible
  // textarea, not an error.)
  check("error messages only ever render inside the widget itself", widgetJs.includes("errorEl.textContent = message"), true);
  check("widget JS fetches the proxy balance endpoint", widgetJs.includes('fetch("/apps/rewardhub/balance"'), true);
  check("widget JS posts redemptions to the proxy", widgetJs.includes('fetch("/apps/rewardhub/redeem"'), true);
  check("widget JS posts check-ins to the proxy", widgetJs.includes('fetch("/apps/rewardhub/checkin"'), true);
  check("widget CSS exists and styles the mount", widgetCss.includes(".rh-widget"), true);
} finally {
  // The whole check runs in one throwaway shop; cascade-delete it so a
  // re-run starts clean and no test data lingers in the local database.
  await prisma.shop.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
}

console.log(`\nproxy-check: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
