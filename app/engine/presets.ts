import { ProgramConfigSchema, type ProgramConfig } from "./schema";

/** Simple spend-based program: N points per $1, M points = $1 off. */
export function spendPreset(opts: { pointsPerDollar?: number; pointsPerDollarOff?: number; timezone?: string } = {}): ProgramConfig {
  const { pointsPerDollar = 1, pointsPerDollarOff = 100, timezone = "UTC" } = opts;
  return ProgramConfigSchema.parse({
    timezone,
    earnRules: [
      {
        id: "spend",
        name: "Points for every dollar spent",
        trigger: "order_paid",
        reward: { type: "per_currency", rate: { points: pointsPerDollar, perMinor: 100 } },
      },
    ],
    redemption: { rate: { points: pointsPerDollarOff, valueMinor: 100 } },
  });
}

/** Everything the engine can do, in one config. Optional rules start disabled so merchants can switch them on. */
export function hybridPreset(timezone = "UTC"): ProgramConfig {
  return ProgramConfigSchema.parse({
    timezone,
    earnRules: [
      {
        id: "spend",
        name: "1 point per $1 spent",
        trigger: "order_paid",
        reward: { type: "per_currency", rate: { points: 1, perMinor: 100 } },
      },
      {
        id: "signup",
        name: "Welcome bonus",
        trigger: "signup",
        reward: { type: "flat", points: 100 },
      },
      {
        id: "first-order",
        name: "First order bonus",
        trigger: "order_paid",
        enabled: false,
        conditions: { firstOrderOnly: true },
        reward: { type: "flat", points: 50 },
      },
      {
        id: "daily-visit",
        name: "Daily visit check-in",
        trigger: "visit",
        enabled: false,
        reward: { type: "flat", points: 10 },
        frequency: { oncePer: "day" },
      },
      {
        id: "big-basket",
        name: "Spend $100+, get 25 bonus points",
        trigger: "order_paid",
        enabled: false,
        conditions: { minOrderMinor: 10000 },
        reward: { type: "flat", points: 25 },
      },
      {
        id: "weekend-double",
        name: "Double points on weekends",
        trigger: "order_paid",
        enabled: false,
        conditions: { daysOfWeek: [0, 6] },
        reward: { type: "multiplier", multiplierBp: 20000 },
      },
    ],
    redemption: {
      rate: { points: 100, valueMinor: 100 },
      minPoints: 500,
      stepPoints: 100,
      maxPercentOfOrderBp: 5000,
      catalog: [
        { id: "five-off", name: "$5 off", type: "fixed_amount", pointsCost: 500, valueMinor: 500 },
        { id: "free-ship", name: "Free shipping", type: "free_shipping", pointsCost: 300 },
      ],
    },
  });
}
