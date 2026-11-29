# mycollect (RewardHub) - full project

Shopify React Router app: points engine, merchant dashboard, redemption (discount codes),
storefront widget (theme app extension), webhooks, privacy webhooks.

## Use it
Option A (recommended): unzip into your existing `~/sites/mycollect`, overwriting files.
Your own `.env`, `.shopify/`, `node_modules/` and `prisma/migrations/` are NOT in this zip, so they are kept.

```bash
cd ~/sites/mycollect
npm install                                  # installs zod@3 and the rest
npx prisma migrate dev --name milestone2     # adds the Redemption table and indexes
npx prisma generate
npm run typecheck
shopify app dev
```

Option B (fresh folder): copy your `.env` (DATABASE_URL) in, then run the same commands.
You'd need `npx prisma migrate dev --name init` instead, and `shopify app dev` will ask you to pick the app again.

## Where things are
- app/engine/           pure rules engine (earn, redeem, refunds, validation)
- app/rewards.server.ts ledger, config versions, adjustments (Postgres, locked + idempotent)
- app/redemption.server.ts  points -> single-use Shopify discount code, expiry sweep
- app/routes/app.*      dashboard (Overview, Program, Customers)
- app/routes/proxy.*    storefront endpoints (balance, redeem, check-in)
- app/routes/webhooks.* orders/paid, refunds/create, compliance, uninstall
- extensions/rewards-widget  theme app block (add it in the theme editor)
- scripts/db-check.ts   25 end-to-end checks for your dev database (self-cleaning)
- shopify.app.toml      scopes + app proxy + webhooks (already set)

See rewardhub-milestone2/README notes in the previous zip for what was tested and what to verify live.

## In-store (Shopify POS)
- Open the app inside POS (tile "mycollect") and tap **Counter**, or open **Counter** in the admin.
- Counter picks up the customer on the POS sale (or searches by name/email/phone). A popup asks how much
  they want to use: round amounts ($5, $10, ...), the most possible, or any amount. It then adds a
  "RewardHub RH-XXXXX-XXXXX" discount to the sale. Take payment as normal.
- The sale must have the customer attached, or it earns no points.
- If the extensions/ folder has anything other than `rewards-widget`, remove it: the app does not use a POS UI extension.
