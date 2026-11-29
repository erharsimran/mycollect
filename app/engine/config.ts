// Program configuration — RewardHub engine.
//
// A shop's rules are a validated JSON document, not hardcoded code, because
// the whole point of the app is that every seller configures their own
// program: their points per dollar, their signup bonus, their redemption
// rate. And the rules are versioned (see ProgramConfig in the schema):
// saving new rules writes a new row, never edits the live one, so a ledger
// row can always be traced back to the rules that produced it.

import type { Prisma, PrismaClient } from "@prisma/client";

/** The full, validated shape of one shop's rewards program. */
export interface ProgramConfigData {
  /** Points earned per $1 of net spend (after discounts, before tax). */
  pointsPerDollar: number;
  /** Points granted once, when a customer first joins the program. */
  signupPoints: number;
  /** Points granted per store visit / check-in. 0 disables it. */
  visitPoints: number;
  /** Points granted on the customer's birthday. 0 disables it. */
  birthdayPoints: number;
  /** Extra points on a customer's first-ever order. 0 disables it. */
  firstOrderPoints: number;
  /** Spend at or above this (cents) to trigger the big-basket bonus. */
  bigBasketThresholdCents: number | null;
  /** Bonus points for a big basket. 0 disables it. */
  bigBasketPoints: number;
  /** Multiplier on the per-dollar earn on weekend orders. 1 disables it. */
  weekendMultiplier: number;
  /** Points that buy $1 of reward (100 = 100 points is worth $1). */
  pointsPerDollarValue: number;
  /** Max share of an order payable with points (percent). Null = no cap. */
  maxPercentOfOrder: number | null;
  /** How long an online discount code stays usable, in minutes. */
  codeExpiryMinutes: number;
  /** How long a POS points hold stays open, in minutes. */
  posHoldMinutes: number;
}

export const DEFAULT_CODE_EXPIRY_MINUTES = 30;
export const DEFAULT_POS_HOLD_MINUTES = 180;

/** The program a brand-new shop starts with: 1 point per $1, 100 = $1. */
export const defaultProgramConfig: ProgramConfigData = {
  pointsPerDollar: 1,
  signupPoints: 100,
  visitPoints: 0,
  birthdayPoints: 0,
  firstOrderPoints: 0,
  bigBasketThresholdCents: null,
  bigBasketPoints: 0,
  weekendMultiplier: 1,
  pointsPerDollarValue: 100,
  maxPercentOfOrder: null,
  codeExpiryMinutes: DEFAULT_CODE_EXPIRY_MINUTES,
  posHoldMinutes: DEFAULT_POS_HOLD_MINUTES,
};

export class RewardHubError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "RewardHubError";
    this.code = code;
    this.details = details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new RewardHubError(
      "invalid_config",
      `Program config field "${field}" must be a non-negative integer.`,
    );
  }
  return value;
}

function asOptionalNonNegativeInt(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  return asNonNegativeInt(value, field);
}

/**
 * Validate an unknown JSON document into a ProgramConfigData. Unknown
 * fields are dropped (a shop saved by a newer admin version must not break
 * an older reader), and missing fields fall back to the defaults — but a
 * field that is present with a wrong type or an impossible value is
 * rejected outright. A silently-wrong program (e.g. a 0.5 multiplier, or
 * maxPercent 150) would quietly mis-pay every customer, so validation
 * fails loud instead.
 */
