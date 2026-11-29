// POST /proxy/redeem — app proxy endpoint for /apps/rewardhub/redeem.
// Body: { points, saleSubtotalCents? }. Thin wrapper: the reservation,
// Shopify code creation, and failure rollback live in
// app/proxy.server.ts so the check script can call them without a server.

import type { ActionFunctionArgs } from "react-router";
import db from "../db.server";
import { unauthenticated } from "../shopify.server";
import {
  handleProxyRedeem,
  type GraphqlFn,
} from "../proxy.server";

async function graphqlForShop(shop: string): Promise<GraphqlFn | null> {
  try {
    const { admin } = await unauthenticated.admin(shop);
    return async (query: string, variables: Record<string, unknown>) => {
      const response = await admin.graphql(query, { variables });
      return response.json();
    };
  } catch {
    return null;
  }
}

export const action = async ({ request }: ActionFunctionArgs) => {
  return handleProxyRedeem(request, {
    db,
    secret: process.env.SHOPIFY_API_SECRET || "",
    graphqlForShop,
  });
};
