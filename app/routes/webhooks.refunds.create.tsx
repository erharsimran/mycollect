import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { applyRefund } from "../rewards.server";
import { toMinorUnits } from "../engine";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, payload } = await authenticate.webhook(request);

  // Merchandise refunded = sum of refunded line subtotals (excludes shipping/tax adjustments).
  const refundedMinor = (payload.refund_line_items ?? []).reduce(
    (s: number, r: any) => s + toMinorUnits(r.subtotal_set?.shop_money?.amount ?? r.subtotal ?? "0"),
    0
  );
  await applyRefund(shop, {
    orderId: `gid://shopify/Order/${payload.order_id}`,
    refundId: `gid://shopify/Refund/${payload.id}`,
    refundedMinor,
  });
  return new Response();
};
