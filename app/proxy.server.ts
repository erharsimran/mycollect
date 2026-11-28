/**
 * Shared auth for storefront (app proxy) endpoints.
 * Shopify signs proxied requests and, for a logged-in storefront customer, appends
 * `logged_in_customer_id`. We trust that value only because the signature is verified.
 */
import { authenticate } from "./shopify.server";

export async function proxyContext(request: Request) {
  const { admin, session } = await authenticate.public.appProxy(request);
  if (!admin || !session) {
    throw Response.json({ error: "app_not_installed" }, { status: 401 });
  }
  const id = new URL(request.url).searchParams.get("logged_in_customer_id");
  return {
    admin,
    shop: session.shop,
    customerGid: id && /^\d+$/.test(id) ? `gid://shopify/Customer/${id}` : null,
  };
}

export const noStore = { "Cache-Control": "no-store" };
