// POST /proxy/checkin — app proxy endpoint for /apps/rewardhub/checkin.
// No body needed. Thin wrapper: the once-per-day rule lives in the
// engine (checkInForCustomer), the handler in app/proxy.server.ts.

import type { ActionFunctionArgs } from "react-router";
import db from "../db.server";
import { handleProxyCheckin } from "../proxy.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  return handleProxyCheckin(request, {
    db,
    secret: process.env.SHOPIFY_API_SECRET || "",
  });
};
