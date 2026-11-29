// App proxy — RewardHub storefront API.
//
// The storefront widget talks to the app through Shopify's app proxy:
// a request to /apps/rewardhub/balance on the store becomes a request
// to /proxy/balance on this app (the proxy base URL is configured in
// shopify.app.toml). Shopify signs every proxied request, and this
// module is the one place that signature is checked.
//
// Trust boundary, stated plainly:
// - The shop and the customer come ONLY from the signed query params
//   (shop, logged_in_customer_id). A request body may carry points or a
//   subtotal, but never an identity — a body customer id is ignored.
// - The engine never sees Shopify, and this module never touches the
//   ledger directly: points move only through the engine functions.
// - The Shopify discount code is created AFTER the engine reserves the
//   points. If Shopify refuses, the reservation is failed and the
//   points come back. There is no window where a code exists but the
//   points are still in the balance.
//
// The three handlers (handleProxyBalance / handleProxyRedeem /
// handleProxyCheckin) are plain functions over a Request, so the check
// script can call them with stubbed Shopify clients and no server.
// The route files in app/routes/proxy.*.tsx are thin wrappers that
// supply the real secret and the real admin client.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import {
  RewardHubError,
  ensureShop,
  getActiveConfig,
  pointsToCents,
  redeemPoints,
  failRedemption,
  expireDueRedemptions,
  checkInForCustomer,
  minSubtotalCentsFor,
} from "./engine/index";

/** A Shopify Admin GraphQL caller: (query, variables) => parsed JSON body. */
export type GraphqlFn = (
  query: string,
  variables: Record<string, unknown>,
) => Promise<unknown>;

export interface ProxyDeps {
  db: PrismaClient;
  /** The app's client secret (SHOPIFY_API_SECRET) — the HMAC key. */
  secret: string;
  /**
   * Returns a GraphQL caller for the shop, or null when the shop has no
   * admin session (app uninstalled, token expired). Optional: the
   * check-in handler never needs Shopify, and the balance handler
   * degrades to currency: null without one.
   */
  graphqlForShop?: (shop: string) => Promise<GraphqlFn | null>;
}

export interface ProxyContext {
  /** Shop domain from the signed query, e.g. "harsyntra.myshopify.com". */
  shop: string;
  /** Logged-in customer GID from the signed query, or null when logged out. */
  customerGid: string | null;
}

/**
 * Sign a set of query params the way Shopify signs a proxied request:
 * sort by key, join as key=value with &, HMAC-SHA256 with the client
 * secret, hex digest. Values have % escaped as %25 and & as %26 before
 * joining — a customer GID contains neither, but a path_prefix or a
 * future param might, and signing the escaped form is what Shopify
 * does, so the check must do the same.
 */
export function signProxyQuery(
  params: Record<string, string>,
  secret: string,
): string {
  const message = Object.keys(params)
    .sort()
    .map((key) => `${key}=${escapeProxyValue(params[key])}`)
    .join("&");
  return createHmac("sha256", secret).update(message, "utf8").digest("hex");
}

function escapeProxyValue(value: string): string {
  return value.replace(/%/g, "%25").replace(/&/g, "%26");
}

/**
 * Validate a proxied request's signature and return its shop/customer.
 *
 * The raw query string is parsed by hand, not through URLSearchParams:
 * Shopify signs the values as they arrive (percent-encoded), so the
 * check must decode each value and re-escape % and & the documented
 * way, rather than trusting whatever decoding a URL parser did.
 * Comparison is timing-safe. Throws RewardHubError("invalid_signature"
 * or "missing_shop") — the handlers turn those into a 401.
 */
export function validateProxySignature(
  request: Request,
  secret: string,
): ProxyContext {
  const url = new URL(request.url);
  const rawQuery = url.search.startsWith("?")
    ? url.search.slice(1)
    : url.search;

  // [decoded key, raw value] pairs, in arrival order.
  const pairs: Array<[string, string]> = [];
  for (const part of rawQuery.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq === -1) {
      pairs.push([safeDecode(part), ""]);
    } else {
      pairs.push([safeDecode(part.slice(0, eq)), part.slice(eq + 1)]);
    }
  }

  const signature = pairs.find(([key]) => key === "signature")?.[1];
  if (!signature) {
    throw new RewardHubError(
      "invalid_signature",
      "App proxy request is missing its signature.",
    );
  }

  const signed = pairs
    .filter(([key]) => key !== "signature")
    .map(([key, rawValue]) => [key, escapeProxyValue(safeDecode(rawValue))] as [string, string])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const message = signed.map(([key, value]) => `${key}=${value}`).join("&");
  const expected = createHmac("sha256", secret)
    .update(message, "utf8")
    .digest("hex");

  const given = Buffer.from(signature, "utf8");
  const want = Buffer.from(expected, "utf8");
  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    throw new RewardHubError(
      "invalid_signature",
      "App proxy signature does not match.",
    );
  }

  const byKey = new Map(pairs);
  const rawShop = byKey.get("shop");
  if (!rawShop) {
    throw new RewardHubError(
      "missing_shop",
      "App proxy request has no shop parameter.",
    );
  }
  // The values above are still percent-encoded as they arrived — decode
  // them for the caller. (The signature check already ran on the
  // decoded-and-re-escaped form; this is just the return value.)
  const rawCustomerGid = byKey.get("logged_in_customer_id");
  return {
    shop: safeDecode(rawShop),
    customerGid: rawCustomerGid ? safeDecode(rawCustomerGid) : null,
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // A malformed escape is not a valid signed value — treat it literally
    // so the signature check fails instead of throwing a 500.
    return value;
  }
}

