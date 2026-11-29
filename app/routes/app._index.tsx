import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { getConfigVersion, getOrCreateShop } from "../rewards.server";
import { maybeSweep } from "../redemption.server";
import { getShopInfo, lookupCustomers } from "../shopify-helpers.server";
import { LEDGER_LABELS, formatDateTime, formatPoints, ledgerNote } from "../format";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const info = await getShopInfo(admin, session.shop);
  const version = await getConfigVersion(shop.id);

  // Best-effort housekeeping: return points for codes that expired unused.
  void maybeSweep(admin, session.shop);

  const since = new Date(Date.now() - 30 * 86_400_000);
  const [members, outstanding, issued, redeemed, pendingCodes, recent] = await Promise.all([
    prisma.customer.count({ where: { shopId: shop.id } }),
    prisma.customer.aggregate({ where: { shopId: shop.id }, _sum: { balance: true } }),
    prisma.ledgerEntry.aggregate({ where: { shopId: shop.id, type: "EARN", createdAt: { gte: since } }, _sum: { points: true } }),
    prisma.ledgerEntry.aggregate({ where: { shopId: shop.id, type: "REDEEM", createdAt: { gte: since } }, _sum: { points: true } }),
    prisma.redemption.count({ where: { shopId: shop.id, status: "PENDING", expiresAt: { gt: new Date() } } }),
    prisma.ledgerEntry.findMany({
      where: { shopId: shop.id },
      orderBy: { createdAt: "desc" },
      take: 10,
      include: { customer: { select: { shopifyCustomerId: true } } },
    }),
  ]);
  const labels = await lookupCustomers(admin, recent.map((r) => r.customer.shopifyCustomerId));

  return {
    shopDomain: session.shop,
    configured: version > 0,
    stats: {
      members,
      outstanding: outstanding._sum.balance ?? 0,
      issued: issued._sum.points ?? 0,
      redeemed: Math.abs(redeemed._sum.points ?? 0),
      pendingCodes,
    },
    recent: recent.map((r) => ({
      id: r.id,
      when: formatDateTime(r.createdAt, info.ianaTimezone),
      type: r.type,
      points: r.points,
      note: ledgerNote(r.type, r.meta),
      customer: labels.get(r.customer.shopifyCustomerId)?.name ?? r.customer.shopifyCustomerId.split("/").pop() ?? "",
    })),
  };
};

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <s-box padding="base" borderWidth="base" borderRadius="base">
      <s-stack direction="block" gap="small-200">
        <s-text color="subdued">{label}</s-text>
        <s-heading>{value}</s-heading>
      </s-stack>
    </s-box>
  );
}

export default function Overview() {
  const { stats, recent, configured, shopDomain } = useLoaderData<typeof loader>();
  const fresh = stats.members === 0;

  return (
    <s-page heading="RewardHub">
      <s-button slot="primary-action" href="/app/program">
        Edit program
      </s-button>
      <s-button slot="secondary-actions" href="/app/counter">
        Open counter (in store)
      </s-button>

      <s-section heading="Selling in store?">
        <s-stack direction="block" gap="base">
          <s-text>Add the customer to the sale in POS, then open the Counter to use their points as a discount.</s-text>
          <s-stack direction="inline">
            <s-button variant="primary" href="/app/counter">
              Open Counter
            </s-button>
          </s-stack>
        </s-stack>
      </s-section>

      {fresh && (
        <s-section heading="Get started">
          <s-ordered-list>
            <s-list-item>
              <s-link href="/app/program">Review your program</s-link>: earn rates, bonuses and what points are worth.
              {!configured && " (A default of 1 point per $1 is already active.)"}
            </s-list-item>
            <s-list-item>
              Add the widget: open{" "}
              <s-link href={`https://${shopDomain}/admin/themes/current/editor?context=apps`} target="_blank">
                the theme editor
              </s-link>
              , add the &quot;Rewards widget&quot; block to a page (for example the customer account page), and save.
            </s-list-item>
            <s-list-item>Place a test order for a customer: points appear here within seconds.</s-list-item>
          </s-ordered-list>
        </s-section>
      )}

      <s-section heading="Last 30 days">
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(160px, 1fr))" gap="base">
          <Metric label="Members" value={formatPoints(stats.members)} />
          <Metric label="Points outstanding" value={formatPoints(stats.outstanding)} />
          <Metric label="Points issued" value={formatPoints(stats.issued)} />
          <Metric label="Points redeemed" value={formatPoints(stats.redeemed)} />
          <Metric label="Open codes" value={formatPoints(stats.pendingCodes)} />
        </s-grid>
      </s-section>

      <s-section heading="Recent activity">
        {recent.length === 0 ? (
          <s-paragraph>No activity yet. Points show up here as soon as a customer places a paid order.</s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>When</s-table-header>
              <s-table-header>Customer</s-table-header>
              <s-table-header>Type</s-table-header>
              <s-table-header>Details</s-table-header>
              <s-table-header format="numeric">Points</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {recent.map((r) => (
                <s-table-row key={r.id}>
                  <s-table-cell>{r.when}</s-table-cell>
                  <s-table-cell>{r.customer}</s-table-cell>
                  <s-table-cell>
                    <s-badge tone={LEDGER_LABELS[r.type]?.tone ?? "neutral"}>{LEDGER_LABELS[r.type]?.label ?? r.type}</s-badge>
                  </s-table-cell>
                  <s-table-cell>{r.note}</s-table-cell>
                  <s-table-cell>{r.points > 0 ? `+${formatPoints(r.points)}` : formatPoints(r.points)}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
