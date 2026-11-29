import { useEffect, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useNavigate } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { getActiveConfig, getOrCreateShop } from "../rewards.server";
import { maybeSweep, redeemPoints, settlePosRedemption } from "../redemption.server";
import { getShopInfo, lookupCustomers, searchCustomers } from "../shopify-helpers.server";
import { evenMoneyOptions, maxPlan, minorToDecimal, planForAmount, toMinorUnits } from "../engine";
import { currencySymbol, formatDateTime, formatMoney, formatPoints } from "../format";
import { MoneyInput } from "../components/fields";
import { Popup, RedeemPopupBody } from "../components/redeem-popup";

/**
 * In-store "Counter": look up a customer (or take the one on the POS cart), show their points,
 * redeem, and apply the discount to the POS sale. Runs inside Shopify POS (shopify.pos.cart)
 * or in any browser, where the cashier types the discount into POS by hand.
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const info = await getShopInfo(admin, session.shop);
  const { config } = await getActiveConfig(shop.id);
  void maybeSweep(admin, session.shop);

  const url = new URL(request.url);
  const q = url.searchParams.get("q")?.trim() ?? "";
  const customerParam = url.searchParams.get("customer") ?? "";

  const results = q ? await searchCustomers(admin, q) : [];

  let customer: null | {
    id: string;
    name: string;
    email: string;
    balance: number;
    open: { id: string; code: string; points: number; amount: string; expires: string }[];
  } = null;
  if (/^\d+$/.test(customerParam)) {
    const gid = `gid://shopify/Customer/${customerParam}`;
    const [row, labels] = await Promise.all([
      prisma.customer.findUnique({ where: { shopId_shopifyCustomerId: { shopId: shop.id, shopifyCustomerId: gid } } }),
      lookupCustomers(admin, [gid]),
    ]);
    const open = row
      ? await prisma.redemption.findMany({
          where: { shopId: shop.id, customerId: row.id, status: "PENDING", shopifyDiscountId: null, expiresAt: { gt: new Date() } },
          orderBy: { createdAt: "desc" },
        })
      : [];
    customer = {
      id: customerParam,
      name: labels.get(gid)?.name ?? `Customer ${customerParam}`,
      email: labels.get(gid)?.email ?? "",
      balance: row?.balance ?? 0,
      open: open.map((o) => ({
        id: o.id,
        code: o.code,
        points: o.points,
        amount: formatMoney(o.amountMinor ?? 0, info.currencyCode, info.decimals),
        expires: formatDateTime(o.expiresAt, info.ianaTimezone),
      })),
    };
  }

  const r = config.redemption;
  return {
    q,
    results,
    customer,
    money: { code: info.currencyCode, decimals: info.decimals, symbol: currencySymbol(info.currencyCode) },
    label: config.pointsLabel,
    redemption: {
      enabled: r.enabled,
      rate: r.rate ?? null,
      minPoints: r.minPoints,
      stepPoints: r.stepPoints,
      maxPercentOfOrderBp: r.maxPercentOfOrderBp,
      // free shipping can't be applied in store
      catalog: r.catalog.filter((i) => i.type !== "free_shipping").map((i) => ({ id: i.id, name: i.name, pointsCost: i.pointsCost })),
    },
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const form = await request.formData();
  const intent = String(form.get("intent"));

  if (intent === "redeem") {
    const customerId = String(form.get("customerId") ?? "");
    const requestId = String(form.get("requestId") ?? "");
    const kind = String(form.get("kind"));
    if (!/^\d+$/.test(customerId) || requestId.length < 8) return { intent: "redeem" as const, ok: false as const, reason: "bad_request" };
    const info = await getShopInfo(admin, session.shop);
    const outcome = await redeemPoints(admin, {
      shopDomain: session.shop,
      customerGid: `gid://shopify/Customer/${customerId}`,
      requestId,
      request: kind === "catalog" ? { kind: "catalog", rewardId: String(form.get("rewardId") ?? "") } : { kind: "rate", points: Number(form.get("points")) },
      cartSubtotalMinor: Math.max(0, Math.round(Number(form.get("cartSubtotalMinor")) || 0)),
      shippingMinor: 0,
      decimals: info.decimals,
      channel: "pos",
    });
    return outcome.ok
      ? { intent: "redeem" as const, ok: true as const, code: outcome.code, amountMinor: outcome.amountMinor ?? 0, pointsSpent: outcome.pointsSpent, balance: outcome.balance }
      : { intent: "redeem" as const, ok: false as const, reason: outcome.reason as string };
  }

  if (intent === "settle") {
    const res = await settlePosRedemption(shop.id, String(form.get("redemptionId")), form.get("action") === "cancel" ? "cancel" : "used");
    return { intent: "settle" as const, ok: res.ok, reason: res.ok ? "" : res.reason };
  }
  return { intent: "redeem" as const, ok: false as const, reason: "bad_request" };
};

const ERRORS: Record<string, string> = {
  insufficient_points: "Not enough points.",
  below_minimum: "That's below the minimum, or the sale is too small for it.",
  invalid_points: "Choose an amount of points.",
  cart_empty: "Add items to the sale first (or enter the sale total).",
  redemption_disabled: "Redeeming points is turned off in Program settings.",
  no_rate_configured: "No points rate is set up in Program settings.",
  unknown_reward: "That reward no longer exists.",
  not_available_in_store: "That reward can't be used in store.",
  bad_request: "Something went wrong. Try again.",
};

export default function Counter() {
  const { q, results, customer, money, label, redemption } = useLoaderData<typeof loader>();
  const shopify = useAppBridge();
  const navigate = useNavigate();
  const fetcher = useFetcher<typeof action>();
  const settler = useFetcher<typeof action>();

  const [query, setQuery] = useState(q);
  const [posCart, setPosCart] = useState<{ subtotalMinor: number | null; customerId: string | null }>({ subtotalMinor: null, customerId: null });
  const [saleMinor, setSaleMinor] = useState<number | undefined>(undefined);
  const [popupOpen, setPopupOpen] = useState(false);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [applied, setApplied] = useState<"applied" | "manual" | "failed" | null>(null);
  const appliedFor = useRef("");
  const autoOpenedFor = useRef("");

  // ---- Shopify POS cart (only exists when running inside POS)
  useEffect(() => {
    const cartApi = shopify.pos?.cart;
    if (!cartApi?.fetch) return;
    const take = (c: { subTotal?: string; customer?: { id?: number } }) => {
      let minor: number | null = null;
      try {
        const cleaned = String(c.subTotal ?? "").replace(/[^0-9.]/g, "");
        if (cleaned) minor = toMinorUnits(cleaned, money.decimals);
      } catch {
        /* leave null */
      }
      setPosCart({ subtotalMinor: minor, customerId: c.customer?.id ? String(c.customer.id) : null });
      if (minor !== null) setSaleMinor(minor);
    };
    cartApi.fetch().then(take).catch(() => {});
    const unsub = cartApi.subscribe?.(take);
    return () => unsub?.();
  }, [shopify, money.decimals]);

  // customer already on the POS cart -> load them
  useEffect(() => {
    if (posCart.customerId && posCart.customerId !== customer?.id) navigate(`/app/counter?customer=${posCart.customerId}`, { replace: true });
  }, [posCart.customerId, customer?.id, navigate]);

  const pick = async (id: string) => {
    try {
      await shopify.pos?.cart?.setCustomer?.({ id: Number(id) });
    } catch {
      /* not in POS, or POS refused: still show the customer */
    }
    navigate(`/app/counter?customer=${id}`);
  };

  // ---- redeem result -> apply to the POS cart
  const result = fetcher.data && fetcher.data.intent === "redeem" ? fetcher.data : null;
  useEffect(() => {
    if (!result?.ok || appliedFor.current === result.code) return;
    appliedFor.current = result.code;
    const cart = shopify.pos?.cart;
    if (!cart?.applyCartDiscount) {
      setApplied("manual");
      return;
    }
    cart
      .applyCartDiscount("FixedAmount", `RewardHub ${result.code}`, minorToDecimal(result.amountMinor, money.decimals))
      .then(() => setApplied("applied"))
      .catch(() => setApplied("failed"));
  }, [result, shopify, money.decimals]);

  useEffect(() => {
    if (result?.ok) setRequestId(crypto.randomUUID()); // next redemption gets a fresh id
  }, [result?.ok]);

  const busy = fetcher.state !== "idle";
  const balance = customer?.balance ?? 0;
  const sale = saleMinor ?? 0;
  const rate = redemption.rate;

  // ---- what to offer: round-money choices, the maximum, and any fixed rewards
  const unit = 10 ** money.decimals;
  const rules = rate
    ? { rate, minPoints: redemption.minPoints, stepPoints: redemption.stepPoints, maxPercentOfOrderBp: redemption.maxPercentOfOrderBp }
    : null;
  const ctx = { balance, saleMinor: sale };
  const options = rules && customer ? evenMoneyOptions(rules, ctx, unit) : [];
  const maxP = rules && customer ? maxPlan(rules, ctx) : null;
  const rewards = redemption.catalog.filter((i) => balance >= i.pointsCost);
  const canRedeem = redemption.enabled && sale > 0 && (options.length > 0 || !!maxP || rewards.length > 0);

  // ask once per customer, as soon as there is something to offer
  useEffect(() => {
    if (!customer || autoOpenedFor.current === customer.id || !canRedeem) return;
    autoOpenedFor.current = customer.id;
    setPopupOpen(true);
  }, [customer, canRedeem]);

  const submit = (extra: Record<string, string>) => {
    setPopupOpen(false);
    fetcher.submit({ intent: "redeem", customerId: customer!.id, requestId, cartSubtotalMinor: String(sale), ...extra }, { method: "POST" });
  };

  return (
    <s-page heading="Counter">
      {popupOpen && customer && (
        <Popup onClose={() => setPopupOpen(false)}>
          <RedeemPopupBody
            name={customer.name}
            balance={balance}
            label={label}
            money={money}
            saleMinor={sale}
            options={options}
            max={maxP}
            catalog={redemption.catalog}
            planFor={(a) => (rules ? planForAmount(rules, ctx, a) : null)}
            busy={busy}
            onPickPoints={(points) => submit({ kind: "rate", points: String(points) })}
            onPickReward={(id) => submit({ kind: "catalog", rewardId: id })}
            onClose={() => setPopupOpen(false)}
          />
        </Popup>
      )}

      <s-section heading="Customer">
        <s-stack direction="block" gap="base">
          {customer ? (
            <s-stack direction="block" gap="small-200">
              <s-heading>{customer.name}</s-heading>
              {customer.email && <s-text color="subdued">{customer.email}</s-text>}
              <s-heading>
                {formatPoints(balance)} {balance === 1 ? label.singular : label.plural}
              </s-heading>
              <s-button variant="tertiary" onClick={() => navigate("/app/counter")}>
                Change customer
              </s-button>
            </s-stack>
          ) : (
            <s-stack direction="block" gap="base">
              <s-text-field
                label="Find a customer"
                value={query}
                details="Name, email or phone. In POS, adding the customer to the sale does this for you."
                onInput={(e) => setQuery(e.currentTarget.value)}
              />
              <s-stack direction="inline">
                <s-button variant="primary" onClick={() => navigate(`/app/counter?q=${encodeURIComponent(query.trim())}`)}>
                  Search
                </s-button>
              </s-stack>
              {q && results.length === 0 && <s-text color="subdued">No customers found for &quot;{q}&quot;.</s-text>}
              {results.map((r) => (
                <s-box key={r.id} padding="base" borderWidth="base" borderRadius="base">
                  <s-stack direction="inline" gap="base" justifyContent="space-between" alignItems="center">
                    <s-stack direction="block" gap="small-200">
                      <s-text type="strong">{r.name}</s-text>
                      <s-text color="subdued">{[r.email, r.phone].filter(Boolean).join(" | ")}</s-text>
                    </s-stack>
                    <s-button onClick={() => pick(r.id)}>Select</s-button>
                  </s-stack>
                </s-box>
              ))}
            </s-stack>
          )}
        </s-stack>
      </s-section>

      {customer && (
        <s-section heading="Use points on this sale">
          <s-stack direction="block" gap="base">
            {!redemption.enabled ? (
              <s-banner tone="warning">Redeeming points is turned off in Program settings.</s-banner>
            ) : (
              <s-stack direction="block" gap="base">
                <MoneyInput
                  label="Sale total before tax"
                  minor={saleMinor}
                  decimals={money.decimals}
                  symbol={money.symbol}
                  details={posCart.subtotalMinor !== null ? "Read from the POS sale." : "Enter the sale total (not read from POS here)."}
                  onChange={(n) => setSaleMinor(n)}
                />

                {result && !result.ok && <s-banner tone="critical">{ERRORS[result.reason] ?? ERRORS.bad_request}</s-banner>}

                <s-stack direction="inline" gap="base" alignItems="center">
                  <s-button variant="primary" disabled={busy || !canRedeem} {...(busy ? { loading: true } : {})} onClick={() => setPopupOpen(true)}>
                    Redeem points
                  </s-button>
                  {!canRedeem && (
                    <s-text color="subdued">
                      {sale <= 0
                        ? "Add items to the sale (or enter the total) to see what points can cover."
                        : `Not enough points yet (minimum ${formatPoints(Math.max(redemption.minPoints, redemption.stepPoints))}), or the sale is too small.`}
                    </s-text>
                  )}
                </s-stack>

                {result?.ok && (
                  <s-banner tone={applied === "applied" ? "success" : "warning"} heading={applied === "applied" ? "Discount applied to the sale" : "One more step"}>
                    {applied === "applied" ? (
                      <s-text>
                        {formatMoney(result.amountMinor, money.code, money.decimals)} off, using {formatPoints(result.pointsSpent)} points (RewardHub {result.code}). Balance now {formatPoints(result.balance)}.
                      </s-text>
                    ) : (
                      <s-stack direction="block" gap="small-200">
                        <s-text>
                          Add a discount to the sale in POS: amount {formatMoney(result.amountMinor, money.code, money.decimals)}, named exactly:
                        </s-text>
                        <s-text type="strong">RewardHub {result.code}</s-text>
                        <s-text color="subdued">The name lets us match the sale automatically. Points used: {formatPoints(result.pointsSpent)}.</s-text>
                      </s-stack>
                    )}
                  </s-banner>
                )}
              </s-stack>
            )}

            {customer.open.length > 0 && (
              <s-stack direction="block" gap="small-200">
                <s-text type="strong">Waiting to be used</s-text>
                {customer.open.map((o) => (
                  <s-box key={o.id} padding="base" borderWidth="base" borderRadius="base">
                    <s-stack direction="block" gap="small-200">
                      <s-text>
                        {o.code}: {o.amount} off, {formatPoints(o.points)} points held until {o.expires}
                      </s-text>
                      <s-stack direction="inline" gap="small-200">
                        <s-button onClick={() => settler.submit({ intent: "settle", redemptionId: o.id, action: "used" }, { method: "POST" })}>Sale done</s-button>
                        <s-button tone="critical" onClick={() => settler.submit({ intent: "settle", redemptionId: o.id, action: "cancel" }, { method: "POST" })}>
                          Cancel, return points
                        </s-button>
                      </s-stack>
                    </s-stack>
                  </s-box>
                ))}
                <s-text color="subdued">Sales that include the code are marked done automatically. Use these buttons if the sale was changed or cancelled.</s-text>
              </s-stack>
            )}
          </s-stack>
        </s-section>
      )}

      <s-section slot="aside" heading="How it works">
        <s-stack direction="block" gap="small-200">
          <s-text>1. Add the customer to the sale (or search here).</s-text>
          <s-text>2. A popup asks how much they want to use: pick $5, $10 and so on, the most possible, or type an amount.</s-text>
          <s-text>3. The discount is added to the sale. Take payment as normal.</s-text>
          <s-text color="subdued">The customer must be on the sale for the purchase to earn points.</s-text>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
