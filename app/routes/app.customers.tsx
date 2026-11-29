// Customers list — every member of this shop's program.
//
// "Total earned" and "last activity" come from the ledger, not from a
// stored counter: the ledger is the source of truth, so the list
// agrees with the detail page by construction. The list is capped at
// the 50 newest members — a merchant with more than that still sees
// the total count, and pagination can grow from here if it's needed.

import type { LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData } from "react-router";
import db from "../db.server";
import { getAdminShop } from "../admin.server";
import { formatDate, shortCustomerId } from "../admin-helpers";

const PAGE_SIZE = 50;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await getAdminShop(request);
  const shopId = shop.id;

  const [totalCount, customers, earnedByCustomer, activityByCustomer] =
    await Promise.all([
      db.customer.count({ where: { shopId } }),
      db.customer.findMany({
        where: { shopId },
        orderBy: { createdAt: "desc" },
        take: PAGE_SIZE,
        select: {
          id: true,
          shopifyCustomerGid: true,
          balance: true,
          createdAt: true,
        },
      }),
      db.ledgerEntry.groupBy({
        by: ["customerId"],
        where: { shopId, type: "EARN" },
        _sum: { points: true },
      }),
      db.ledgerEntry.groupBy({
        by: ["customerId"],
        where: { shopId },
        _max: { createdAt: true },
      }),
    ]);

  const earned = new Map(
    earnedByCustomer.map((row) => [row.customerId, row._sum.points ?? 0]),
  );
  const lastActivity = new Map(
    activityByCustomer.map((row) => [
      row.customerId,
      row._max.createdAt?.toISOString() ?? null,
    ]),
  );

  return {
    totalCount,
    pageSize: PAGE_SIZE,
    customers: customers.map((customer) => ({
      id: customer.id,
      gid: customer.shopifyCustomerGid,
      balance: customer.balance,
      totalEarned: earned.get(customer.id) ?? 0,
      lastActivity: lastActivity.get(customer.id) ?? null,
      joined: customer.createdAt.toISOString(),
    })),
  };
};

export default function Customers() {
  const { totalCount, pageSize, customers } = useLoaderData<typeof loader>();

  return (
    <s-page heading="Customers">
      <s-paragraph>
        {totalCount === 0
          ? "No members yet. Customers join the program when their first paid order earns points."
          : `Showing ${customers.length} of ${totalCount} members (newest first).`}
      </s-paragraph>

      {customers.length === 0 ? (
        <s-section heading="Members">
          <s-paragraph>
            Nobody has earned points yet — the first paid order from a
            logged-in customer will create their row here.
          </s-paragraph>
        </s-section>
      ) : (
        <s-section heading="Members">
          <s-table>
            <s-table-header-row>
              <s-table-header>Customer</s-table-header>
              <s-table-header format="numeric">Balance</s-table-header>
              <s-table-header format="numeric">Total earned</s-table-header>
              <s-table-header>Last activity</s-table-header>
              <s-table-header>Joined</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {customers.map((customer) => (
                <s-table-row key={customer.id}>
                  <s-table-cell>
                    <Link to={`/app/customers/${customer.id}`}>
                      {shortCustomerId(customer.gid)}
                    </Link>
                  </s-table-cell>
                  <s-table-cell>{customer.balance.toLocaleString()}</s-table-cell>
                  <s-table-cell>
                    {customer.totalEarned.toLocaleString()}
                  </s-table-cell>
                  <s-table-cell>
                    {customer.lastActivity === null
                      ? "—"
                      : formatDate(customer.lastActivity)}
                  </s-table-cell>
                  <s-table-cell>{formatDate(customer.joined)}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
          {totalCount > pageSize && (
            <s-paragraph>
              Only the {pageSize} newest members are shown.
            </s-paragraph>
          )}
        </s-section>
      )}
    </s-page>
  );
}
