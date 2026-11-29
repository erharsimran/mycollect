// Program page — the merchant's rule builder.
//
// Loads the live config (highest version) and saves as a NEW version
// every time — the engine's saveConfig is append-only, so a saved
// program never rewrites history and a ledger row always points at
// the version it was earned under.
//
// The order simulator is pure engine math in the browser: it reuses
// computeEarnedPoints — the exact function the paid-order webhook
// runs — so the number it shows is the number the customer would
// actually get. It writes nothing to the database.

import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import {
  computeEarnedPoints,
  fromMinorUnits,
  getActiveConfig,
  RewardHubError,
  saveConfig,
  toMinorUnits,
  type ProgramConfigData,
} from "../engine/index";
import { getAdminShop } from "../admin.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await getAdminShop(request);
  // Creating version 1 from the defaults here is intended: opening
  // the program page is the merchant looking at their rules, and the
  // engine needs a live version to apply to orders.
  const { version, config } = await getActiveConfig(db, shop.id);
  return { version, config };
};

/** A form field that is blank means "keep the default for this field". */
function numField(form: FormData, name: string): number | undefined {
  const value = form.get(name);
  if (value === null || value === "") return undefined;
  return Number(value);
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await getAdminShop(request);
  const form = await request.formData();

  // The big-basket threshold is stored in cents but edited in dollars,
  // so it goes through the same strict decimal parser as order totals:
  // "100" or "99.99" are fine, "99.999" or "-5" are rejected.
  const thresholdRaw = form.get("bigBasketThreshold");
  let bigBasketThresholdCents: number | null = null;
  if (thresholdRaw !== null && thresholdRaw !== "") {
    try {
      bigBasketThresholdCents = toMinorUnits(String(thresholdRaw));
    } catch {
      return {
        ok: false as const,
        error:
          "Big basket threshold must be a dollar amount like 100 or 99.99.",
      };
    }
  }

  const maxRaw = form.get("maxPercentOfOrder");
  const maxPercentOfOrder =
    maxRaw === null || maxRaw === "" ? null : Number(maxRaw);

  try {
    const saved = await saveConfig(db, shop.id, {
      pointsPerDollar: numField(form, "pointsPerDollar"),
      signupPoints: numField(form, "signupPoints"),
      visitPoints: numField(form, "visitPoints"),
      birthdayPoints: numField(form, "birthdayPoints"),
      firstOrderPoints: numField(form, "firstOrderPoints"),
      bigBasketThresholdCents,
      bigBasketPoints: numField(form, "bigBasketPoints"),
      weekendMultiplier: numField(form, "weekendMultiplier"),
      pointsPerDollarValue: numField(form, "pointsPerDollarValue"),
      maxPercentOfOrder,
      codeExpiryMinutes: numField(form, "codeExpiryMinutes"),
      posHoldMinutes: numField(form, "posHoldMinutes"),
    });
    return { ok: true as const, version: saved.version };
  } catch (error) {
    // A bad value (a negative, a fraction where an integer belongs, a
    // max percent over 100) is a validation error, not a crash — it
    // comes back as a banner on the form.
    if (error instanceof RewardHubError) {
      return { ok: false as const, error: error.message };
    }
    throw error;
  }
};

function RuleField({
  name,
  label,
  defaultValue,
  min = 0,
  step = 1,
  hint,
}: {
  name: string;
  label: string;
  defaultValue: string | undefined;
  min?: number;
  step?: number;
  hint?: string;
}) {
  return (
    <s-stack direction="block" gap="base">
      <s-number-field
        label={label}
        name={name}
        defaultValue={defaultValue}
        min={min}
        step={step}
      />
      {hint && <s-text>{hint}</s-text>}
    </s-stack>
  );
}

