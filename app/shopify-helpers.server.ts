/** Admin GraphQL helpers used by the dashboard, redemption and sweep jobs. */
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { buildDiscountInput, currencyDecimals, type DiscountInputOptions, type DiscountSpec } from "./engine";

export interface ShopInfo {
  currencyCode: string;
  decimals: number;
  ianaTimezone: string;
}

const infoCache = new Map<string, { at: number; info: ShopInfo }>();

/** Currency and timezone rarely change, so cache an hour per shop. */
export async function getShopInfo(admin: AdminApiContext, shopDomain: string): Promise<ShopInfo> {
  const hit = infoCache.get(shopDomain);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.info;
  const res = await admin.graphql(`#graphql
    query RewardHubShopInfo { shop { currencyCode ianaTimezone } }`);
  const json = (await res.json()) as { data?: { shop?: { currencyCode: string; ianaTimezone: string } } };
  const s = json.data?.shop;
  const info: ShopInfo = {
    currencyCode: s?.currencyCode ?? "USD",
    decimals: currencyDecimals(s?.currencyCode ?? "USD"),
    ianaTimezone: s?.ianaTimezone ?? "UTC",
  };
  infoCache.set(shopDomain, { at: Date.now(), info });
  return info;
}

export interface CustomerLabel {
  name: string;
  email: string | null;
}

/** Names/emails live in Shopify, not in our DB. Look up a page of customers at once. */
export async function lookupCustomers(admin: AdminApiContext, gids: string[]): Promise<Map<string, CustomerLabel>> {
  const out = new Map<string, CustomerLabel>();
  const unique = [...new Set(gids)].slice(0, 250);
  if (unique.length === 0) return out;
  try {
    const res = await admin.graphql(
      `#graphql
      query RewardHubCustomers($ids: [ID!]!) {
        nodes(ids: $ids) { ... on Customer { id displayName email } }
      }`,
      { variables: { ids: unique } }
    );
    const json = (await res.json()) as { data?: { nodes?: ({ id: string; displayName?: string; email?: string } | null)[] } };
    for (const n of json.data?.nodes ?? []) {
      if (n?.id) out.set(n.id, { name: n.displayName || "Customer", email: n.email ?? null });
    }
  } catch {
    /* names are cosmetic; fall back to ids */
  }
  return out;
}

export async function createDiscountCode(
  admin: AdminApiContext,
  spec: DiscountSpec,
  opts: DiscountInputOptions
): Promise<{ discountId: string }> {
  const built = buildDiscountInput(spec, opts);
  const res =
    built.kind === "free_shipping"
      ? await admin.graphql(
          `#graphql
          mutation RewardHubFreeShipping($d: DiscountCodeFreeShippingInput!) {
            discountCodeFreeShippingCreate(freeShippingCodeDiscount: $d) {
              codeDiscountNode { id }
              userErrors { field code message }
            }
          }`,
          { variables: { d: built.input } }
        )
      : await admin.graphql(
          `#graphql
          mutation RewardHubBasic($d: DiscountCodeBasicInput!) {
            discountCodeBasicCreate(basicCodeDiscount: $d) {
              codeDiscountNode { id }
              userErrors { field code message }
            }
          }`,
          { variables: { d: built.input } }
        );
  const json = (await res.json()) as {
    data?: Record<string, { codeDiscountNode?: { id: string } | null; userErrors?: { message: string }[] } | null>;
    errors?: { message: string }[];
  };
  const payload = json.data?.discountCodeFreeShippingCreate ?? json.data?.discountCodeBasicCreate;
  const errors = [...(json.errors ?? []), ...(payload?.userErrors ?? [])];
  const id = payload?.codeDiscountNode?.id;
  if (!id || errors.length) throw new Error(`Discount creation failed: ${errors.map((e) => e.message).join("; ") || "no id returned"}`);
  return { discountId: id };
}

/** How many times Shopify says a code has been used. found=false if the code no longer exists. */
export async function getCodeUsage(admin: AdminApiContext, code: string): Promise<{ found: boolean; usageCount: number }> {
  const res = await admin.graphql(
    `#graphql
    query RewardHubCodeUsage($code: String!) {
      codeDiscountNodeByCode(code: $code) {
        id
        codeDiscount {
          __typename
          ... on DiscountCodeBasic { asyncUsageCount }
          ... on DiscountCodeFreeShipping { asyncUsageCount }
        }
      }
    }`,
    { variables: { code } }
  );
  const json = (await res.json()) as {
    data?: { codeDiscountNodeByCode?: { codeDiscount?: { asyncUsageCount?: number } } | null };
  };
  const node = json.data?.codeDiscountNodeByCode;
  if (!node) return { found: false, usageCount: 0 };
  return { found: true, usageCount: node.codeDiscount?.asyncUsageCount ?? 0 };
}

export interface CustomerHit {
  id: string; // numeric id
  name: string;
  email: string | null;
  phone: string | null;
}

/** Find customers by name, email or phone (cashier lookup). */
export async function searchCustomers(admin: AdminApiContext, text: string): Promise<CustomerHit[]> {
  const res = await admin.graphql(
    `#graphql
    query RewardHubSearchCustomers($q: String!) {
      customers(first: 8, query: $q) { nodes { id displayName email phone } }
    }`,
    { variables: { q: text } }
  );
  const json = (await res.json()) as { data?: { customers?: { nodes?: { id: string; displayName?: string; email?: string; phone?: string }[] } } };
  return (json.data?.customers?.nodes ?? []).map((n) => ({
    id: n.id.split("/").pop() ?? n.id,
    name: n.displayName || "Customer",
    email: n.email ?? null,
    phone: n.phone ?? null,
  }));
}
