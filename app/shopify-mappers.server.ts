// Shopify webhook payload mappers — RewardHub.
//
// These are pure functions: Shopify payload in, engine input out, no
// Shopify API calls and no database. Keeping the translation separate
// from the routes means the mapping can be tested against reconstructed
// payloads without a running store, and a mapper bug can never take the
// webhook route (or the ledger) down with it.
//
// Two Shopify realities shape this file:
// 1. REST webhook payloads use plain numeric ids (customer.id is 123,
//    not a GID) and decimal strings for money ("50.00"). The engine
//    works in GIDs and integer cents, so the conversion happens here,
//    at the boundary, exactly once.
// 2. Payloads arrive from the outside, so every field is suspect.
//    A missing field is a WebhookMappingError the route can log and
//    acknowledge (returning 200 so Shopify stops redelivering a payload
//    we can never use), never an uncaught crash.

import { toMinorUnits } from "./engine/money";

/** Thrown when a payload is too malformed to map. The route logs it
 * and still returns 200 — a payload missing its order id will never
 * become mappable on retry, so redelivery would only be noise. */
export class WebhookMappingError extends Error {
  readonly code = "mapping_error";

  constructor(message: string) {
    super(message);
    this.name = "WebhookMappingError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A Shopify numeric id, as it arrives in a REST payload (123 or "123"). */
function toShopifyId(value: unknown, field: string): string {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return String(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return value.trim();
  }
  throw new WebhookMappingError(
    `Missing or invalid "${field}" in webhook payload.`,
  );
}

/** A money field ("19.99" or 19.99) in integer cents. A bad amount is a
 * mapping error, not a crash — toMinorUnits already throws, we just
 * translate it into the error the route knows how to handle. */
function toCents(value: unknown, field: string): number {
  try {
    return toMinorUnits(value as string | number);
  } catch {
    throw new WebhookMappingError(
      `Missing or invalid money field "${field}" in webhook payload.`,
    );
  }
}

export interface MappedPaidOrder {
  /** Shopify order GID, e.g. "gid://shopify/Order/5001". */
  orderId: string;
  /** Shopify customer GID, e.g. "gid://shopify/Customer/123". */
  shopifyCustomerGid: string;
  /** Subtotal after discounts, before tax and shipping, in cents. */
  netSubtotalCents: number;
  currency: string;
}

/**
 * Map an orders/paid webhook payload (REST shape) to engine input.
 *
 * The earn base is subtotal_price minus total_discounts: what the
 * customer actually paid for goods. total_price is NOT the base — it
 * includes tax and shipping, and nobody earns points on tax.
 *
 * Returns null for a guest checkout (no customer object): guests earn
 * nothing, and that is a normal skip, not an error.
 */
export function mapPaidOrder(payload: unknown): MappedPaidOrder | null {
  if (!isRecord(payload)) {
    throw new WebhookMappingError("orders/paid payload is not an object.");
  }

  const orderId = `gid://shopify/Order/${toShopifyId(payload.id, "id")}`;

  // No customer means a guest checkout. Not an error — just nothing to do.
  if (payload.customer === null || payload.customer === undefined) {
    return null;
  }
  if (!isRecord(payload.customer)) {
    throw new WebhookMappingError('orders/paid payload "customer" is not an object.');
  }
  const shopifyCustomerGid = `gid://shopify/Customer/${toShopifyId(payload.customer.id, "customer.id")}`;

  // Prefer the subtotal Shopify already computed. If a payload ever
  // arrives without it, rebuild it from the line items — same number,
  // just more work — rather than failing an order that could earn.
  let subtotalCents: number;
  if (payload.subtotal_price !== undefined && payload.subtotal_price !== null) {
    subtotalCents = toCents(payload.subtotal_price, "subtotal_price");
  } else if (Array.isArray(payload.line_items) && payload.line_items.length > 0) {
    subtotalCents = 0;
    for (const item of payload.line_items) {
      if (!isRecord(item)) {
        throw new WebhookMappingError("orders/paid payload has a malformed line_item.");
      }
      const quantity =
        typeof item.quantity === "number" && Number.isInteger(item.quantity) && item.quantity > 0
          ? item.quantity
          : 1;
      subtotalCents += toCents(item.price, "line_items[].price") * quantity;
    }
  } else {
    throw new WebhookMappingError(
      'orders/paid payload has neither "subtotal_price" nor "line_items".',
    );
  }

  const discountCents =
    payload.total_discounts === undefined || payload.total_discounts === null
      ? 0
      : toCents(payload.total_discounts, "total_discounts");

  const netSubtotalCents = subtotalCents - discountCents;
  if (netSubtotalCents < 0) {
    throw new WebhookMappingError(
      `orders/paid payload discounts (${discountCents} cents) exceed the subtotal (${subtotalCents} cents).`,
    );
  }

  return {
    orderId,
    shopifyCustomerGid,
    netSubtotalCents,
    currency: typeof payload.currency === "string" ? payload.currency : "",
  };
}

export interface MappedRefund {
  /** Shopify refund GID, e.g. "gid://shopify/Refund/9001". */
  refundId: string;
  /** Shopify order GID the refund belongs to. */
  orderId: string;
  /** Refunded line-item subtotal, in cents — the earn base, not shipping
   * or tax. 0 for a shipping-only refund (no goods refunded). */
  refundAmountCents: number;
}

/**
 * Map a refunds/create webhook payload (REST shape) to engine input.
 *
 * The refund amount is the sum of refund_line_items[].subtotal: the
 * refunded share of what the order earned on. Shipping and tax are
 * deliberately excluded — the customer never earned points on them, so
 * there is nothing to take back for them.
 *
 * Note what this payload does NOT carry: no customer, and no order
 * subtotal. The route recovers both from the order's original EARN
 * ledger row, which is also how it knows the order earned here at all.
 */
export function mapRefund(payload: unknown): MappedRefund {
  if (!isRecord(payload)) {
    throw new WebhookMappingError("refunds/create payload is not an object.");
  }

  const refundId = `gid://shopify/Refund/${toShopifyId(payload.id, "id")}`;
  const orderId = `gid://shopify/Order/${toShopifyId(payload.order_id, "order_id")}`;

  if (!Array.isArray(payload.refund_line_items)) {
    throw new WebhookMappingError(
      'refunds/create payload is missing "refund_line_items".',
    );
  }

  let refundAmountCents = 0;
  let itemsWithSubtotal = 0;
  for (const item of payload.refund_line_items) {
    if (!isRecord(item)) {
      throw new WebhookMappingError(
        "refunds/create payload has a malformed refund_line_item.",
      );
    }
    if (item.subtotal === undefined || item.subtotal === null) continue;
    refundAmountCents += toCents(item.subtotal, "refund_line_items[].subtotal");
    itemsWithSubtotal++;
  }
  // A non-empty list with no subtotal anywhere is a shape we do not
  // recognise — fail loud instead of silently reversing nothing.
  if (payload.refund_line_items.length > 0 && itemsWithSubtotal === 0) {
    throw new WebhookMappingError(
      'refunds/create payload refund_line_items carry no "subtotal".',
    );
  }

  return { refundId, orderId, refundAmountCents };
}