function Simulator({ config }: { config: ProgramConfigData }) {
  const [subtotal, setSubtotal] = useState("50");
  const [discount, setDiscount] = useState("0");
  const [isWeekend, setIsWeekend] = useState(false);
  const [isFirstOrder, setIsFirstOrder] = useState(false);

  let result: { points: number; netCents: number } | { error: string };
  try {
    const subtotalCents = toMinorUnits(subtotal.trim() || "0");
    const discountCents = toMinorUnits(discount.trim() || "0");
    if (discountCents > subtotalCents) {
      throw new Error("Discount can't be more than the subtotal.");
    }
    const netCents = subtotalCents - discountCents;
    result = {
      points: computeEarnedPoints(netCents, config, {
        isWeekend,
        isFirstOrder,
      }),
      netCents,
    };
  } catch (error) {
    result = {
      error:
        error instanceof Error
          ? error.message
          : "Enter amounts like 50 or 49.99.",
    };
  }

  const readValue = (event: { currentTarget: unknown }) =>
    (event.currentTarget as { value: string }).value;
  const readChecked = (event: { currentTarget: unknown }) =>
    (event.currentTarget as { checked: boolean }).checked;

  return (
    <s-section heading="Order simulator">
      <s-paragraph>
        See what an order would earn under the live program above. This
        runs the same calculation as the paid-order webhook — nothing is
        saved.
      </s-paragraph>
      <s-stack direction="block" gap="base">
        <s-number-field
          label="Order subtotal ($)"
          defaultValue={subtotal}
          min={0}
          step={0.01}
          onInput={(event) => setSubtotal(readValue(event))}
        />
        <s-number-field
          label="Discount on the order ($)"
          defaultValue={discount}
          min={0}
          step={0.01}
          onInput={(event) => setDiscount(readValue(event))}
        />
        <s-checkbox
          label="Weekend order"
          checked={isWeekend}
          onChange={(event) => setIsWeekend(readChecked(event))}
        />
        <s-checkbox
          label="Customer's first order"
          checked={isFirstOrder}
          onChange={(event) => setIsFirstOrder(readChecked(event))}
        />
        {"error" in result ? (
          <s-banner tone="critical" heading="Can't simulate this order">
            {result.error}
          </s-banner>
        ) : (
          <s-paragraph>
            Net subtotal ${fromMinorUnits(result.netCents)} would earn{" "}
            <strong>{result.points} points</strong> at {config.pointsPerDollar}{" "}
            point{config.pointsPerDollar === 1 ? "" : "s"} per $1
            {isWeekend && config.weekendMultiplier > 1
              ? ` (weekend ×${config.weekendMultiplier})`
              : ""}
            {isFirstOrder && config.firstOrderPoints > 0
              ? ` (+${config.firstOrderPoints} first-order bonus)`
              : ""}
            .
          </s-paragraph>
        )}
      </s-stack>
    </s-section>
  );
}

export default function Program() {
  const { version, config } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const saving = navigation.state === "submitting";

  return (
    <s-page heading="Program">
      <s-paragraph>
        Live program: <strong>version {version}</strong>. Saving creates
        version {version + 1} — past ledger rows keep the version they
        were earned under, so old points can always be explained by the
        rules that were live at the time.
      </s-paragraph>

      {actionData?.ok === true && (
        <s-banner tone="success" heading={`Saved as version ${actionData.version}`}>
          The new rules are live for orders from now on.
        </s-banner>
      )}
      {actionData?.ok === false && (
        <s-banner tone="critical" heading="Could not save">
          {actionData.error}
        </s-banner>
      )}

      <Form method="post">
        <s-section heading="Earning rules">
          <s-stack direction="block" gap="base">
            <RuleField
              name="pointsPerDollar"
              label="Points per $1 spent"
              defaultValue={String(config.pointsPerDollar)}
              hint="Earned on the order subtotal after discounts, before tax and shipping."
            />
            <RuleField
              name="signupPoints"
              label="Signup bonus (points)"
              defaultValue={String(config.signupPoints)}
            />
            <RuleField
              name="visitPoints"
              label="Points per visit / check-in"
              defaultValue={String(config.visitPoints)}
              hint="0 disables check-in earning."
            />
            <RuleField
              name="birthdayPoints"
              label="Birthday bonus (points)"
              defaultValue={String(config.birthdayPoints)}
              hint="0 disables it."
            />
            <RuleField
              name="firstOrderPoints"
              label="First order bonus (points)"
              defaultValue={String(config.firstOrderPoints)}
              hint="0 disables it."
            />
            <RuleField
              name="bigBasketThreshold"
              label="Big basket threshold ($)"
              defaultValue={
                config.bigBasketThresholdCents === null
                  ? undefined
                  : String(config.bigBasketThresholdCents / 100)
              }
              hint="Leave blank to disable the big-basket bonus."
            />
            <RuleField
              name="bigBasketPoints"
              label="Big basket bonus (points)"
              defaultValue={String(config.bigBasketPoints)}
            />
            <RuleField
              name="weekendMultiplier"
              label="Weekend multiplier (×)"
              defaultValue={String(config.weekendMultiplier)}
              min={1}
              step={0.5}
              hint="Applies to the per-dollar earn only, not to flat bonuses. 1 disables it."
            />
          </s-stack>
        </s-section>

        <s-section heading="Redemption">
          <s-stack direction="block" gap="base">
            <RuleField
              name="pointsPerDollarValue"
              label="Points needed for $1 of reward"
              defaultValue={String(config.pointsPerDollarValue)}
              hint="100 means 100 points buys $1 off."
            />
            <RuleField
              name="maxPercentOfOrder"
              label="Max % of an order payable with points"
              defaultValue={
                config.maxPercentOfOrder === null
                  ? undefined
                  : String(config.maxPercentOfOrder)
              }
              hint="Leave blank for no cap. When set, a reward is refused unless the sale is big enough for it."
            />
            <RuleField
              name="codeExpiryMinutes"
              label="Discount code expiry (minutes)"
              defaultValue={String(config.codeExpiryMinutes)}
              hint="How long an online discount code stays usable."
            />
            <RuleField
              name="posHoldMinutes"
              label="POS hold (minutes)"
              defaultValue={String(config.posHoldMinutes)}
              hint="How long an in-store points hold stays open at the till."
            />
          </s-stack>
        </s-section>

        <s-button
          type="submit"
          variant="primary"
          {...(saving ? { loading: true } : {})}
        >
          Save as version {version + 1}
        </s-button>
      </Form>

      <Simulator config={config} />
    </s-page>
  );
}
