/**
 * POS redemption backend — used by the RewardHub POS UI extension
 * (Smart Grid tile + modal in extensions/rewards-pos).
 *
 * Flow at the till:
 *   1. Staff adds a customer to the POS cart and taps the RewardHub tile.
 *   2. The modal calls GET /pos/redeem?customerId=<numeric id> for the
 *      customer's balance and what they can afford.
 *   3. Staff picks a reward; the modal calls POST /pos/redeem, which reuses
 *      the exact same redeemPoints() as the online storefront — reserve
 *      points first, then create a single-use Shopify discount code.
 *   4. The modal shows the code (and a scannable discount link). Staff
 *      applies it in POS with the native Apply discount tile, or by
 *      scanning the QR for https://<shop>.myshopify.com/discount/<CODE> —
 *      Shopify POS applies discount codes entered or scanned that way.
 *      The code is customer-locked and single-use, so it cannot leak to
 *      another cart.
 *
 * Auth: POS UI extensions send a Shopify session token (ID token) in the
 * Authorization header. authenticate.pos() validates it and gives us the
 * shop (sessionToken.dest). The Admin API context comes from the shop's
 * stored offline session via unauthenticated.admin(shop) — the POS token
 * itself carries no Admin API access.
 *
 * NOT live-tested in a real POS yet: the backend is covered by the same
 * redeemPoints() path the storefront uses (and by scripts/db-check.ts),
 * but the tile/modal need a real POS device + dev store to prove end to
 * end. See extensions/rewards-pos/README.md.
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import prisma from "../db.server";
import { redemptionOptions } from "../engine";
import { maybeSweep, redeemPoints } from "../redemption.server";
import { getActiveConfig, getOrCreateShop } from "../rewards.server";
import { authenticate, unauthenticated } from "../shopify.server";
import { getShopInfo } from "../shopify-helpers.server";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function shopFromDest(dest: unknown): string {
  const host = new URL(String(dest)).host;
  if (!host.endsWith(".myshopify.com")) throw new Error("Invalid shop in session token");
  return host;
}

/** GET /pos/redeem?customerId=123 — balance + redeemable options for the cart's customer. */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  const { sessionToken, cors } = await authenticate.pos(request);
  const shop = shopFromDest(sessionToken.dest);
  const { admin } = await unauthenticated.admin(shop);

  const customerId = new URL(request.url).searchParams.get("customerId");
  if (!customerId || !/^\d+$/.test(customerId)) {
    return cors(Response.json({ ok: false, reason: "missing_customer" }, { status: 400 }));
  }
  const customerGid = `gid://shopify/Customer/${customerId}`;

  const shopRow = await getOrCreateShop(shop);
  const { config } = await getActiveConfig(shopRow.id);
  const info = await getShopInfo(admin, shop);
  await maybeSweep(admin, shop);

  const customer = await prisma.customer.findUnique({
    where: { shopId_shopifyCustomerId: { shopId: shopRow.id, shopifyCustomerId: customerGid } },
  });
  const balance = customer?.balance ?? 0;
  const active = customer
    ? await prisma.redemption.findFirst({
        where: { shopId: shopRow.id, customerId: customer.id, status: "PENDING", expiresAt: { gt: new Date() } },
        orderBy: { createdAt: "desc" },
      })
    : null;

  return cors(
    Response.json({
      ok: true,
      balance,
      pointsLabel: config.pointsLabel,
      currency: { code: info.currencyCode, decimals: info.decimals },
      options: redemptionOptions(config, balance),
      activeCode: active
        ? { code: active.code, expiresAt: active.expiresAt.toISOString(), discountType: active.discountType, amountMinor: active.amountMinor }
        : null,
    })
  );
};

const Body = z.object({
  requestId: z.string().min(8).max(80),
  customerId: z.string().regex(/^\d+$/),
  kind: z.enum(["rate", "catalog"]),
  points: z.number().int().positive().optional(),
  rewardId: z.string().max(64).optional(),
  /** Cart subtotal in minor units, from the POS cart. Checkout re-enforces the cap via the code's minimum. */
  cartSubtotalMinor: z.number().int().nonnegative(),
  shippingMinor: z.number().int().nonnegative().optional(),
});

/** POST /pos/redeem — redeem points for a discount code, for the cart's customer. */
export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  const { sessionToken, cors } = await authenticate.pos(request);
  const shop = shopFromDest(sessionToken.dest);
  const { admin } = await unauthenticated.admin(shop);

  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return cors(Response.json({ ok: false, reason: "bad_request" }, { status: 400 }));
  const b = parsed.data;
  if (b.kind === "rate" && !b.points) return cors(Response.json({ ok: false, reason: "invalid_points" }, { status: 400 }));
  if (b.kind === "catalog" && !b.rewardId) return cors(Response.json({ ok: false, reason: "unknown_reward" }, { status: 400 }));

  const info = await getShopInfo(admin, shop);
  const outcome = await redeemPoints(admin, {
    shopDomain: shop,
    customerGid: `gid://shopify/Customer/${b.customerId}`,
    requestId: b.requestId,
    request: b.kind === "rate" ? { kind: "rate", points: b.points! } : { kind: "catalog", rewardId: b.rewardId! },
    cartSubtotalMinor: b.cartSubtotalMinor,
    // POS sales have no shipping yet; assume non-zero so free-shipping rewards can be claimed.
    shippingMinor: b.shippingMinor ?? 1,
    decimals: info.decimals,
  });
  return cors(Response.json(outcome, { status: outcome.ok ? 200 : 422 }));
};
