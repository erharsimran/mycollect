import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";

/**
 * Mandatory privacy webhooks for App Store apps.
 * We keep only Shopify customer ids + points (no names/emails), so:
 *  - customers/data_request: nothing personal beyond points; logged for the merchant to answer.
 *  - customers/redact: delete that customer's local points data.
 *  - shop/redact: delete everything for the shop (48h after uninstall).
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { topic, shop, payload } = await authenticate.webhook(request);
  const t = String(topic).toUpperCase().replace("/", "_");

  if (t === "CUSTOMERS_REDACT") {
    const row = await prisma.shop.findUnique({ where: { domain: shop } });
    const id = payload.customer?.id;
    if (row && id) {
      await prisma.customer.deleteMany({ where: { shopId: row.id, shopifyCustomerId: `gid://shopify/Customer/${id}` } });
    }
  } else if (t === "SHOP_REDACT") {
    await prisma.shop.deleteMany({ where: { domain: shop } }); // cascades to configs, customers, ledger, redemptions
    await prisma.session.deleteMany({ where: { shop } });
  } else {
    console.log(`[compliance] ${t} for ${shop}: we store only Shopify customer ids and points balances.`);
  }
  return new Response();
};
