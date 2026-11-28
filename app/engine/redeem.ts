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
