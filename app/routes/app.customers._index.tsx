import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { getOrCreateShop } from "../rewards.server";
import { getShopInfo, lookupCustomers } from "../shopify-helpers.server";
import { formatDateTime, formatPoints } from "../format";

const PAGE = 25;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const info = await getShopInfo(admin, session.shop);
  const page = Math.max(1, Number(new URL(request.url).searchParams.get("page")) || 1);

  const [total, rows] = await Promise.all([
    prisma.customer.count({ where: { shopId: shop.id } }),
    prisma.customer.findMany({
      where: { shopId: shop.id },
      orderBy: [{ balance: "desc" }, { createdAt: "desc" }],
      skip: (page - 1) * PAGE,
      take: PAGE,
    }),
  ]);
  const ids = rows.map((r) => r.id);
  const [labels, last] = await Promise.all([
    lookupCustomers(admin, rows.map((r) => r.shopifyCustomerId)),
    prisma.ledgerEntry.groupBy({ by: ["customerId"], where: { customerId: { in: ids } }, _max: { createdAt: true } }),
  ]);
  const lastById = new Map(last.map((l) => [l.customerId, l._max.createdAt]));

  return {
    page,
    total,
    hasNext: page * PAGE < total,
    rows: rows.map((r) => ({
      id: r.id,
      name: labels.get(r.shopifyCustomerId)?.name ?? `Customer ${r.shopifyCustomerId.split("/").pop()}`,
      email: labels.get(r.shopifyCustomerId)?.email ?? "",
      balance: r.balance,
      lastActivity: lastById.get(r.id) ? formatDateTime(lastById.get(r.id)!, info.ianaTimezone) : "-",
    })),
  };
};

export default function Customers() {
  const { rows, page, total, hasNext } = useLoaderData<typeof loader>();

  return (
    <s-page heading="Customers">
      <s-section heading={`${formatPoints(total)} members`}>
        {rows.length === 0 ? (
          <s-paragraph>Members appear here after their first paid order or check-in.</s-paragraph>
        ) : (
          <s-stack direction="block" gap="base">
            <s-table>
              <s-table-header-row>
                <s-table-header>Customer</s-table-header>
                <s-table-header>Email</s-table-header>
                <s-table-header format="numeric">Points</s-table-header>
                <s-table-header>Last activity</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {rows.map((r) => (
                  <s-table-row key={r.id}>
                    <s-table-cell>
                      <s-link href={`/app/customers/${r.id}`}>{r.name}</s-link>
                    </s-table-cell>
                    <s-table-cell>{r.email}</s-table-cell>
                    <s-table-cell>{formatPoints(r.balance)}</s-table-cell>
                    <s-table-cell>{r.lastActivity}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
            <s-stack direction="inline" gap="base">
              {page > 1 && <s-button href={`/app/customers?page=${page - 1}`}>Previous</s-button>}
              {hasNext && <s-button href={`/app/customers?page=${page + 1}`}>Next</s-button>}
            </s-stack>
          </s-stack>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