export function validateProgramConfig(input: unknown): ProgramConfigData {
  if (!isRecord(input)) {
    throw new RewardHubError("invalid_config", "Program config must be an object.");
  }

  const pointsPerDollar = asNonNegativeInt(
    input.pointsPerDollar ?? defaultProgramConfig.pointsPerDollar,
    "pointsPerDollar",
  );
  const weekendMultiplier =
    typeof input.weekendMultiplier === "number"
      ? input.weekendMultiplier
      : defaultProgramConfig.weekendMultiplier;
  if (!Number.isFinite(weekendMultiplier) || weekendMultiplier < 1) {
    throw new RewardHubError(
      "invalid_config",
      `Program config field "weekendMultiplier" must be a number >= 1.`,
    );
  }

  const maxPercentOfOrder = asOptionalNonNegativeInt(
    input.maxPercentOfOrder ?? defaultProgramConfig.maxPercentOfOrder,
    "maxPercentOfOrder",
  );
  if (maxPercentOfOrder !== null && maxPercentOfOrder > 100) {
    throw new RewardHubError(
      "invalid_config",
      `Program config field "maxPercentOfOrder" must be between 1 and 100, or null.`,
    );
  }

  const pointsPerDollarValue = asNonNegativeInt(
    input.pointsPerDollarValue ?? defaultProgramConfig.pointsPerDollarValue,
    "pointsPerDollarValue",
  );
  if (pointsPerDollarValue === 0) {
    throw new RewardHubError(
      "invalid_config",
      `Program config field "pointsPerDollarValue" must be greater than 0.`,
    );
  }

  return {
    pointsPerDollar,
    signupPoints: asNonNegativeInt(
      input.signupPoints ?? defaultProgramConfig.signupPoints,
      "signupPoints",
    ),
    visitPoints: asNonNegativeInt(
      input.visitPoints ?? defaultProgramConfig.visitPoints,
      "visitPoints",
    ),
    birthdayPoints: asNonNegativeInt(
      input.birthdayPoints ?? defaultProgramConfig.birthdayPoints,
      "birthdayPoints",
    ),
    firstOrderPoints: asNonNegativeInt(
      input.firstOrderPoints ?? defaultProgramConfig.firstOrderPoints,
      "firstOrderPoints",
    ),
    bigBasketThresholdCents: asOptionalNonNegativeInt(
      input.bigBasketThresholdCents ?? defaultProgramConfig.bigBasketThresholdCents,
      "bigBasketThresholdCents",
    ),
    bigBasketPoints: asNonNegativeInt(
      input.bigBasketPoints ?? defaultProgramConfig.bigBasketPoints,
      "bigBasketPoints",
    ),
    weekendMultiplier,
    pointsPerDollarValue,
    maxPercentOfOrder,
    codeExpiryMinutes: asNonNegativeInt(
      input.codeExpiryMinutes ?? defaultProgramConfig.codeExpiryMinutes,
      "codeExpiryMinutes",
    ),
    posHoldMinutes: asNonNegativeInt(
      input.posHoldMinutes ?? defaultProgramConfig.posHoldMinutes,
      "posHoldMinutes",
    ),
  };
}

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Find-or-create a shop row by domain. Webhooks arrive before any admin
 * has ever opened the app, so the engine must not assume the shop row
 * already exists — the first paid order creates it.
 */
export async function ensureShop(
  db: Db,
  shopDomain: string,
  name?: string,
) {
  return db.shop.upsert({
    where: { shop: shopDomain },
    update: name ? { name } : {},
    create: { shop: shopDomain, name },
  });
}

/**
 * The live config for a shop: the highest version row. If the shop has
 * never saved a config, version 1 is created from the defaults, so the
 * engine always has rules to apply and the first order just works.
 * The unique (shopId, version) constraint is the guard here: if two
 * requests race to create version 1, one of them hits the constraint and
 * we simply re-read the row the other one wrote.
 */
export async function getActiveConfig(
  db: Db,
  shopId: string,
): Promise<{ version: number; config: ProgramConfigData }> {
  const latest = await db.programConfig.findFirst({
    where: { shopId },
    orderBy: { version: "desc" },
  });
  if (latest) {
    return { version: latest.version, config: validateProgramConfig(latest.config) };
  }

  try {
    const created = await db.programConfig.create({
      data: {
        shopId,
        version: 1,
        config: defaultProgramConfig as unknown as Prisma.InputJsonValue,
      },
    });
    return { version: created.version, config: defaultProgramConfig };
  } catch {
    // Lost a race to create version 1 — the winner's row is now there.
    const retry = await db.programConfig.findFirst({
      where: { shopId },
      orderBy: { version: "desc" },
    });
    if (!retry) throw new Error(`Could not create or read config for shop ${shopId}`);
    return { version: retry.version, config: validateProgramConfig(retry.config) };
  }
}

/**
 * Save a new program version for a shop. The caller passes the raw JSON
 * (e.g. from the admin rule builder); it is validated here, then stored
 * as version max+1. Nothing is ever updated in place.
 */
export async function saveConfig(
  db: Db,
  shopId: string,
  input: unknown,
) {
  const config = validateProgramConfig(input);
  const latest = await db.programConfig.findFirst({
    where: { shopId },
    orderBy: { version: "desc" },
    select: { version: true },
  });
  return db.programConfig.create({
    data: {
      shopId,
      version: (latest?.version ?? 0) + 1,
      config: config as unknown as Prisma.InputJsonValue,
    },
  });
}
