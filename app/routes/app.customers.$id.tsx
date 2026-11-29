// Customer detail — one member's balance, full ledger history, and a
// manual points adjustment.
//
// The name and email are fetched live from Shopify Admin GraphQL on
// every load — the database deliberately stores only the customer GID,
// so there is no stale copy of personal data to go wrong. If that
// fetch fails (or Shopify has no such customer any more) the page
// still renders and says so plainly instead of inventing a name.
//
// Adjustments write an ADJUST ledger row and update the cached balance
// in one transaction, exactly like the engine's own writes — the
// balance is never edited on its own. A negative adjustment that would
// take the balance below zero is refused.

import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import {
  Form,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Prisma } from "@prisma/client";
import db from "../db.server";
import { getAdminShop } from "../admin.server";
import { getActiveConfig, RewardHubError } from "../engine/index";
import {
  formatDateTime,
  ledgerTypeLabel,
  shortCustomerId,
} from "../admin-helpers";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, shop } = await getAdminShop(request);

  const customer = await db.customer.findFirst({
    where: { id: params.id, shopId: shop.id },
    select: {
      id: true,
      shopifyCustomerGid: true,
      balance: true,
      tier: true,
      createdAt: true,
    },
  });
  if (!customer) {
    throw new Response("Customer not found", { status: 404 });
  }

  const ledger = await db.ledgerEntry.findMany({
    where: { shopId: shop.id, customerId: customer.id },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: {
      id: true,
      type: true,
      points: true,
      orderId: true,
      configVersion: true,
      createdAt: true,
    },
  });

  // Live lookup, best effort: a failure here must not take the whole
  // page down — the ledger below is the important part.
  let shopifyCustomer: { displayName: string | null; email: string | null } | null =
    null;
  try {
    const response = await admin.graphql(
      `#graphql
        query getCustomer($id: ID!) {
          customer(id: $id) {
            displayName
            email
          }
        }`,
      { variables: { id: customer.shopifyCustomerGid } },
    );
    const body = (await response.json()) as {
      data?: {
        customer?: { displayName?: string | null; email?: string | null } | null;
      };
    };
    const found = body.data?.customer ?? null;
    shopifyCustomer = found
      ? {
          displayName: found.displayName ?? null,
          email: found.email ?? null,
        }
      : null;
  } catch (error) {
    console.error(
      `[rewardhub] customer lookup failed for ${customer.shopifyCustomerGid}:`,
      error,
    );
  }

  return {
    customer: {
      id: customer.id,
      gid: customer.shopifyCustomerGid,
      balance: customer.balance,
      tier: customer.tier,
      joined: customer.createdAt.toISOString(),
    },
    shopifyCustomer,
    ledger: ledger.map((entry) => ({
      id: entry.id,
      type: entry.type,
      points: entry.points,
      orderId: entry.orderId,
      configVersion: entry.configVersion,
      createdAt: entry.createdAt.toISOString(),
    })),
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { shop } = await getAdminShop(request);
  const form = await request.formData();

  const pointsRaw = form.get("points");
  const reason = String(form.get("reason") ?? "").trim();

  const points =
    pointsRaw === null || pointsRaw === "" ? NaN : Number(pointsRaw);
  if (!Number.isInteger(points) || points === 0) {
    return {
      ok: false as const,
      error: "Points must be a whole number other than zero.",
    };
  }
  if (reason === "") {
    return {
      ok: false as const,
      error: "Give a reason — adjustments are audited in the ledger.",
    };
  }

  try {
    const newBalance = await db.$transaction(async (tx) => {
      const customer = await tx.customer.findFirst({
        where: { id: params.id, shopId: shop.id },
        select: { id: true, balance: true },
      });
      if (!customer) {
        throw new RewardHubError(
          "customer_not_found",
          "That customer no longer exists in this shop.",
        );
      }
      // A merchant can take points away, but never below zero — the
      // balance is a record of what was earned, not a debt the
      // customer owes.
      if (points < 0 && customer.balance + points < 0) {
        throw new RewardHubError(
          "insufficient_points",
          `Customer has ${customer.balance} points — cannot remove ${-points}.`,
          { balance: customer.balance, requested: points },
        );
      }

      const { version } = await getActiveConfig(tx, shop.id);
      await tx.ledgerEntry.create({
        data: {
          shopId: shop.id,
          customerId: customer.id,
          type: "ADJUST",
          points,
          idempotencyKey: `adjust:${crypto.randomUUID()}`,
          configVersion: version,
          metadata: { reason } as Prisma.InputJsonValue,
        },
      });
      const updated = await tx.customer.update({
        where: { id: customer.id },
        data: { balance: { increment: points } },
        select: { balance: true },
      });
      return updated.balance;
    });
    return { ok: true as const, newBalance };
  } catch (error) {
    if (error instanceof RewardHubError) {
      return { ok: false as const, error: error.message };
    }
    throw error;
  }
};