/** Balance view for the widget. No customer row yet means balance 0. */
export interface BalanceResult {
  balance: number;
  /** Dollar value of the balance, in cents (integer — never a float). */
  dollarValueCents: number;
  /** Points that buy $1, from the live program. */
  pointsPerDollarValue: number;
  /** Points per daily check-in, 0 when check-in is disabled. */
  visitPoints: number;
  /** Shop currency code when Shopify could be reached, else null. */
  currency: string | null;
}

export async function getBalanceForCustomer(
  db: PrismaClient,
  shopId: string,
  customerGid: string,
): Promise<Omit<BalanceResult, "currency">> {
  const { config } = await getActiveConfig(db, shopId);
  const customer = await db.customer.findUnique({
    where: {
      shopId_shopifyCustomerGid: { shopId, shopifyCustomerGid: customerGid },
    },
    select: { balance: true },
  });
  const balance = customer?.balance ?? 0;
  return {
    balance,
    dollarValueCents: pointsToCents(balance, config.pointsPerDollarValue),
    pointsPerDollarValue: config.pointsPerDollarValue,
    visitPoints: config.visitPoints,
  };
}

/** Best-effort shop currency lookup. Any failure means null, never a throw:
 * the widget already knows the currency from the theme, so a missing
 * currency must not take the balance call down. */
