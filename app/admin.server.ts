// Shared admin plumbing — RewardHub.
//
// Every admin route needs the same three things: an authenticated admin
// session, the Shop row for that store, and (for the customer detail
// page) the Admin GraphQL client. Doing it in one place means a route
// can't forget the shop filter and accidentally read another store's
// data — per-shop isolation is enforced here, not left to each loader.

import { authenticate } from "./shopify.server";
import db from "./db.server";
import { ensureShop } from "./engine/index";

/**
 * Authenticate an embedded-admin request and resolve the shop row.
 * Creates the Shop row on first sight (a merchant can open the app
 * before any webhook has ever arrived, and the dashboard still has to
 * render). Does NOT create a program config — the overview page is
 * read-only and shouldn't write rows just by being viewed.
 */
export async function getAdminShop(request: Request) {
  const { session, admin } = await authenticate.admin(request);
  const shop = await ensureShop(db, session.shop);
  return { session, admin, shop };
}
