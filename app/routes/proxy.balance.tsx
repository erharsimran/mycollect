import type { LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { redemptionOptions } from "../engine";
import { getActiveConfig, getOrCreateShop } from "../rewards.server";
import { maybeSweep } from "../redemption.server";
import { getShopInfo } from "../shopify-helpers.server";
import { noStore, proxyContext } from "../proxy.server";

/** GET /apps/rewardhub/balance — everything the storefront widget needs in one call. */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, customerGid } = await proxyContext(request);
  const shopRow = await getOrCreateShop(shop);
  const { config } = await getActiveConfig(shopRow.id);
  const info = await getShopInfo(admin, shop);
  await maybeSweep(admin, shop); // returns points held by expired, unused codes before we read the balance

  const base = {
    pointsLabel: config.pointsLabel,
    currency: { code: info.currencyCode, decimals: info.decimals },
    hasVisitRule: config.earnRules.some((r) => r.enabled && r.trigger === "visit"),
  };
  if (!customerGid) {
    return Response.json({ loggedIn: false, ...base }, { headers: noStore });
  }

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

  return Response.json(
    {
      loggedIn: true,
      balance,
      options: redemptionOptions(config, balance),
      activeCode: active
        ? { code: active.code, expiresAt: active.expiresAt.toISOString(), discountType: active.discountType, amountMinor: active.amountMinor }
        : null,
      ...base,
    },
    { headers: noStore }
  );
};