export async function fetchShopCurrency(
  graphql: GraphqlFn,
): Promise<string | null> {
  try {
    const body = (await graphql(`query { shop { currencyCode } }`, {})) as {
      data?: { shop?: { currencyCode?: string | null } | null };
    };
    const code = body?.data?.shop?.currencyCode;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

/**
 * The exact variables for discountCodeBasicCreate. Pure, so the check
 * script can assert the shape that would go to Shopify without calling
 * it.
 *
 * - One customer only: customerSelection locks the code to the redeeming
 *   customer's GID, and appliesOncePerCustomer + usageLimit 1 make it
 *   single-use even if the code leaks.
 * - No combining: the code never stacks with other order/product/
 *   shipping discounts — a points reward is the discount on that order.
 * - Minimum subtotal: when the program caps points per order, the code
 *   itself refuses small orders (defense in depth with the engine's
 *   check, which already refused to reserve the points).
 * - Amounts are Decimal dollars, derived from integer cents: $6.00 is
 *   6, never 5.999999.
 */
export interface DiscountCodeBasicInput {
  title: string;
  code: string;
  startsAt: string;
  endsAt: string;
  customerSelection: { customers: { add: string[] } };
  customerGets: {
    value: { discountAmount: { amount: number; appliesOnEachItem: boolean } };
    items: { all: boolean };
  };
  appliesOncePerCustomer: boolean;
  usageLimit: number;
  combinesWith: {
    orderDiscounts: boolean;
    productDiscounts: boolean;
    shippingDiscounts: boolean;
  };
  minimumRequirement?: {
    subtotal: { greaterThanOrEqualToSubtotal: number };
  };
}

export function buildDiscountCodeInput(input: {
  code: string;
  amountCents: number;
  expiresAt: Date;
  customerGid: string;
  /** Smallest subtotal (cents) at which the reward fits the cap; 0 = no cap. */
  minSubtotalCents: number;
  now?: Date;
}): DiscountCodeBasicInput {
  const startsAt = (input.now ?? new Date()).toISOString();
  const built: DiscountCodeBasicInput = {
    title: `RewardHub ${input.code}`,
    code: input.code,
    startsAt,
    endsAt: input.expiresAt.toISOString(),
    customerSelection: { customers: { add: [input.customerGid] } },
    customerGets: {
      value: {
        discountAmount: {
          amount: input.amountCents / 100,
          appliesOnEachItem: false,
        },
      },
      items: { all: true },
    },
    appliesOncePerCustomer: true,
    usageLimit: 1,
    combinesWith: {
      orderDiscounts: false,
      productDiscounts: false,
      shippingDiscounts: false,
    },
  };
  if (input.minSubtotalCents > 0) {
    built.minimumRequirement = {
      subtotal: {
        greaterThanOrEqualToSubtotal: input.minSubtotalCents / 100,
      },
    };
  }
  return built;
}

const DISCOUNT_CODE_BASIC_CREATE_MUTATION = `#graphql
  mutation discountCodeBasicCreate($basicCodeDiscount: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
      codeDiscountNode {
        id
        codeDiscount {
          ... on DiscountCodeBasic {
            title
            codes(first: 1) {
              nodes {
                code
              }
            }
            startsAt
            endsAt
          }
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

export class DiscountCreationError extends Error {
  readonly userErrors: Array<{ field?: string[] | null; message: string }>;

  constructor(
    message: string,
    userErrors: Array<{ field?: string[] | null; message: string }>,
  ) {
    super(message);
    this.name = "DiscountCreationError";
    this.userErrors = userErrors;
  }
}

/**
 * Create the code in Shopify. Returns the discount node id, stored on
 * the redemption so the admin can trace a code back to Shopify. A
 * userErrors response (e.g. duplicate code, bad input) is a failure,
 * not a partial success — the caller fails the redemption and returns
 * the points.
 */
export async function createDiscountCode(
  graphql: GraphqlFn,
  input: DiscountCodeBasicInput,
): Promise<{ discountId: string }> {
  const body = (await graphql(DISCOUNT_CODE_BASIC_CREATE_MUTATION, {
    basicCodeDiscount: input,
  })) as {
    data?: {
      discountCodeBasicCreate?: {
        codeDiscountNode?: { id?: string | null } | null;
        userErrors?: Array<{
          field?: string[] | null;
          message: string;
          code?: string | null;
        }>;
      } | null;
    };
    errors?: Array<{ message: string }>;
  };

  const result = body?.data?.discountCodeBasicCreate;
  const userErrors = result?.userErrors ?? [];
  const nodeId = result?.codeDiscountNode?.id ?? null;

  if (userErrors.length > 0 || !nodeId) {
    const detail =
      userErrors.map((error) => error.message).join("; ") ||
      body?.errors?.map((error) => error.message).join("; ") ||
      "Shopify returned no discount node.";
    throw new DiscountCreationError(
      `Discount code creation failed: ${detail}`,
      userErrors,
    );
  }
  return { discountId: nodeId };
}

/**
 * Reserve points for an online redemption and build the discount input
 * — everything up to the Shopify call. Runs the expiry sweep first, so
 * a customer whose old code just expired gets those points back before
 * the new balance is checked.
 */
export async function prepareOnlineRedemption(
  db: PrismaClient,
  input: {
    shopId: string;
    customerGid: string;
    points: number;
    saleSubtotalCents?: number;
  },
): Promise<{
  redemption: {
    id: string;
    discountCode: string;
    amountCents: number;
    expiresAt: Date;
  };
  discountInput: DiscountCodeBasicInput;
}> {
  await expireDueRedemptions(db, input.shopId);
  const redemption = await redeemPoints(db, {
    shopId: input.shopId,
    customerGid: input.customerGid,
    points: input.points,
    channel: "online",
    saleSubtotalCents: input.saleSubtotalCents,
  });
  const { config } = await getActiveConfig(db, input.shopId);
  const minSubtotalCents = minSubtotalCentsFor(
    redemption.amountCents,
    config.maxPercentOfOrder,
  );
  const discountInput = buildDiscountCodeInput({
    code: redemption.discountCode,
    amountCents: redemption.amountCents,
    expiresAt: redemption.expiresAt,
    customerGid: input.customerGid,
    minSubtotalCents,
  });
  return { redemption, discountInput };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Map engine/auth errors to HTTP statuses. Anything else is a 500. */
function proxyErrorResponse(error: unknown): Response {
  if (error instanceof RewardHubError) {
    const status =
      error.code === "invalid_signature" || error.code === "missing_shop"
        ? 401
        : error.code === "customer_not_found"
          ? 404
          : error.code === "insufficient_points" ||
              error.code === "max_percent_exceeded"
            ? 422
            : 400;
    return json(
      {
        error: error.code,
        message: error.message,
        details: error.details ?? undefined,
      },
      status,
    );
  }
  console.error("[rewardhub] proxy error:", error);
  return json({ error: "internal_error", message: "Something went wrong." }, 500);
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * GET /apps/rewardhub/balance — the widget's first call. Runs the
 * expiry sweep first (an expired code's points come back before the
 * balance is read), then returns the balance. 401 when nobody is
 * logged in — the widget hides itself on any non-200, so a logged-out
 * visitor never sees the widget at all.
 */
export async function handleProxyBalance(
  request: Request,
  deps: ProxyDeps,
): Promise<Response> {
  try {
    const { shop, customerGid } = validateProxySignature(request, deps.secret);
    if (!customerGid) {
      return json({ error: "not_logged_in" }, 401);
    }
    const shopRow = await ensureShop(deps.db, shop);
    await expireDueRedemptions(deps.db, shopRow.id);
    const balance = await getBalanceForCustomer(deps.db, shopRow.id, customerGid);

    let currency: string | null = null;
    if (deps.graphqlForShop) {
      const graphql = await deps.graphqlForShop(shop).catch(() => null);
      if (graphql) currency = await fetchShopCurrency(graphql);
    }
    return json({ ...balance, currency });
  } catch (error) {
    return proxyErrorResponse(error);
  }
}

/**
 * POST /apps/rewardhub/redeem — body { points, saleSubtotalCents? }.
 *
 * Order of operations, and why: the admin client is obtained BEFORE
 * any points move (a shop with no admin session fails fast, with
 * nothing reserved); then the engine reserves the points; then the
 * code is created in Shopify; if that fails, the reservation is failed
 * and the points come back. The response carries the code the customer
 * pastes at checkout.
 */
export async function handleProxyRedeem(
  request: Request,
  deps: ProxyDeps,
): Promise<Response> {
  try {
    const { shop, customerGid } = validateProxySignature(request, deps.secret);
    if (!customerGid) {
      return json({ error: "not_logged_in" }, 401);
    }

    const body = await readJsonBody(request);
    const points = body?.points;
    const saleSubtotalCents = body?.saleSubtotalCents;
    if (!Number.isInteger(points) || (points as number) <= 0) {
      return json(
        { error: "invalid_request", message: "points must be a positive integer." },
        400,
      );
    }
    if (
      saleSubtotalCents !== undefined &&
      (!Number.isInteger(saleSubtotalCents) ||
        (saleSubtotalCents as number) < 0)
    ) {
      return json(
        {
          error: "invalid_request",
          message: "saleSubtotalCents must be a non-negative integer.",
        },
        400,
      );
    }

    // Fail fast before reserving: no admin client means the code could
    // never be created, so there is nothing to reserve for.
    const graphql = deps.graphqlForShop
      ? await deps.graphqlForShop(shop).catch(() => null)
      : null;
    if (!graphql) {
      return json(
        {
          error: "shopify_unavailable",
          message: "Could not reach the shop to create the discount code.",
        },
        502,
      );
    }

    const shopRow = await ensureShop(deps.db, shop);
    const { redemption, discountInput } = await prepareOnlineRedemption(
      deps.db,
      {
        shopId: shopRow.id,
        customerGid,
        points: points as number,
        saleSubtotalCents: saleSubtotalCents as number | undefined,
      },
    );

    try {
      const { discountId } = await createDiscountCode(graphql, discountInput);
      await deps.db.redemption.update({
        where: { id: redemption.id },
        data: { shopifyDiscountId: discountId },
      });
    } catch (error) {
      await failRedemption(deps.db, {
        shopId: shopRow.id,
        redemptionId: redemption.id,
        reason: "discount_creation_failed",
      });
      if (error instanceof DiscountCreationError) {
        return json(
          {
            error: "discount_creation_failed",
            message: error.message,
            details: error.userErrors,
          },
          502,
        );
      }
      throw error;
    }

    return json({
      code: redemption.discountCode,
      amountCents: redemption.amountCents,
      expiresAt: redemption.expiresAt.toISOString(),
    });
  } catch (error) {
    return proxyErrorResponse(error);
  }
}

/**
 * POST /apps/rewardhub/checkin — daily visit points. No body needed.
 * The engine owns the once-per-day rule; this handler just returns its
 * verdict plus the fresh balance, so the widget can update in place.
 */
export async function handleProxyCheckin(
  request: Request,
  deps: ProxyDeps,
): Promise<Response> {
  try {
    const { shop, customerGid } = validateProxySignature(request, deps.secret);
    if (!customerGid) {
      return json({ error: "not_logged_in" }, 401);
    }
    const shopRow = await ensureShop(deps.db, shop);
    const result = await checkInForCustomer(deps.db, {
      shopId: shopRow.id,
      customerGid,
    });
    const balance = await getBalanceForCustomer(deps.db, shopRow.id, customerGid);
    return json({
      awarded: result.awarded,
      points: result.points,
      alreadyCheckedIn: result.alreadyCheckedIn,
      enabled: result.enabled,
      balance: balance.balance,
      dollarValueCents: balance.dollarValueCents,
    });
  } catch (error) {
    return proxyErrorResponse(error);
  }
}