export default function CustomerDetail() {
  const { customer, shopifyCustomer, ledger } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const saving = navigation.state === "submitting";

  const name = shopifyCustomer?.displayName ?? null;
  const email = shopifyCustomer?.email ?? null;

  return (
    <s-page heading={name ?? shortCustomerId(customer.gid)}>
      <s-stack direction="block" gap="base">
        <s-paragraph>
          {name !== null ? (
            <>
              {name}
              {email !== null ? ` (${email})` : ""}
            </>
          ) : (
            "Unknown customer — Shopify returned no name for this account."
          )}
        </s-paragraph>
        <s-paragraph>
          Shopify customer: {customer.gid}
          {customer.tier !== null ? ` · Tier: ${customer.tier}` : ""}
          {` · Joined ${formatDateTime(customer.joined)}`}
        </s-paragraph>
        <s-heading>Balance: {customer.balance.toLocaleString()} points</s-heading>
      </s-stack>

      {actionData?.ok === true && (
        <s-banner tone="success" heading="Adjustment saved">
          New balance: {actionData.newBalance.toLocaleString()} points.
        </s-banner>
      )}
      {actionData?.ok === false && (
        <s-banner tone="critical" heading="Could not adjust points">
          {actionData.error}
        </s-banner>
      )}

      <s-section heading="Adjust points">
        <s-paragraph>
          Add or remove points manually — for goodwill, or to fix a
          mistake. Every adjustment is written to the ledger with your
          reason, so it can always be explained later.
        </s-paragraph>
        <Form method="post">
          <s-stack direction="block" gap="base">
            <s-number-field
              label="Points (negative to remove)"
              name="points"
              step={1}
            />
            <s-text-field label="Reason" name="reason" />
            <s-button
              type="submit"
              variant="primary"
              {...(saving ? { loading: true } : {})}
            >
              Save adjustment
            </s-button>
          </s-stack>
        </Form>
      </s-section>

      <s-section heading="Ledger history">
        {ledger.length === 0 ? (
          <s-paragraph>No points activity for this customer yet.</s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Date</s-table-header>
              <s-table-header>Activity</s-table-header>
              <s-table-header format="numeric">Points</s-table-header>
              <s-table-header>Order</s-table-header>
              <s-table-header format="numeric">Rules v</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {ledger.map((entry) => (
                <s-table-row key={entry.id}>
                  <s-table-cell>
                    {formatDateTime(entry.createdAt)}
                  </s-table-cell>
                  <s-table-cell>{ledgerTypeLabel(entry.type)}</s-table-cell>
                  <s-table-cell>
                    {entry.points > 0 ? `+${entry.points}` : entry.points}
                  </s-table-cell>
                  <s-table-cell>
                    {entry.orderId !== null
                      ? `#${entry.orderId.split("/").pop()}`
                      : "—"}
                  </s-table-cell>
                  <s-table-cell>{entry.configVersion}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>
    </s-page>
  );
}
