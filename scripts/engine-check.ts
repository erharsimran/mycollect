// Pure-logic checks for the RewardHub engine — no database, no Shopify.
// Run: npx tsx scripts/engine-check.ts
// Every check here exercises a pure function, so a failure means the math
// itself is wrong, not the wiring. Database behaviour (idempotency,
// ledger rows, redemption round-trips) lives in scripts/db-check.ts.

import {
  toMinorUnits,
  fromMinorUnits,
  pointsToCents,
  centsToPoints,
  computeEarnedPoints,
  computeReversalPoints,
  defaultProgramConfig,
  validateProgramConfig,
  planForAmount,
  maxPlan,
  evenMoneyOptions,
  earnIdempotencyKey,
  refundIdempotencyKey,
  expiryForChannel,
  minSubtotalCentsFor,
  percentRewardAmountCents,
  RewardHubError,
} from "../app/engine/index";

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

function checkThrows(name: string, fn: () => unknown, code?: string): void {
  try {
    fn();
    failed++;
    console.log(`  FAIL ${name}: expected an error, got a result`);
  } catch (error) {
    if (code && !(error instanceof RewardHubError && error.code === code)) {
      failed++;
      console.log(
        `  FAIL ${name}: expected error code ${code}, got ${error instanceof Error ? error.message : String(error)}`,
      );
    } else {
      passed++;
      console.log(`  PASS ${name}`);
    }
  }
}

function checkNearMinutes(name: string, date: Date, minutes: number): void {
  const diff = Math.abs(date.getTime() - (Date.now() + minutes * 60_000));
  if (diff < 5_000) {
    passed++;
    console.log(`  PASS ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}: expected ~${minutes} min from now, got ${diff}ms off`);
  }
}

console.log("engine-check: money");
check("toMinorUnits('19.99') = 1999", toMinorUnits("19.99"), 1999);
check("toMinorUnits('0.01') = 1", toMinorUnits("0.01"), 1);
check("toMinorUnits(19.99) = 1999", toMinorUnits(19.99), 1999);
check("toMinorUnits('5') = 500", toMinorUnits("5"), 500);
check("fromMinorUnits(1999) = '19.99'", fromMinorUnits(1999), "19.99");
check("fromMinorUnits(0) = '0.00'", fromMinorUnits(0), "0.00");
checkThrows("toMinorUnits('19.999') rejected", () => toMinorUnits("19.999"));
checkThrows("toMinorUnits('-5.00') rejected", () => toMinorUnits("-5.00"));
check("pointsToCents(500, 100) = 500", pointsToCents(500, 100), 500);
check("pointsToCents(150, 100) = 150", pointsToCents(150, 100), 150);
check("pointsToCents(10, 3) = 333 (floored)", pointsToCents(10, 3), 333);
check("centsToPoints(199, 1) = 1", centsToPoints(199, 1), 1);

console.log("engine-check: earning");
check("$50 order = 50 points", computeEarnedPoints(5000, defaultProgramConfig), 50);
check("$50 gross with $10 discount = 40", computeEarnedPoints(4000, defaultProgramConfig), 40);
check(
  "weekend x2 on $50 = 100",
  computeEarnedPoints(5000, { ...defaultProgramConfig, weekendMultiplier: 2 }, { isWeekend: true }),
  100,
);
check(
  "weekend multiplier ignored on weekdays",
  computeEarnedPoints(5000, { ...defaultProgramConfig, weekendMultiplier: 2 }, { isWeekend: false }),
  50,
);
check(
  "first order bonus stacks",
  computeEarnedPoints(5000, { ...defaultProgramConfig, firstOrderPoints: 100 }, { isFirstOrder: true }),
  150,
);
check(
  "big basket bonus at threshold",
  computeEarnedPoints(
    15000,
    { ...defaultProgramConfig, bigBasketThresholdCents: 10000, bigBasketPoints: 50 },
  ),
  200,
);
check(
  "no big basket bonus below threshold",
  computeEarnedPoints(
    9999,
    { ...defaultProgramConfig, bigBasketThresholdCents: 10000, bigBasketPoints: 50 },
  ),
  99,
);
check("zero subtotal earns zero", computeEarnedPoints(0, defaultProgramConfig), 0);

