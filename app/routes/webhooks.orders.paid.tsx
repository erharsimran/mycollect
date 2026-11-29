import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { applyEarnEvent, getActiveConfig, getOrCreateShop } from "../rewards.server";
import { markRedemptionsUsed } from "../redemption.server";
import { configNeedsProductLookup, loadProductMeta, orderPaidFromPayload, redemptionCodesFromPayload } from "../shopify-mappers.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, payload, admin } = await authenticate.webhook(request);
  const orderGid = `gid://shopify/Order/${payload.id}`;

  // Codes used on this order are final: their points stay spent.
  await markRedemptionsUsed(shop, redemptionCodesFromPayload(payload), orderGid);

  let products = new Map();
  if (admin && payload.customer?.id) {
    const s = await getOrCreateShop(shop);
    const { config } = await getActiveConfig(s.id);
    if (configNeedsProductLookup(config)) {
      const ids = [
        ...new Set(
          (payload.line_items ?? [])
            .filter((l: { product_id?: number }) => l.product_id)
            .map((l: { product_id: number }) => `gid://shopify/Product/${l.product_id}`)
        ),
      ] as string[];
      products = await loadProductMeta(admin, ids);
    }
  }

  const event = orderPaidFromPayload(payload, products);
  if (event) await applyEarnEvent(shop, event);
  return new Response();
};
