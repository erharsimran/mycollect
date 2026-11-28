/**
 * Events the adapter builds from Shopify webhooks / storefront calls.
 * All ids are opaque strings (we use Shopify GIDs). All money is minor units.
 */
export type Channel = "online" | "pos" | "other";

export interface CustomerCtx {
  id: string;
  tags: string[];
  tier?: string | null;
}

export interface OrderLine {
  id: string;
  productId?: string;
  collectionIds: string[];
  tags: string[];
  vendor?: string;
  /** unit price x quantity, before discounts */
  grossMinor: number;
  /** discount allocated to this line (line + order level) */
  discountMinor: number;
  taxMinor: number;
}

interface Base {
  occurredAt: string; // ISO 8601
  channel: Channel;
  customer: CustomerCtx;
}

export interface OrderPaidEvent extends Base {
  type: "order_paid";
  orderId: string;
  lines: OrderLine[];
  shippingMinor: number;
  isFirstOrder: boolean;
}
export interface VisitEvent extends Base {
  type: "visit";
}
export interface SignupEvent extends Base {
  type: "signup";
}
export interface BirthdayEvent extends Base {
  type: "birthday";
}

export type EarnEvent = OrderPaidEvent | VisitEvent | SignupEvent | BirthdayEvent;
