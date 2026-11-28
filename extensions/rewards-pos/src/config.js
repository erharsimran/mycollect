/**
 * The app's public URL — the POS extension calls it with a Shopify session
 * token (see app/routes/pos.redeem.tsx, which verifies that token).
 *
 * Set this to the URL `shopify app dev` prints (the tunnel URL) while
 * testing, and to the production app URL on deploy (for example
 * https://rewardhub.harsyntra.com once the production domain is chosen).
 * It must match the app's application_url in shopify.app.toml.
 *
 * TODO: set this before the first POS test — it is still the template
 * placeholder, so the tile will fail to reach the backend until then.
 */
export const APP_URL = "https://example.com";
