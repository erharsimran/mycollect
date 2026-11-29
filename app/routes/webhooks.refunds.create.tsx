// refunds/create webhook — reverse a proportional share of the points
// an order earned when part or all of it is refunded.
//
// The refund payload carries no customer and no order subtotal, so both
// are recovered from the order's original EARN ledger row: if the order
// earned here, the row exists and its metadata holds the net subtotal
// the points were computed on. If no EARN row exists, the order never
// earned here (guest checkout, or from before the app was installed)
// and there is nothing to reverse — that is a normal skip, logged and
// acknowledged.

import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { ensureShop, getActiveConfig, refundForOrder } from "../engine/index";
import { mapRefund, WebhookMappingError } from "../shopify-mappers.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);

  console.log(`Received ${topic} webhook for ${shop}`);

  let mapped;
  try {
    mapped = mapRefund(payload);
  } catch (error) {
    if (error instanceof WebhookMappingError) {
      console.error(`[rewardhub] refunds/create for ${shop}: ${error.message}`);
      return new Response();
    }
    throw error;
  }

  const shopRow = await ensureShop(db, shop);
  await getActiveConfig(db, shopRow.id);

  const earnRow = await db.ledgerEntry.findFirst({
    where: { shopId: shopRow.id, orderId: mapped.orderId, type: "EARN" },
    select: { customerId: true, metadata: true },
  });
  if (!earnRow) {
    console.log(
      `[rewardhub] refunds/create for ${shop}: no EARN row for ${mapped.orderId}, nothing to reverse`,
    );
    return new Response();
  }

  const customer = await db.customer.findUnique({
    where: { id: earnRow.customerId },
    select: { shopifyCustomerGid: true },
  });
  if (!customer) {
    console.log(
      `[rewardhub] refunds/create for ${shop}: EARN row for ${mapped.orderId} has no customer, nothing to reverse`,
    );
    return new Response();
  }

  const metadata =
    earnRow.metadata !== null && typeof earnRow.metadata === "object"
      ? (earnRow.metadata as { netSubtotalCents?: unknown })
      : {};
  const orderNetSubtotalCents =
    typeof metadata.netSubtotalCents === "number" ? metadata.netSubtotalCents : 0;
  if (orderNetSubtotalCents <= 0) {
    console.log(
      `[rewardhub] refunds/create for ${shop}: EARN row for ${mapped.orderId} recorded no net subtotal, nothing to reverse`,
    );
    return new Response();
  }

  const result = await refundForOrder(db, {
    shopId: shopRow.id,
    customerGid: customer.shopifyCustomerGid,
    orderGid: mapped.orderId,
    refundGid: mapped.refundId,
    refundAmountCents: mapped.refundAmountCents,
    orderNetSubtotalCents,
  });

  if (result.reversedNow) {
    console.log(
      `[rewardhub] refunds/create for ${shop}: reversed ${result.reversed} pts for ${mapped.refundId} on ${mapped.orderId}`,
    );
  } else if (result.entry !== null) {
    // A row already exists for this refund id: a redelivered webhook.
    console.log(
      `[rewardhub] refunds/create for ${shop}: duplicate ${mapped.refundId}, already reversed ${result.reversed} pts`,
    );
  } else {
    console.log(
      `[rewardhub] refunds/create for ${shop}: ${mapped.refundId} reversed nothing (${result.reason ?? "unknown"})`,
    );
  }

  return new Response();
};
