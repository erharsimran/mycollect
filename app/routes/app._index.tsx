// RewardHub overview — the admin home page.
//
// Every number here comes from the database: member count and points
// outstanding from the Customer table, issued/redeemed from the ledger,
// open codes from Redemption, recent activity from the last 10 ledger
// rows. The loader also sweeps expired redemptions (the engine's
// expireDueRedemptions) so a code that lapsed returns its points
// without waiting for a scheduled job.
//
// The "get started" checklist is computed from the same data, never
// hardcoded: "program configured" means the merchant saved a config at
// least once (version > 1, or the live config differs from the
// defaults — version 1 is auto-created defaults, which doesn't count
// as configuring anything).

import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import db from "../db.server";
import {
  defaultProgramConfig,
  expireDueRedemptions,
  type ProgramConfigData,
} from "../engine/index";
import { getAdminShop } from "../admin.server";
import {
  formatDateTime,
  ledgerTypeLabel,
  shortCustomerId,
} from "../admin-helpers";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/** True when the live config is still the untouched defaults. */
function isDefaultConfig(config: ProgramConfigData): boolean {
  return (
    (Object.keys(defaultProgramConfig) as (keyof ProgramConfigData)[]).every(
      (key) => config[key] === defaultProgramConfig[key],
    )
  );
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await getAdminShop(request);
  const shopId = shop.id;
  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - THIRTY_DAYS_MS);

  // Expired PENDING redemptions give their points back on dashboard
  // load — a code that lapsed shouldn't hold points hostage until
  // someone remembers to run a sweep.
  await expireDueRedemptions(db, shopId, now);

  const [
    memberCount,
    outstanding,
    issued,
    redeemed,
    openCodes,
    recent,
    liveConfig,
    earnCount,
    redemptionCount,
  ] = await Promise.all([
    db.customer.count({ where: { shopId } }),
    db.customer.aggregate({ where: { shopId }, _sum: { balance: true } }),
    db.ledgerEntry.aggregate({
      where: { shopId, type: "EARN", createdAt: { gte: thirtyDaysAgo } },
      _sum: { points: true },
    }),
    db.ledgerEntry.aggregate({
      where: { shopId, type: "REDEEM", createdAt: { gte: thirtyDaysAgo } },
      _sum: { points: true },
    }),
    db.redemption.count({
      where: { shopId, status: "PENDING", expiresAt: { gt: now } },
    }),
    db.ledgerEntry.findMany({
      where: { shopId },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: {
        id: true,
        type: true,
        points: true,
        createdAt: true,
        customer: {
          select: { id: true, shopifyCustomerGid: true },
        },
      },
    }),
    db.programConfig.findFirst({
      where: { shopId },
      orderBy: { version: "desc" },
      select: { version: true, config: true },
    }),
    db.ledgerEntry.count({ where: { shopId, type: "EARN" } }),
    db.redemption.count({ where: { shopId } }),
  ]);

  // Dates can't cross the loader boundary as Date objects, so the
  // rows are serialised here and formatted in the component.
  return {
    shopDomain: shop.shop,
    stats: {
      members: memberCount,
      pointsOutstanding: outstanding._sum.balance ?? 0,
      pointsIssued30d: issued._sum.points ?? 0,
      // REDEEM rows store negative points; the dashboard shows the
      // amount redeemed as a positive number.
      pointsRedeemed30d: Math.abs(redeemed._sum.points ?? 0),
      openCodes,
    },
    liveVersion: liveConfig?.version ?? null,
    recent: recent.map((entry) => ({
      id: entry.id,
      type: entry.type,
      points: entry.points,
      createdAt: entry.createdAt.toISOString(),
      customerId: entry.customer.id,
      customerGid: entry.customer.shopifyCustomerGid,
    })),
    checklist: {
      // Version 1 is auto-created defaults, so it only counts as
      // "configured" if the merchant saved a new version or changed
      // a value away from the defaults.
      programConfigured:
        liveConfig !== null &&
        (liveConfig.version > 1 ||
          !isDefaultConfig(liveConfig.config as unknown as ProgramConfigData)),
      firstOrderEarned: earnCount > 0,
      firstRedemption: redemptionCount > 0,
    },
  };
};

function Stat({
  label,
  value,
}: {
  label: string;
  value: string;
}) {
  return (
    <s-box padding="base" borderWidth="base" borderRadius="base">
      <s-text>{label}</s-text>
      <s-heading>{value}</s-heading>
    </s-box>
  );
}

function ChecklistItem({
  done,
  label,
  hint,
}: {
  done: boolean;
  label: string;
  hint: string;
}) {
  return (
    <s-list-item>
      <s-stack direction="inline" gap="base">
        <s-badge tone={done ? "success" : "auto"}>
          {done ? "Done" : "To do"}
        </s-badge>
        <s-text>
          {label} — {hint}
        </s-text>
      </s-stack>
    </s-list-item>
  );
}

export default function Overview() {
  const { shopDomain, stats, liveVersion, recent, checklist } =
    useLoaderData<typeof loader>();

  return (
    <s-page heading="RewardHub">
      <s-button slot="primary-action" href="/app/program" variant="primary">
        Edit program
      </s-button>

      <s-section heading={`Overview — ${shopDomain}`}>
        {liveVersion !== null && (
          <s-paragraph>
            Live program: version {liveVersion}. Points rules are versioned —
            saving new rules creates a new version and never rewrites the
            old one.
          </s-paragraph>
        )}
        <s-stack direction="inline" gap="base">
          <Stat label="Members" value={String(stats.members)} />
          <Stat
            label="Points outstanding"
            value={stats.pointsOutstanding.toLocaleString()}
          />
          <Stat
            label="Points issued (30 days)"
            value={stats.pointsIssued30d.toLocaleString()}
          />
          <Stat
            label="Points redeemed (30 days)"
            value={stats.pointsRedeemed30d.toLocaleString()}
          />
          <Stat label="Open discount codes" value={String(stats.openCodes)} />
        </s-stack>
      </s-section>

      <s-section heading="Recent activity">
        {recent.length === 0 ? (
          <s-paragraph>
            No points activity yet. When a customer&apos;s paid order comes
            in, the points they earn will show up here.
          </s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Customer</s-table-header>
              <s-table-header>Activity</s-table-header>
              <s-table-header format="numeric">Points</s-table-header>
              <s-table-header>Date</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {recent.map((entry) => (
                <s-table-row key={entry.id}>
                  <s-table-cell>
                    <Link to={`/app/customers/${entry.customerId}`}>
                      {shortCustomerId(entry.customerGid)}
                    </Link>
                  </s-table-cell>
                  <s-table-cell>{ledgerTypeLabel(entry.type)}</s-table-cell>
                  <s-table-cell>
                    {entry.points > 0 ? `+${entry.points}` : entry.points}
                  </s-table-cell>
                  <s-table-cell>
                    {formatDateTime(entry.createdAt)}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <s-section slot="aside" heading="Get started">
        <s-unordered-list>
          <ChecklistItem
            done={checklist.programConfigured}
            label="Configure your program"
            hint="set points per dollar and rewards on the Program page"
          />
          <ChecklistItem
            done={checklist.firstOrderEarned}
            label="Earn from a paid order"
            hint="the first paid order earns points automatically"
          />
          <ChecklistItem
            done={checklist.firstRedemption}
            label="First redemption"
            hint="a customer redeems points for a discount code"
          />
        </s-unordered-list>
        <s-paragraph>
          The storefront widget step appears here once the widget ships —
          until then there is no widget to add, so it isn&apos;t listed as a
          step.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
