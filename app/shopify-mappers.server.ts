/**
 * Turns Shopify webhook payloads into engine events.
 *
 * VERIFY against a real payload before relying on it:
 *   shopify app webhook trigger --topic orders/paid --address <your-url>
 * Field names below follow Shopify's REST-style webhook payloads (shop_money amounts).
 */
import { toMinorUnits, type OrderLine, type OrderPaidEvent } from "./engine";

const gid = (type: string, id: string | number) => `gid://shopify/${type}/${id}`;
const money = (set: any, fallback?: string) => toMinorUnits(set?.shop_money?.amount ?? fallback ?? "0");

export interface ProductMeta {
  collectionIds: string[];
  tags: string[];
  vendor?: string;
}

export function orderPaidFromPayload(payload: any, products: Map<string, ProductMeta>): OrderPaidEvent | null {
  if (!payload.customer?.id) return null; // guest checkout: nobody to credit

  const lines: OrderLine[] = (payload.line_items ?? []).map((li: any): OrderLine => {
    const productId = li.product_id ? gid("Product", li.product_id) : undefined;
    const meta = (productId && products.get(productId)) || { collectionIds: [], tags: [] };
    const qty = Number(li.quantity ?? 1);
    const discounts = (li.discount_allocations ?? []).reduce((s: number, d: any) => s + money(d.amount_set, d.amount), 0);
    return {
      id: gid("LineItem", li.id),
      productId,
      collectionIds: meta.collectionIds,
      tags: meta.tags,
      vendor: meta.vendor ?? li.vendor ?? undefined,
      grossMinor: money(li.price_set, li.price) * qty,
      discountMinor: discounts,
      taxMinor: (li.tax_lines ?? []).reduce((s: number, t: any) => s + money(t.price_set, t.price), 0),
    };
  });

  const shipping = (payload.shipping_lines ?? []).reduce((s: number, l: any) => s + money(l.price_set, l.price), 0);

  return {
    type: "order_paid",
    orderId: gid("Order", payload.id),
    occurredAt: payload.processed_at ?? payload.created_at ?? new Date().toISOString(),
    channel: payload.source_name === "pos" ? "pos" : payload.source_name === "web" ? "online" : "other",
    customer: {
      id: gid("Customer", payload.customer.id),
      // webhook payloads send tags as one comma-separated string
      tags: String(payload.customer.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean),
    },
    lines,
    shippingMinor: shipping,
    isFirstOrder: Number(payload.customer.orders_count) === 1, // verify field exists on your API version
  };
}

/**
 * Product collections/tags are NOT in the webhook payload. Only call this when the active
 * config has rules scoped by collection/tag/vendor (see configNeedsProductLookup).
 */
export async function loadProductMeta(admin: { graphql: Function }, productGids: string[]) {
  const out = new Map<string, ProductMeta>();
  if (productGids.length === 0) return out;
  const res = await admin.graphql(
    `#graphql
    query ProductMeta($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on Product { id tags vendor collections(first: 50) { nodes { id } } }
      }
    }`,
    { variables: { ids: productGids } }
  );
  const json = await res.json();
  for (const n of json.data?.nodes ?? []) {
    if (!n) continue;
    out.set(n.id, { tags: n.tags ?? [], vendor: n.vendor, collectionIds: (n.collections?.nodes ?? []).map((c: any) => c.id) });
  }
  return out;
}

export function configNeedsProductLookup(config: { earnRules: any[] }): boolean {
  const used = (s?: any) => !!s && (s.collectionIds?.length || s.tags?.length || s.vendors?.length);
  return config.earnRules.some(
    (r) => r.enabled && r.reward.type === "per_currency" && (used(r.reward.scope?.include) || used(r.reward.scope?.exclude))
  );
}

const RH_CODE = /RH-[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}/gi;

/**
 * Our redemption codes on a paid order. Online: a real discount code. In store: a manual cart
 * discount that the Counter page names "RewardHub RH-XXXXX-XXXXX".
 */
export function redemptionCodesFromPayload(payload: any): string[] {
  const found = new Set<string>();
  for (const d of payload?.discount_codes ?? []) if (d?.code) found.add(String(d.code).toUpperCase());
  for (const a of payload?.discount_applications ?? []) {
    for (const text of [a?.title, a?.description, a?.code]) {
      for (const m of String(text ?? "").matchAll(RH_CODE)) found.add(m[0].toUpperCase());
    }
  }
  return [...found];
}
