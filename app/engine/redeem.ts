import type { CatalogItem, ProgramConfig } from "./schema";

export type RedeemRequest =
  | { kind: "rate"; points: number }
  | { kind: "catalog"; rewardId: string };

export interface RedeemContext {
  balance: number;
  cartSubtotalMinor: number;
  shippingMinor: number;
}

export type RedeemError =
  | "redemption_disabled"
  | "no_rate_configured"
  | "invalid_points"
  | "insufficient_points"
  | "below_minimum"
  | "cart_empty"
  | "unknown_reward"
  | "no_shipping_to_discount";

export type DiscountSpec =
  | { type: "fixed_amount"; amountMinor: number }
  | { type: "percentage"; percentBp: number; maxMinor?: number; estimatedMinor: number }
  | { type: "free_shipping"; estimatedMinor: number };

export type RedeemResult =
  | { ok: true; pointsToSpend: number; discount: DiscountSpec; cappedByOrderLimit: boolean }
  | { ok: false; reason: RedeemError };

const fail = (reason: RedeemError): RedeemResult => ({ ok: false, reason });

export function computeRedemption(config: ProgramConfig, req: RedeemRequest, ctx: RedeemContext): RedeemResult {
  const cfg = config.redemption;
  if (!cfg.enabled) return fail("redemption_disabled");
  if (ctx.cartSubtotalMinor <= 0) return fail("cart_empty");

  if (req.kind === "catalog") {
    const item = cfg.catalog.find((i) => i.id === req.rewardId);
    if (!item) return fail("unknown_reward");
    if (ctx.balance < item.pointsCost) return fail("insufficient_points");
    return catalogDiscount(item, ctx);
  }

  const rate = cfg.rate;
  if (!rate) return fail("no_rate_configured");
  if (!Number.isInteger(req.points) || req.points <= 0) return fail("invalid_points");
  if (req.points > ctx.balance) return fail("insufficient_points");

  // Cap by share of the order, then align to the step.
  const capMinor = Math.floor((ctx.cartSubtotalMinor * cfg.maxPercentOfOrderBp) / 10000);
  const capPoints = Math.floor((capMinor * rate.points) / rate.valueMinor);
  let usable = Math.min(req.points, capPoints);
  const cappedByOrderLimit = usable < req.points;
  usable -= usable % cfg.stepPoints;
  if (usable <= 0 || usable < cfg.minPoints) return fail("below_minimum");

  const amountMinor = Math.floor((usable * rate.valueMinor) / rate.points);
  // Charge the fewest points that buy exactly this discount, so rounding never costs the customer.
  const pointsToSpend = Math.ceil((amountMinor * rate.points) / rate.valueMinor);
  if (amountMinor <= 0) return fail("below_minimum");
  return { ok: true, pointsToSpend, discount: { type: "fixed_amount", amountMinor }, cappedByOrderLimit };
}

function catalogDiscount(item: CatalogItem, ctx: RedeemContext): RedeemResult {
  switch (item.type) {
    case "fixed_amount":
      return {
        ok: true,
        pointsToSpend: item.pointsCost,
        discount: { type: "fixed_amount", amountMinor: Math.min(item.valueMinor, ctx.cartSubtotalMinor) },
        cappedByOrderLimit: false,
      };
    case "percentage": {
      let est = Math.floor((ctx.cartSubtotalMinor * item.percentBp) / 10000);
      if (item.maxDiscountMinor) est = Math.min(est, item.maxDiscountMinor);
      return {
        ok: true,
        pointsToSpend: item.pointsCost,
        discount: { type: "percentage", percentBp: item.percentBp, maxMinor: item.maxDiscountMinor, estimatedMinor: est },
        cappedByOrderLimit: false,
      };
    }
    case "free_shipping":
      if (ctx.shippingMinor <= 0) return fail("no_shipping_to_discount");
      return {
        ok: true,
        pointsToSpend: item.pointsCost,
        discount: { type: "free_shipping", estimatedMinor: ctx.shippingMinor },
        cappedByOrderLimit: false,
      };
  }
}

