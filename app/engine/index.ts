// RewardHub engine — public surface for routes and scripts.
// The engine never talks to Shopify: routes translate Shopify payloads
// into these calls, and the engine only ever touches Prisma.

export {
  RewardHubError,
  defaultProgramConfig,
  validateProgramConfig,
  ensureShop,
  getActiveConfig,
  saveConfig,
  DEFAULT_CODE_EXPIRY_MINUTES,
  DEFAULT_POS_HOLD_MINUTES,
} from "./config";
export type { ProgramConfigData } from "./config";

export { toMinorUnits, fromMinorUnits, pointsToCents, centsToPoints } from "./money";

export {
  computeEarnedPoints,
  earnIdempotencyKey,
  earnForOrder,
  checkInIdempotencyKey,
  dayKeyFor,
  checkInForCustomer,
} from "./earn";
export type { EarnOptions, EarnForOrderInput, EarnForOrderResult, CheckInInput, CheckInResult } from "./earn";

export {
  computeReversalPoints,
  refundIdempotencyKey,
  refundForOrder,
} from "./refund";
export type { RefundForOrderInput, RefundForOrderResult } from "./refund";

export {
  minSubtotalCentsFor,
  expiryForChannel,
  generateDiscountCode,
  generatePosHoldRef,
  percentRewardAmountCents,
  planForAmount,
  maxPlan,
  evenMoneyOptions,
  redeemPoints,
  failRedemption,
  settlePosRedemption,
  expireDueRedemptions,
} from "./redeem";
export type {
  RedemptionChannel,
  RewardSpec,
  RedemptionPlan,
  RedeemPointsInput,
  FailRedemptionInput,
  SettlePosRedemptionInput,
  SettlePosRedemptionResult,
} from "./redeem";
