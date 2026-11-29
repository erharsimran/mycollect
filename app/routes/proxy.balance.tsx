// GET /proxy/balance — app proxy endpoint for /apps/rewardhub/balance.
// Thin wrapper: the real work (signature check, sweep, balance) lives in
// app/proxy.server.ts so the check script can call it without a server.

import type { LoaderFunctionArgs } from "react-router";
import db from "../db.server";
import { unauthenticated } from "../shopify.server";
import {
  handleProxyBalance,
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

export const loader = async ({ request }: LoaderFunctionArgs) => {
  return handleProxyBalance(request, {
    db,
    secret: process.env.SHOPIFY_API_SECRET || "",
    graphqlForShop,
  });
};
