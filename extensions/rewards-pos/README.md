# RewardHub POS extension

Redeem a customer's RewardHub points at the till.

- **Smart Grid tile** (`src/Tile.jsx`, `pos.home.tile.render`): enabled when a
  customer is on the cart and the cart has items. Tap it to open the modal.
- **Modal** (`src/Modal.jsx`, `pos.home.modal.render`): shows the customer's
  points balance, lets staff redeem points (rate or catalog reward) for a
  single-use discount code, and applies that code to the cart with the POS
  Cart API (`addCartCodeDiscount`). If applying it automatically fails, the
  code and a scannable QR (`https://<shop>/discount/<CODE>`) are shown, so
  staff can type it into the POS Apply discount tile instead.

Both call the app backend at `src/config.js` `APP_URL` + `/pos/redeem`
(`app/routes/pos.redeem.tsx`), sending a Shopify session token
(`session.getSessionToken()`). The backend verifies the token with
`authenticate.pos()`, then reuses the exact same `redeemPoints()` as the
online storefront — reserve points first, then create the code in Shopify.
Codes are single-use, locked to that customer, and expire in 30 minutes.

## Before the first POS test

1. Set `APP_URL` in `src/config.js` to the URL `shopify app dev` prints (the
   tunnel URL) while testing, and to the production app URL on deploy.
   It is still the template placeholder (`https://example.com`), so the
   tile cannot reach the backend until then.
2. Run `shopify app dev`, open the dev store's POS, add the RewardHub tile
   to the Smart Grid, add a customer + items to a cart, and redeem.
3. The POS user must have permission for the app — if the session token
   comes back empty, the modal says so; log in to POS with a staff account
   that can use the app.

## Fallback (no POS tile needed)

In Shopify Admin, open the customer (Customers > member > Redeem for POS),
enter points and the sale subtotal, and a code is created the same way.
Staff type it into POS or scan its discount link.

## Not yet proven

The tile/modal have not run on a real POS device — they need a POS + dev
store test (step 2 above). The backend path is the same one the storefront
uses and is covered by `scripts/db-check.ts`.
