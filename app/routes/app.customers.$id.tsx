import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { applyAdjustment, getOrCreateShop } from "../rewards.server";
import { redeemPoints } from "../redemption.server";
import { getShopInfo, lookupCustomers } from "../shopify-helpers.server";
import { LEDGER_LABELS, formatDateTime, formatMoney, formatPoints, ledgerNote } from "../format";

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
    customerGid: customer.shopifyCustomerId,
    decimals: info.decimals,
    currencyCode: info.currencyCode,
    shopDomain: session.shop,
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
  const { admin, session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "adjust");
  const requestId = String(form.get("requestId") ?? "");
  if (!requestId) return { ok: false as const, error: "Missing request id" };

  // ---- Redeem for POS: merchant creates a code for the customer over the phone / at the
  // till when the POS tile is not available. Same redeemPoints() as the storefront and
  // POS extension, so the code is single-use, customer-locked and expires in 30 minutes.
  // The sale subtotal is needed so the "max % of order" cap is computed on the real sale.
  if (intent === "pos-redeem") {
    const info = await getShopInfo(admin, session.shop);
    const points = Number(form.get("posPoints"));
    const subtotal = Number(form.get("posSubtotal"));
    if (!Number.isInteger(points) || points <= 0) return { ok: false as const, error: "Enter whole points to spend." };
    if (!Number.isFinite(subtotal) || subtotal <= 0) return { ok: false as const, error: "Enter the POS sale subtotal." };
    const customer = await prisma.customer.findFirst({ where: { id: params.id, shopId: shop.id } });
    if (!customer) return { ok: false as const, error: "Customer not found." };
    const out = await redeemPoints(admin, {
      shopDomain: session.shop,
      customerGid: customer.shopifyCustomerId,
      requestId,
      request: { kind: "rate", points },
      cartSubtotalMinor: Math.round(subtotal * 10 ** info.decimals),
      shippingMinor: 1,
      decimals: info.decimals,
    });
    if (!out.ok) {
      const msg: Record<string, string> = {
        redemption_disabled: "Redemption is switched off in the program.",
        no_rate_configured: "No points-to-money rate is configured.",
        invalid_points: "Enter whole points to spend.",
        insufficient_points: "The customer does not have that many points.",
        below_minimum: "Below the minimum redemption for this program.",
        cart_empty: "Enter the POS sale subtotal.",
        discount_creation_failed: "Shopify refused the code — no points were spent, try again.",
        request_failed_earlier: "That code request already failed — no points were spent.",
      };
      return { ok: false as const, error: msg[out.reason] ?? "Could not create a code." };
    }
    return { ok: true as const, code: out.code, pointsSpent: out.pointsSpent, amountMinor: out.amountMinor, expiresAt: out.expiresAt, balance: out.balance };
  }

  const points = Number(form.get("points"));
  const reason = String(form.get("reason") ?? "").trim();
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
  const [posPoints, setPosPoints] = useState("");
  const [posSubtotal, setPosSubtotal] = useState("");
  const [posRequestId, setPosRequestId] = useState(() => crypto.randomUUID());
  const busy = fetcher.state !== "idle";
  type PosCode = { code: string; pointsSpent: number; amountMinor: number | null; expiresAt: string; balance: number };
  const posCode = fetcher.data?.ok && "code" in fetcher.data ? (fetcher.data as unknown as PosCode) : null;

  useEffect(() => {
    if (fetcher.data?.ok) {
      if ("code" in fetcher.data) {
        shopify.toast.show(`POS code ${fetcher.data.code} created`);
        setPosPoints("");
        setPosSubtotal("");
        setPosRequestId(crypto.randomUUID());
      } else {
        shopify.toast.show("Points updated");
        setPoints("");
        setReason("");
        setRequestId(crypto.randomUUID());
      }
    }
  }, [fetcher.data, shopify]);

  const submit = () => fetcher.submit({ intent: "adjust", points, reason, requestId }, { method: "POST" });
  const submitPos = () => fetcher.submit({ intent: "pos-redeem", posPoints, posSubtotal, requestId: posRequestId }, { method: "POST" });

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

      <s-section heading="Redeem for POS">
        <s-stack direction="block" gap="base">
          <s-text color="subdued">
            Create a discount code for this customer to use at the till — for when the POS tile isn&apos;t available. The code works once, only
            for this customer, and expires in 30 minutes. Staff type it into POS with the Apply discount tile, or scan its discount link.
          </s-text>
          {fetcher.data && !fetcher.data.ok && <s-banner tone="critical">{fetcher.data.error}</s-banner>}
          {posCode && (
            <s-banner tone="success">
              Code {posCode.code} — {posCode.amountMinor != null ? formatMoney(posCode.amountMinor, c.currencyCode, c.decimals) : ""} off for{" "}
              {formatPoints(posCode.pointsSpent)} points. Expires {formatDateTime(posCode.expiresAt, "UTC")}. Link to scan:{" "}
              https://{c.shopDomain}/discount/{posCode.code}
            </s-banner>
          )}
          <s-number-field
            label="Points to spend"
            details={`Balance: ${formatPoints(c.balance)} points.`}
            value={posPoints}
            onInput={(e) => setPosPoints(e.currentTarget.value)}
          />
          <s-text-field
            label={`POS sale subtotal (${c.currencyCode})`}
            details="Needed so the max-%-of-order cap is worked out on the real sale."
            value={posSubtotal}
            onInput={(e) => setPosSubtotal(e.currentTarget.value)}
          />
          <s-button onClick={submitPos} {...(busy ? { loading: true } : {})}>
            Create POS code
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