console.log("engine-check: refunds");
check("half refund reverses 25 of 50", computeReversalPoints(50, 2500, 5000, 0), 25);
check("second half refund reverses the other 25", computeReversalPoints(50, 2500, 5000, 25), 25);
check("full refund reverses all 50", computeReversalPoints(50, 5000, 5000, 0), 50);
check("refund beyond the order is capped at earned", computeReversalPoints(50, 9999, 5000, 0), 50);
check("zero refund reverses zero", computeReversalPoints(50, 0, 5000, 0), 0);

console.log("engine-check: config");
check("signup preset = 100", defaultProgramConfig.signupPoints, 100);
check("default program is 1 pt/$1, 100 pts = $1", {
  p: defaultProgramConfig.pointsPerDollar,
  v: defaultProgramConfig.pointsPerDollarValue,
}, { p: 1, v: 100 });
check("validate(default) round-trips", validateProgramConfig(defaultProgramConfig), defaultProgramConfig);
checkThrows("negative pointsPerDollar rejected", () => validateProgramConfig({ pointsPerDollar: -1 }), "invalid_config");
checkThrows("maxPercentOfOrder 150 rejected", () => validateProgramConfig({ maxPercentOfOrder: 150 }), "invalid_config");
checkThrows("weekendMultiplier 0.5 rejected", () => validateProgramConfig({ weekendMultiplier: 0.5 }), "invalid_config");
checkThrows("pointsPerDollarValue 0 rejected", () => validateProgramConfig({ pointsPerDollarValue: 0 }), "invalid_config");
check(
  "missing fields fall back to defaults",
  validateProgramConfig({ pointsPerDollar: 2 }).pointsPerDollarValue,
  100,
);

console.log("engine-check: redemption planning");
check("redeem 500 pts at 100 = $1 is $5 off", planForAmount({ points: 500, pointsPerDollarValue: 100 }).amountCents, 500);
check(
  "10% reward on a $200 sale is $20",
  percentRewardAmountCents(20000, 10),
  2000,
);
check("min subtotal for $5 at 50% cap is $10", minSubtotalCentsFor(500, 50), 1000);
check("min subtotal with no cap is 0", minSubtotalCentsFor(500, null), 0);
check(
  "cap blocks $5 reward on an $8 sale",
  planForAmount({ points: 500, pointsPerDollarValue: 100, saleSubtotalCents: 800, maxPercentOfOrder: 50 }).allowed,
  false,
);
check(
  "cap allows $5 reward on a $10 sale",
  planForAmount({ points: 500, pointsPerDollarValue: 100, saleSubtotalCents: 1000, maxPercentOfOrder: 50 }).allowed,
  true,
);
check(
  "maxPlan caps 600 pts at $5 on a $10 sale at 50%",
  maxPlan({ balance: 600, pointsPerDollarValue: 100, saleSubtotalCents: 1000, maxPercentOfOrder: 50 }),
  { points: 500, amountCents: 500, allowed: true, minSubtotalCents: 1000 },
);
check(
  "maxPlan without cap uses the whole balance",
  maxPlan({ balance: 600, pointsPerDollarValue: 100 }).points,
  600,
);
check(
  "even-money options run $6 down to $1",
  evenMoneyOptions({ balance: 600, pointsPerDollarValue: 100 }).map((o) => o.amountCents),
  [600, 500, 400, 300, 200, 100],
);
check(
  "even-money options are empty at zero balance",
  evenMoneyOptions({ balance: 0, pointsPerDollarValue: 100 }).length,
  0,
);

console.log("engine-check: idempotency keys and expiry");
check("same order maps to the same earn key", earnIdempotencyKey("gid://shopify/Order/1") === earnIdempotencyKey("gid://shopify/Order/1"), true);
check("different orders map to different earn keys", earnIdempotencyKey("gid://shopify/Order/1") === earnIdempotencyKey("gid://shopify/Order/2"), false);
check("same refund maps to the same refund key", refundIdempotencyKey("gid://shopify/Refund/1") === refundIdempotencyKey("gid://shopify/Refund/1"), true);
checkNearMinutes("online code expires in ~30 min", expiryForChannel("online", defaultProgramConfig), 30);
checkNearMinutes("POS hold expires in ~180 min", expiryForChannel("pos", defaultProgramConfig), 180);

console.log(`\nengine-check: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
