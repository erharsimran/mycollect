// In-store Counter — redeem a customer's points at the till.
//
// One page, four steps: search the customer, enter the sale total,
// pick a reward, settle the hold. State lives in URL search params
// (q, customer, sale, hold), so a refresh or a back-button tap at the
// till never loses the sale in progress.
//
// The till discount is NOT a Shopify discount code: the engine
// reserves the points as a POS hold (3 hours, no code — see
// app/engine/redeem.ts), and the discount is applied to the POS cart
// from this page when it runs inside Shopify POS. When the page is
// not inside POS — the admin open on a laptop, for example — the hold
// card states the amount plainly so the cashier applies it manually
// at the till. The page never claims the discount was applied unless
// the POS cart call actually succeeded.
//
// Searching never creates a Customer row: a customer with no row yet
// shows 0 points and can still be enrolled later, when their first
// order earns. Redeeming for a customer with no row is refused by the
// engine (customer_not_found) — the till cannot spend points that
// were never earned.

import { useEffect, useRef, useState } from "react";
import {
  Form,
  Link,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import db from "../db.server";
import { getAdminShop } from "../admin.server";
import {
  defaultProgramConfig,
  evenMoneyOptions,
  fromMinorUnits,
  maxPlan,
  redeemPoints,
  RewardHubError,
  settlePosRedemption,
  toMinorUnits,
  validateProgramConfig,
  type RedemptionPlan,
} from "../engine/index";
import { formatDateTime } from "../admin-helpers";

const SEARCH_QUERY = `#graphql
  query counterSearchCustomers($query: String!) {
    customers(first: 10, query: $query) {
      edges {
        node {
          id
          displayName
          email
          phone
        }
      }
    }
  }`;

const CUSTOMER_QUERY = `#graphql
  query counterGetCustomer($id: ID!) {
    customer(id: $id) {
      id
      displayName
      email
      phone
    }
  }`;

interface ShopifyCustomerNode {
  id: string;
  displayName?: string | null;
  email?: string | null;
  phone?: string | null;
}

interface SearchResult {
  gid: string;
  displayName: string | null;
  email: string | null;
  phone: string | null;
  /** Null when the customer has no program row yet (0 points). */
  balance: number | null;
}

async function searchShopifyCustomers(
  admin: { graphql: (query: string, options: { variables: Record<string, unknown> }) => Promise<Response> },
  query: string,
): Promise<ShopifyCustomerNode[]> {
  const response = await admin.graphql(SEARCH_QUERY, { variables: { query } });
  const body = (await response.json()) as {
    data?: { customers?: { edges?: { node?: ShopifyCustomerNode }[] } };
  };
  return (body.data?.customers?.edges ?? []).map((edge) => edge.node!);
}

async function fetchShopifyCustomer(
  admin: { graphql: (query: string, options: { variables: Record<string, unknown> }) => Promise<Response> },
  gid: string,
): Promise<ShopifyCustomerNode | null> {
  const response = await admin.graphql(CUSTOMER_QUERY, { variables: { id: gid } });
  const body = (await response.json()) as {
    data?: { customer?: ShopifyCustomerNode | null };
  };
  return body.data?.customer ?? null;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop } = await getAdminShop(request);
  const shopId = shop.id;
  const url = new URL(request.url);

  const q = (url.searchParams.get("q") ?? "").trim();
  const customerGid = (url.searchParams.get("customer") ?? "").trim();
  const saleParam = (url.searchParams.get("sale") ?? "").trim();
  const holdId = (url.searchParams.get("hold") ?? "").trim();
  const settledId = (url.searchParams.get("settledId") ?? "").trim();
  const settledOutcome = url.searchParams.get("settled") ?? "";

  // --- Step 1: search. Best effort — a Shopify hiccup must not take
  // the whole till page down, it just means no results this time.
  let results: SearchResult[] = [];
  let searchError: string | null = null;
  if (q !== "") {
    try {
      const nodes = await searchShopifyCustomers(admin, q);
      const gids = nodes.map((node) => node.id);
      const rows = await db.customer.findMany({
        where: { shopId, shopifyCustomerGid: { in: gids } },
        select: { shopifyCustomerGid: true, balance: true },
      });
      const balanceByGid = new Map(
        rows.map((row) => [row.shopifyCustomerGid, row.balance]),
      );
      results = nodes.map((node) => ({
        gid: node.id,
        displayName: node.displayName ?? null,
        email: node.email ?? null,
        phone: node.phone ?? null,
        balance: balanceByGid.get(node.id) ?? null,
      }));
    } catch (error) {
      console.error(`[rewardhub] counter search failed for ${JSON.stringify(q)}:`, error);
      searchError = "Customer search failed — check the connection and try again.";
    }
  }

  // --- Step 2: the selected customer. Read-only config lookup: the
  // till page must not write a program row just by being opened.
  let selected: {
    gid: string;
    displayName: string | null;
    email: string | null;
    phone: string | null;
    balance: number;
    balanceValueCents: number;
    hasRow: boolean;
  } | null = null;
  let rate: number | null = null;
  let posHoldMinutes: number | null = null;
  let saleSubtotalCents: number | null = null;
  let saleError: string | null = null;
  let options: RedemptionPlan[] = [];
  let max: RedemptionPlan | null = null;

  if (customerGid !== "") {
    const [node, row, latestConfig] = await Promise.all([
      fetchShopifyCustomer(admin, customerGid).catch(() => null),
      db.customer.findUnique({
        where: { shopId_shopifyCustomerGid: { shopId, shopifyCustomerGid: customerGid } },
        select: { balance: true },
      }),
      db.programConfig.findFirst({
        where: { shopId },
        orderBy: { version: "desc" },
        select: { config: true },
      }),
    ]);
    const config = latestConfig
      ? validateProgramConfig(latestConfig.config)
      : defaultProgramConfig;
    rate = config.pointsPerDollarValue;
    posHoldMinutes = config.posHoldMinutes;

    const balance = row?.balance ?? 0;
    selected = {
      gid: customerGid,
      displayName: node?.displayName ?? null,
      email: node?.email ?? null,
      phone: node?.phone ?? null,
      balance,
      balanceValueCents: Math.floor((balance / config.pointsPerDollarValue) * 100),
      hasRow: row !== null,
    };

    // --- Step 3: the sale total unlocks the redeem options. The
    // cashier always has a sale total at the till, so the page asks
    // for it instead of guessing — the cap (if the program has one)
    // is enforced against this sale.
    if (saleParam !== "") {
      try {
        saleSubtotalCents = toMinorUnits(saleParam);
      } catch {
        saleError = `Enter the sale total like 25.50 — ${JSON.stringify(saleParam)} is not an amount.`;
      }
    }
    if (saleSubtotalCents !== null && balance > 0) {
      const input = {
        balance,
        pointsPerDollarValue: config.pointsPerDollarValue,
        saleSubtotalCents,
        maxPercentOfOrder: config.maxPercentOfOrder,
      };
      options = evenMoneyOptions(input);
      max = maxPlan(input);
    }
  }

  // --- Step 4: an open hold, after a redeem (or a refresh mid-sale).
  let hold: {
    id: string;
    code: string;
    points: number;
    amountCents: number;
    status: string;
    expiresAt: string;
  } | null = null;
  if (holdId !== "") {
    const redemption = await db.redemption.findFirst({
      where: { id: holdId, shopId, channel: "pos" },
      select: {
        id: true,
        discountCode: true,
        points: true,
        amountCents: true,
        status: true,
        expiresAt: true,
      },
    });
    if (redemption) {
      hold = {
        id: redemption.id,
        code: redemption.discountCode,
        points: redemption.points,
        amountCents: redemption.amountCents,
        status: redemption.status,
        expiresAt: redemption.expiresAt.toISOString(),
      };
    }
  }

  // A settled hold, after Sale complete / Cancel — the confirmation.
  let settled: {
    id: string;
    outcome: string;
    points: number;
    amountCents: number;
    status: string;
  } | null = null;
  if (settledId !== "" && (settledOutcome === "used" || settledOutcome === "cancel")) {
    const redemption = await db.redemption.findFirst({
      where: { id: settledId, shopId, channel: "pos" },
      select: { id: true, points: true, amountCents: true, status: true },
    });
    if (redemption) {
      settled = {
        id: redemption.id,
        outcome: settledOutcome,
        points: redemption.points,
        amountCents: redemption.amountCents,
        status: redemption.status,
      };
    }
  }

  return {
    q,
    searchError,
    results,
    selected,
    rate,
    posHoldMinutes,
    sale: saleParam,
    saleSubtotalCents,
    saleError,
    options,
    max,
    hold,
    settled,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await getAdminShop(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  if (intent === "settle") {
    const redemptionId = String(form.get("redemptionId") ?? "");
    const outcome = String(form.get("outcome") ?? "");
    if (outcome !== "used" && outcome !== "cancel") {
      return { ok: false as const, error: "Unknown settle action." };
    }
    try {
      const redemption = await db.redemption.findFirst({
        where: { id: redemptionId, shopId: shop.id, channel: "pos" },
        select: {
          id: true,
          customer: { select: { shopifyCustomerGid: true } },
        },
      });
      if (!redemption) {
        return { ok: false as const, error: "That hold no longer exists in this shop." };
      }
      await settlePosRedemption(db, {
        shopId: shop.id,
        redemptionId,
        outcome,
      });
      return redirect(
        `/app/counter?customer=${encodeURIComponent(redemption.customer.shopifyCustomerGid)}&settledId=${redemption.id}&settled=${outcome}`,
      );
    } catch (error) {
      if (error instanceof RewardHubError) {
        return { ok: false as const, error: error.message };
      }
      throw error;
    }
  }

  if (intent === "redeem") {
    const customerGid = String(form.get("customerGid") ?? "");
    const saleDollars = String(form.get("saleDollars") ?? "");
    const pointsRaw = form.get("points");
    const saleCentsRaw = form.get("saleSubtotalCents");
    const points = pointsRaw === null ? NaN : Number(pointsRaw);
    const saleSubtotalCents =
      saleCentsRaw === null ? NaN : Number(saleCentsRaw);
    if (
      customerGid === "" ||
      !Number.isInteger(points) ||
      points <= 0 ||
      !Number.isInteger(saleSubtotalCents) ||
      saleSubtotalCents < 0
    ) {
      return { ok: false as const, error: "Pick a reward and enter the sale total first." };
    }
    try {
      const redemption = await redeemPoints(db, {
        shopId: shop.id,
        customerGid,
        points,
        channel: "pos",
        saleSubtotalCents,
      });
      // Redirect (not a bare action result) so a refresh after the
      // redeem still shows the hold instead of re-posting the form.
      return redirect(
        `/app/counter?customer=${encodeURIComponent(customerGid)}&hold=${redemption.id}&sale=${encodeURIComponent(saleDollars)}`,
      );
    } catch (error) {
      if (error instanceof RewardHubError) {
        return { ok: false as const, error: error.message };
      }
      throw error;
    }
  }

  return { ok: false as const, error: "Unknown action." };
};

/** The POS cart API, if this page is running inside Shopify POS. */
type PosCart = {
  applyCartDiscount?: (type: string, value: number) => unknown;
};

function posCart(): PosCart | null {
  if (typeof window === "undefined") return null;
  const shopify = (
    window as unknown as {
      shopify?: { pos?: { cart?: PosCart } };
    }
  ).shopify;
  return shopify?.pos?.cart ?? null;
}

export default function Counter() {
  const {
    q,
    searchError,
    results,
    selected,
    rate,
    posHoldMinutes,
    sale,
    saleSubtotalCents,
    saleError,
    options,
    max,
    hold,
    settled,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting = navigation.state === "submitting";

  // Custom-points field: the $ preview is client-side only (the
  // server is authoritative when the form posts). s-number-field is a
  // web component, so the value is read off its input event rather
  // than React state — if the event never fires, the preview simply
  // stays hidden and the form still works.
  const customPointsRef = useRef<HTMLElement | null>(null);
  const [customPoints, setCustomPoints] = useState("");  useEffect(() => {
    const el = customPointsRef.current;
    if (!el) return;
    const onInput = (event: Event) => {
      setCustomPoints(
        (event.target as HTMLInputElement | null)?.value ?? "",
      );
    };
    el.addEventListener("input", onInput);
    return () => el.removeEventListener("input", onInput);
  }, [selected?.gid]);
  const customPointsNumber = Number(customPoints);
  const customAmountCents =
    rate !== null &&
    customPoints !== "" &&
    Number.isInteger(customPointsNumber) &&
    customPointsNumber > 0
      ? Math.floor((customPointsNumber / rate) * 100)
      : null;

  // --- POS cart discount. Best effort, and honest about it: the call
  // is attempted once per hold, and the card reports applied / failed
  // / not-in-POS. Nothing here ever claims a discount was applied
  // when the call did not confirm it — a failed or absent cart just
  // means the cashier applies the amount manually and taps
  // "Sale complete" afterwards. The API itself is unproven against a
  // real POS device: if Shopify's cart object does not expose
  // applyCartDiscount, this falls through to "not in POS" and the
  // manual path.
  const [posStatus, setPosStatus] = useState<
    "unknown" | "applied" | "failed" | "not-pos"
  >("unknown");
  const attemptedHoldRef = useRef<string | null>(null);
  useEffect(() => {
    if (!hold || hold.status !== "PENDING") return;
    if (attemptedHoldRef.current === hold.id) return;
    attemptedHoldRef.current = hold.id;
    const cart = posCart();
    if (typeof cart?.applyCartDiscount !== "function") {
      setPosStatus("not-pos");
      return;
    }
    try {
      const result = cart.applyCartDiscount(
        "FixedAmount",
        hold.amountCents / 100,
      );
      if (
        result !== null &&
        typeof result === "object" &&
        typeof (result as Promise<unknown>).then === "function"
      ) {
        (result as Promise<unknown>).then(
          () => setPosStatus("applied"),
          () => setPosStatus("failed"),
        );
      } else {
        setPosStatus("applied");
      }
    } catch {
      setPosStatus("failed");
    }
  }, [hold]);

  const selectHref = (gid: string) => {
    const params = new URLSearchParams();
    if (q !== "") params.set("q", q);
    params.set("customer", gid);
    return `/app/counter?${params.toString()}`;
  };

  return (
    <s-page heading="Counter — in-store redeem">
      <s-paragraph>
        Search the customer, enter the sale total, pick a reward. The
        points are held while the sale is rung up — tap{" "}
        <strong>Sale complete</strong> once the discount is on the
        till, or <strong>Cancel</strong> to give the points back.
      </s-paragraph>

      {actionData?.ok === false && (
        <s-banner tone="critical" heading="Could not redeem">
          {actionData.error}
        </s-banner>
      )}

      {settled && (
        <s-banner
          tone="success"
          heading={
            settled.outcome === "used"
              ? "Sale complete"
              : "Hold cancelled"
          }
        >
          {settled.outcome === "used"
            ? `$${fromMinorUnits(settled.amountCents)} off — ${settled.points.toLocaleString()} points spent.`
            : `${settled.points.toLocaleString()} points returned to the customer.`}
        </s-banner>
      )}

      <s-section heading="1. Find the customer">
        <Form method="get">
          <s-stack direction="block" gap="base">
            <s-text-field
              label="Name, email, or phone"
              name="q"
              autocomplete="off"
            />
            <s-button type="submit" variant="primary">
              Search
            </s-button>
          </s-stack>
        </Form>

        {searchError !== null && (
          <s-banner tone="critical" heading="Search failed">
            {searchError}
          </s-banner>
        )}

        {q !== "" && searchError === null && (
          <>
            {results.length === 0 ? (
              <s-paragraph>
                No customers match &ldquo;{q}&rdquo;. Check the
                spelling, or enrol them at the till — their first
                order will create their program row.
              </s-paragraph>
            ) : (
              <s-table>
                <s-table-header-row>
                  <s-table-header>Customer</s-table-header>
                  <s-table-header>Contact</s-table-header>
                  <s-table-header format="numeric">Points</s-table-header>
                  <s-table-header />
                </s-table-header-row>
                <s-table-body>
                  {results.map((result) => (
                    <s-table-row key={result.gid}>
                      <s-table-cell>
                        {result.displayName ?? "No name on file"}
                      </s-table-cell>
                      <s-table-cell>
                        {result.email ?? result.phone ?? "—"}
                      </s-table-cell>
                      <s-table-cell>
                        {result.balance === null
                          ? "0 (not enrolled yet)"
                          : result.balance.toLocaleString()}
                      </s-table-cell>
                      <s-table-cell>
                        <Link to={selectHref(result.gid)}>Select</Link>
                      </s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            )}
          </>
        )}
      </s-section>

      {selected && (
        <s-section heading="2. Sale total & redeem">
          <s-stack direction="block" gap="base">
            <s-heading>
              {selected.displayName ?? "Customer"} —{" "}
              {selected.balance.toLocaleString()} points ($
              {fromMinorUnits(selected.balanceValueCents)})
            </s-heading>
            <s-paragraph>
              {selected.email ?? selected.phone ?? "No contact on file"}
              {!selected.hasRow &&
                " · No program row yet — this customer has not earned points, so there is nothing to redeem."}
            </s-paragraph>

            <Form method="get">
              <input type="hidden" name="q" value={q} />
              <input type="hidden" name="customer" value={selected.gid} />
              <s-stack direction="block" gap="base">
                <s-text-field
                  label="Sale total ($)"
                  name="sale"
                  autocomplete="off"
                />
                <s-button type="submit">Show redeem options</s-button>
              </s-stack>
            </Form>

            {sale !== "" && saleSubtotalCents !== null && (
              <s-paragraph>
                Sale total: ${fromMinorUnits(saleSubtotalCents)}
              </s-paragraph>
            )}
            {saleError !== null && (
              <s-banner tone="critical" heading="Sale total">
                {saleError}
              </s-banner>
            )}

            {selected.balance === 0 ? (
              <s-paragraph>
                Nothing to redeem — this customer has 0 points.
              </s-paragraph>
            ) : saleSubtotalCents === null ? (
              <s-paragraph>
                Enter the sale total above to see what this customer
                can redeem on this sale.
              </s-paragraph>
            ) : options.length === 0 ? (
              <s-paragraph>
                Nothing redeemable on a $
                {fromMinorUnits(saleSubtotalCents)} sale — the balance
                or the program&apos;s per-order cap leaves no whole
                dollar reward.
              </s-paragraph>
            ) : (
              <>
                <s-paragraph>
                  Even amounts for this sale — biggest first
                  {max !== null && max.points < selected.balance
                    ? ` (capped at ${max.points.toLocaleString()} points by the program's per-order limit)`
                    : ""}
                  :
                </s-paragraph>
                <s-stack direction="inline" gap="base">
                  {options.map((option) => (
                    <Form key={option.points} method="post">
                      <input type="hidden" name="intent" value="redeem" />
                      <input
                        type="hidden"
                        name="customerGid"
                        value={selected.gid}
                      />
                      <input
                        type="hidden"
                        name="points"
                        value={option.points}
                      />
                      <input
                        type="hidden"
                        name="saleSubtotalCents"
                        value={saleSubtotalCents}
                      />
                      <input
                        type="hidden"
                        name="saleDollars"
                        value={sale}
                      />
                      <s-button
                        type="submit"
                        variant="primary"
                        {...(submitting ? { loading: true } : {})}
                      >
                        ${fromMinorUnits(option.amountCents)} off —{" "}
                        {option.points.toLocaleString()} points
                      </s-button>
                    </Form>
                  ))}
                </s-stack>

                <Form method="post">
                  <input type="hidden" name="intent" value="redeem" />
                  <input
                    type="hidden"
                    name="customerGid"
                    value={selected.gid}
                  />
                  <input
                    type="hidden"
                    name="saleSubtotalCents"
                    value={saleSubtotalCents}
                  />
                  <input type="hidden" name="saleDollars" value={sale} />
                  <s-stack direction="block" gap="base">
                    <s-number-field
                      ref={(el) => {
                        customPointsRef.current = el;
                      }}
                      label="Or a custom amount of points"
                      name="points"
                      step={1}
                    />
                    {rate !== null && (
                      <s-paragraph>
                        {rate} points = $1
                        {customAmountCents !== null &&
                          ` — ${customPointsNumber.toLocaleString()} points is $${fromMinorUnits(customAmountCents)} off`}
                        .
                      </s-paragraph>
                    )}
                    <s-button
                      type="submit"
                      {...(submitting ? { loading: true } : {})}
                    >
                      Redeem custom amount
                    </s-button>
                  </s-stack>
                </Form>
              </>
            )}
          </s-stack>
        </s-section>
      )}

      {hold && (
        <s-section heading="3. Points hold">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Hold {hold.code}: {hold.points.toLocaleString()} points
              held for ${fromMinorUnits(hold.amountCents)} off. Status:{" "}
              {hold.status}. Expires{" "}
              {formatDateTime(hold.expiresAt)}
              {posHoldMinutes !== null &&
                ` (${posHoldMinutes} minutes from when it was created)`}
              .
            </s-paragraph>

            {hold.status === "PENDING" && (
              <>
                {posStatus === "applied" && (
                  <s-banner tone="success" heading="Discount on the cart">
                    ${fromMinorUnits(hold.amountCents)} off was applied
                    to the POS cart. Tap Sale complete once the sale
                    goes through.
                  </s-banner>
                )}
                {posStatus === "failed" && (
                  <s-banner tone="warning" heading="Apply it manually">
                    The discount could not be applied to the POS cart
                    automatically — take $
                    {fromMinorUnits(hold.amountCents)} off manually at
                    the till, then tap Sale complete.
                  </s-banner>
                )}
                {posStatus === "not-pos" && (
                  <s-banner tone="warning" heading="Not in POS">
                    This page is not running inside Shopify POS, so
                    the discount was not applied to a cart. Take $
                    {fromMinorUnits(hold.amountCents)} off manually at
                    the till, then tap Sale complete.
                  </s-banner>
                )}
                <s-stack direction="inline" gap="base">
                  <Form method="post">
                    <input type="hidden" name="intent" value="settle" />
                    <input
                      type="hidden"
                      name="redemptionId"
                      value={hold.id}
                    />
                    <input type="hidden" name="outcome" value="used" />
                    <s-button
                      type="submit"
                      variant="primary"
                      {...(submitting ? { loading: true } : {})}
                    >
                      Sale complete
                    </s-button>
                  </Form>
                  <Form method="post">
                    <input type="hidden" name="intent" value="settle" />
                    <input
                      type="hidden"
                      name="redemptionId"
                      value={hold.id}
                    />
                    <input type="hidden" name="outcome" value="cancel" />
                    <s-button
                      type="submit"
                      {...(submitting ? { loading: true } : {})}
                    >
                      Cancel — return the points
                    </s-button>
                  </Form>
                </s-stack>
              </>
            )}

            {hold.status !== "PENDING" && (
              <s-paragraph>
                This hold is already {hold.status.toLowerCase()} — there
                is nothing left to settle.
              </s-paragraph>
            )}
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}
