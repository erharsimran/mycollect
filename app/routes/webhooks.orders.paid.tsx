// orders/paid webhook — earn points when an order is paid.
//
// Flow: verify the webhook (authenticate.webhook throws on a bad
// signature, so an unverified request never reaches the code below),
// map the payload, make sure the shop and its program exist, then hand
// the order to the engine. The engine owns idempotency — a redelivered
// webhook returns the original EARN row with earned: false — so this
// route is safe to run twice for the same order.

import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { ensureShop, getActiveConfig, earnForOrder } from "../engine/index";
import { mapPaidOrder, WebhookMappingError } from "../shopify-mappers.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);

  console.log(`Received ${topic} webhook for ${shop}`);

  let mapped;
  try {
    mapped = mapPaidOrder(payload);
  } catch (error) {
    if (error instanceof WebhookMappingError) {
      // Unmappable payloads never become mappable on retry — log it
      // and acknowledge, so Shopify stops redelivering.
      console.error(`[rewardhub] orders/paid for ${shop}: ${error.message}`);
      return new Response();
    }
    throw error;
  }

  if (!mapped) {
    console.log(`[rewardhub] orders/paid for ${shop}: guest checkout, no points earned`);
    return new Response();
  }

  // Webhooks can arrive before any admin has opened the app, so the
  // shop row and its program are created on first sight, not assumed.
  const shopRow = await ensureShop(db, shop);
  await getActiveConfig(db, shopRow.id);

  const result = await earnForOrder(db, {
    shopId: shopRow.id,
    customerGid: mapped.shopifyCustomerGid,
    orderGid: mapped.orderId,
    netSubtotalCents: mapped.netSubtotalCents,
  });

  if (result.earned) {
    console.log(
      `[rewardhub] orders/paid for ${shop}: earned ${result.points} pts for ${mapped.shopifyCustomerGid} on ${mapped.orderId} (net ${mapped.netSubtotalCents} cents, ${mapped.currency})`,
    );
  } else if (result.entry === null) {
    console.log(
      `[rewardhub] orders/paid for ${shop}: ${mapped.orderId} earned 0 points (net subtotal ${mapped.netSubtotalCents} cents)`,
    );
  } else {
    console.log(
      `[rewardhub] orders/paid for ${shop}: duplicate, ${mapped.orderId} already earned ${result.points} pts`,
    );
  }

  return new Response();
};
