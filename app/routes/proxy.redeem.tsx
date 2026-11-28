import type { ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { redeemPoints } from "../redemption.server";
import { getShopInfo } from "../shopify-helpers.server";
import { noStore, proxyContext } from "../proxy.server";

const Body = z.object({
  requestId: z.string().min(8).max(80),
  kind: z.enum(["rate", "catalog"]),
  points: z.number().int().positive().optional(),
  rewardId: z.string().max(64).optional(),
  /** Cart subtotal in minor units, from /cart.js. Checkout re-enforces the order-share cap via the code's minimum. */
  cartSubtotalMinor: z.number().int().nonnegative(),
  shippingMinor: z.number().int().nonnegative().optional(),
});

/** POST /apps/rewardhub/redeem */
export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  const { admin, shop, customerGid } = await proxyContext(request);
  if (!customerGid) return Response.json({ ok: false, reason: "not_logged_in" }, { status: 401, headers: noStore });

  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ ok: false, reason: "bad_request" }, { status: 400, headers: noStore });
  const b = parsed.data;
  if (b.kind === "rate" && !b.points) return Response.json({ ok: false, reason: "invalid_points" }, { status: 400, headers: noStore });
  if (b.kind === "catalog" && !b.rewardId) return Response.json({ ok: false, reason: "unknown_reward" }, { status: 400, headers: noStore });

  const info = await getShopInfo(admin, shop);
  const outcome = await redeemPoints(admin, {
    shopDomain: shop,
    customerGid,
    requestId: b.requestId,
    request: b.kind === "rate" ? { kind: "rate", points: b.points! } : { kind: "catalog", rewardId: b.rewardId! },
    cartSubtotalMinor: b.cartSubtotalMinor,
    // The cart doesn't know shipping yet; assume non-zero so free-shipping rewards can be claimed.
    shippingMinor: b.shippingMinor ?? 1,
    decimals: info.decimals,
  });
  return Response.json(outcome, { status: outcome.ok ? 200 : 422, headers: noStore });
};