/** What the storefront widget shows: the rate, the limits, and which catalog items are affordable. */
export function redemptionOptions(config: ProgramConfig, balance: number) {
  const r = config.redemption;
  return {
    enabled: r.enabled,
    rate: r.rate ?? null,
    minPoints: r.minPoints,
    stepPoints: r.stepPoints,
    maxPercentOfOrderBp: r.maxPercentOfOrderBp,
    catalog: r.catalog.map((i) => ({ ...i, affordable: balance >= i.pointsCost })),
  };
}

// ---------------------------------------------------------------------------------------------
// Planning helpers for cashier screens ("how much would you like to use?").
// They mirror computeRedemption's rules so what the screen offers is exactly what the server accepts.

export interface PlanRules {
  rate: { points: number; valueMinor: number };
  minPoints: number;
  stepPoints: number;
  maxPercentOfOrderBp: number;
}
export interface PlanContext {
  balance: number;
  saleMinor: number;
}
export interface RedeemPlan {
  /** points to request */
  points: number;
  /** discount the customer gets, in minor units */
  amountMinor: number;
}

const capMinorOf = (r: PlanRules, c: PlanContext) => Math.floor((c.saleMinor * r.maxPercentOfOrderBp) / 10000);

/** Cheapest valid redemption worth at least `wantMinor`, or null if the sale/balance/rules don't allow it. */
export function planForAmount(r: PlanRules, c: PlanContext, wantMinor: number): RedeemPlan | null {
  if (!(wantMinor > 0) || c.saleMinor <= 0) return null;
  const step = Math.max(1, r.stepPoints);
  let pts = Math.ceil((wantMinor * r.rate.points) / r.rate.valueMinor);
  pts = Math.ceil(pts / step) * step;
  pts = Math.max(pts, Math.ceil(r.minPoints / step) * step);
  const amountMinor = Math.floor((pts * r.rate.valueMinor) / r.rate.points);
  if (amountMinor <= 0 || pts > c.balance || amountMinor > capMinorOf(r, c)) return null;
  return { points: pts, amountMinor };
}

/** The most the customer can use on this sale. */
export function maxPlan(r: PlanRules, c: PlanContext): RedeemPlan | null {
  if (c.saleMinor <= 0) return null;
  const step = Math.max(1, r.stepPoints);
  const capPoints = Math.floor((capMinorOf(r, c) * r.rate.points) / r.rate.valueMinor);
  let usable = Math.min(c.balance, capPoints);
  usable -= usable % step;
  if (usable <= 0 || usable < r.minPoints) return null;
  const amountMinor = Math.floor((usable * r.rate.valueMinor) / r.rate.points);
  return amountMinor > 0 ? { points: usable, amountMinor } : null;
}

const INCREMENTS = [1, 2, 5, 10, 20, 25, 50, 100, 250, 500, 1000];

/**
 * Round-money choices ($5, $10, $15...). Picks the smallest whole-currency increment that
 * leaves at most `maxOptions` buttons, and only offers amounts that cost an exact number of points.
 */
export function evenMoneyOptions(r: PlanRules, c: PlanContext, unitMinor: number, maxOptions = 8): RedeemPlan[] {
  const top = Math.min(capMinorOf(r, c), c.saleMinor, Math.floor((c.balance * r.rate.valueMinor) / r.rate.points));
  if (top < unitMinor) return [];
  for (const inc of INCREMENTS) {
    const incMinor = inc * unitMinor;
    const out: RedeemPlan[] = [];
    for (let a = incMinor; a <= top; a += incMinor) {
      const plan = planForAmount(r, c, a);
      if (plan && plan.amountMinor === a) out.push(plan);
    }
    if (out.length > 0 && out.length <= maxOptions) return out;
  }
  return [];
}
