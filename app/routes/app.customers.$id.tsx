import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { applyAdjustment, getOrCreateShop } from "../rewards.server";
import { getShopInfo, lookupCustomers } from "../shopify-helpers.server";
import { LEDGER_LABELS, formatDateTime, formatPoints, ledgerNote } from "../format";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const info = await getShopInfo(admin, session.shop);

  const customer = await prisma.customer.findFirst({ where: { id: params.id, shopId: shop.id } });
  if (!customer) throw new Response("Customer not found", { status: 404 });

  const [ledger, open, labels] = await Promise.all([
    prisma.ledgerEntry.findMany({ where: { customerId: customer.id }, orderBy: { createdAt: "desc" }, take: 100 }),
    prisma.redemption.findMany({ where: { customerId: customer.id, status: "PENDING", expiresAt: { gt: new Date() } } }),
    lookupCustomers(admin, [customer.shopifyCustomerId]),
  ]);
  const label = labels.get(customer.shopifyCustomerId);
  const numericId = customer.shopifyCustomerId.split("/").pop();

  return {
    id: customer.id,
    name: label?.name ?? `Customer ${numericId}`,
    email: label?.email ?? "",
    adminUrl: `https://${session.shop}/admin/customers/${numericId}`,
    balance: customer.balance,
    openCodes: open.map((o) => ({ code: o.code, points: o.points, expires: formatDateTime(o.expiresAt, info.ianaTimezone) })),
    ledger: ledger.map((l) => ({
      id: l.id,
      when: formatDateTime(l.createdAt, info.ianaTimezone),
      type: l.type,
      points: l.points,
      note: ledgerNote(l.type, l.meta),
    })),
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const form = await request.formData();
  const points = Number(form.get("points"));
  const reason = String(form.get("reason") ?? "").trim();
  const requestId = String(form.get("requestId") ?? "");
  if (!requestId) return { ok: false as const, error: "Missing request id" };
  if (!reason) return { ok: false as const, error: "Please add a short reason." };

  const res = await applyAdjustment({ shopId: shop.id, customerId: params.id!, points, reason, requestId });
  if (res.ok) return { ok: true as const, balance: res.balance };
  const msg = {
    invalid: "Enter a whole number of points (not zero).",
    would_go_negative: "That would take the balance below zero.",
    not_found: "Customer not found.",
  }[res.reason];
  return { ok: false as const, error: msg };
};

export default function CustomerDetail() {
  const c = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const [points, setPoints] = useState("");
  const [reason, setReason] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.data?.ok) {
      shopify.toast.show("Points updated");
      setPoints("");
      setReason("");
      setRequestId(crypto.randomUUID());
    }
  }, [fetcher.data, shopify]);

  const submit = () => fetcher.submit({ points, reason, requestId }, { method: "POST" });

  return (
    <s-page heading={c.name}>
      <s-link slot="breadcrumb-actions" href="/app/customers">
        Customers
      </s-link>
      <s-section heading="Balance">
        <s-stack direction="block" gap="small-200">
          <s-heading>{formatPoints(c.balance)} points</s-heading>
          {c.email && <s-text color="subdued">{c.email}</s-text>}
          <s-link href={c.adminUrl} target="_blank">
            View in Shopify
          </s-link>
          {c.openCodes.map((o) => (
            <s-text key={o.code}>
              Open code {o.code} ({formatPoints(o.points)} points held, expires {o.expires})
            </s-text>
          ))}
        </s-stack>
      </s-section>

      <s-section heading="Adjust points">
        <s-stack direction="block" gap="base">
          {fetcher.data && !fetcher.data.ok && <s-banner tone="critical">{fetcher.data.error}</s-banner>}
          <s-number-field
            label="Points to add or remove"
            details="Use a negative number to remove points, for example -50."
            value={points}
            onInput={(e) => setPoints(e.currentTarget.value)}
          />
          <s-text-field label="Reason" value={reason} onInput={(e) => setReason(e.currentTarget.value)} />
          <s-button onClick={submit} {...(busy ? { loading: true } : {})}>
            Apply adjustment
          </s-button>
        </s-stack>
      </s-section>

      <s-section heading="History">
        <s-table>
          <s-table-header-row>
            <s-table-header>When</s-table-header>
            <s-table-header>Type</s-table-header>
            <s-table-header>Details</s-table-header>
            <s-table-header format="numeric">Points</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {c.ledger.map((l) => (
              <s-table-row key={l.id}>
                <s-table-cell>{l.when}</s-table-cell>
                <s-table-cell>
                  <s-badge tone={LEDGER_LABELS[l.type]?.tone ?? "neutral"}>{LEDGER_LABELS[l.type]?.label ?? l.type}</s-badge>
                </s-table-cell>
                <s-table-cell>{l.note}</s-table-cell>
                <s-table-cell>{l.points > 0 ? `+${formatPoints(l.points)}` : formatPoints(l.points)}</s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
