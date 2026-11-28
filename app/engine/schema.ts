import { z } from "zod";
import { isValidTimezone } from "./time";

const PosInt = z.number().int().positive();
const NonNegInt = z.number().int().nonnegative();

export const ChannelSchema = z.enum(["online", "pos", "other"]);
export const WindowSchema = z.enum(["day", "week", "month", "year", "lifetime"]);
export const RoundingSchema = z.enum(["floor", "round", "ceil"]);

/** "points" points for every "perMinor" minor units spent. 5 points per $10 => {5, 1000}. */
export const RateSchema = z.object({ points: PosInt, perMinor: PosInt });

const IdSets = z.object({
  productIds: z.array(z.string()).default([]),
  collectionIds: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  vendors: z.array(z.string()).default([]),
});

/** Which order lines count toward a per_currency rule. Omit for "all lines". */
export const LineScopeSchema = z.object({
  include: IdSets.optional(),
  exclude: IdSets.optional(),
});

/** Whether a rule applies to this event at all. Every field is optional; all present fields must pass. */
export const ConditionsSchema = z
  .object({
    minOrderMinor: NonNegInt.optional(),
    maxOrderMinor: NonNegInt.optional(),
    channels: z.array(ChannelSchema).optional(),
    customerTagsAny: z.array(z.string()).optional(),
    customerTagsNone: z.array(z.string()).optional(),
    tiers: z.array(z.string()).optional(),
    firstOrderOnly: z.boolean().optional(),
    activeFrom: z.string().datetime({ offset: true }).optional(),
    activeUntil: z.string().datetime({ offset: true }).optional(),
    /** 0 = Sunday ... 6 = Saturday, evaluated in the shop timezone */
    daysOfWeek: z.array(z.number().int().min(0).max(6)).optional(),
  })
  .default({});

export const SpendBasisSchema = z
  .object({
    /** "after": points on what the customer actually paid for goods. "before": ignore discounts. */
    discounts: z.enum(["after", "before"]).default("after"),
    includeShipping: z.boolean().default(false),
    includeTax: z.boolean().default(false),
  })
  .default({});

export const RewardSchema = z.discriminatedUnion("type", [
  /** Fixed points, e.g. 100 for signing up, or 10 per visit. */
  z.object({ type: z.literal("flat"), points: PosInt }),
  /** Points per amount spent, e.g. 1 per $1, or 5 per $10. */
  z.object({
    type: z.literal("per_currency"),
    rate: RateSchema,
    rounding: RoundingSchema.default("floor"),
    basis: SpendBasisSchema,
    scope: LineScopeSchema.optional(),
  }),
  /** Multiplies every grant in the same event. 20000 = 2x, 15000 = 1.5x. */
  z.object({ type: z.literal("multiplier"), multiplierBp: PosInt }),
]);

export const EarnRuleSchema = z
  .object({
    id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
    name: z.string().min(1).max(120),
    enabled: z.boolean().default(true),
    trigger: z.enum(["order_paid", "visit", "signup", "birthday"]),
    conditions: ConditionsSchema,
    reward: RewardSchema,
    /**
     * Limit grants to once per window. Defaults: visit=day, signup=lifetime, birthday=year,
     * order_paid=every order.
     */
    frequency: z.object({ oncePer: WindowSchema }).optional(),
    /** Rules sharing a group don't stack: only the best one in the group applies. */
    stackGroup: z.string().min(1).max(64).optional(),
    /** Max points this rule can grant in a single event (after multipliers). */
    capPoints: PosInt.optional(),
    /** Higher runs first. Matters for ties and for the per-event cap. */
    priority: z.number().int().default(0),
  })
  .superRefine((r, ctx) => {
    if (r.reward.type === "per_currency" && r.trigger !== "order_paid") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reward"],
        message: "per_currency rewards only work with the order_paid trigger",
      });
    }
    if (r.reward.type === "multiplier" && (r.frequency || r.capPoints)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reward"],
        message: "multiplier rules cannot have frequency or capPoints",
      });
    }
  });

const CatalogBase = z.object({
  id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().min(1).max(120),
  pointsCost: PosInt,
});

export const CatalogItemSchema = z.discriminatedUnion("type", [
  CatalogBase.extend({ type: z.literal("fixed_amount"), valueMinor: PosInt }),
  CatalogBase.extend({
    type: z.literal("percentage"),
    percentBp: z.number().int().min(1).max(10000),
    maxDiscountMinor: PosInt.optional(),
  }),
  CatalogBase.extend({ type: z.literal("free_shipping") }),
]);

export const RedemptionSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Free-form redemption: "points" points are worth "valueMinor" minor units. 100 points = $1 => {100, 100}. */
    rate: z.object({ points: PosInt, valueMinor: PosInt }).optional(),
    minPoints: NonNegInt.default(0),
    stepPoints: PosInt.default(1),
    /** Max share of the cart subtotal that points can cover. 5000 = 50%. */
    maxPercentOfOrderBp: z.number().int().min(1).max(10000).default(10000),
    /** Fixed rewards: "500 points = $5 off", "1000 points = free shipping". */
    catalog: z.array(CatalogItemSchema).default([]),
    codeTtlMinutes: z.number().int().min(5).max(1440).default(30),
  })
  .default({});

export const ProgramConfigSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    timezone: z.string().default("UTC"),
    pointsLabel: z
      .object({ singular: z.string().min(1), plural: z.string().min(1) })
      .default({ singular: "point", plural: "points" }),
    earnRules: z.array(EarnRuleSchema).default([]),
    redemption: RedemptionSchema,
    refunds: z
      .object({ policy: z.enum(["proportional", "full_only", "none"]).default("proportional") })
      .default({}),
    limits: z.object({ maxPointsPerEvent: PosInt.optional() }).default({}),
  })
  .superRefine((c, ctx) => {
    if (!isValidTimezone(c.timezone)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["timezone"], message: `Unknown timezone: ${c.timezone}` });
    }
    const seen = new Set<string>();
    c.earnRules.forEach((r, i) => {
      if (seen.has(r.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["earnRules", i, "id"],
          message: `Duplicate rule id: ${r.id}`,
        });
      }
      seen.add(r.id);
    });
  });

export type ProgramConfig = z.infer<typeof ProgramConfigSchema>;
export type ProgramConfigInput = z.input<typeof ProgramConfigSchema>;
export type EarnRule = z.infer<typeof EarnRuleSchema>;
export type Reward = z.infer<typeof RewardSchema>;
export type Conditions = z.infer<typeof ConditionsSchema>;
export type LineScope = z.infer<typeof LineScopeSchema>;
export type CatalogItem = z.infer<typeof CatalogItemSchema>;
