import { useEffect, useMemo, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs, ShouldRevalidateFunction } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { ZodError, type ZodIssue } from "zod";
import { authenticate } from "../shopify.server";
import { getActiveConfig, getConfigVersion, getOrCreateShop, saveConfig } from "../rewards.server";
import { getShopInfo } from "../shopify-helpers.server";
import { ProgramConfigSchema, computeEarn, hybridPreset, spendPreset, windowKey, type EarnEvent } from "../engine";
import { currencySymbol, isoToZonedDate } from "../format";
import { IntInput } from "../components/fields";
import { RedemptionEditor } from "../components/redemption";
import { RuleCard, newRule } from "../components/rules";
import { Simulator, type SimInput } from "../components/simulator";
import type { Draft, Update } from "../components/types";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const info = await getShopInfo(admin, session.shop);
  const { config, version } = await getActiveConfig(shop.id, { timezone: info.ianaTimezone });
  return {
    config,
    version,
    money: { code: info.currencyCode, decimals: info.decimals, symbol: currencySymbol(info.currencyCode) },
    shopTimezone: info.ianaTimezone,
    today: isoToZonedDate(new Date().toISOString(), config.timezone),
  };
};

// Simulating must not refetch the saved config, or it would wipe unsaved edits.
export const shouldRevalidate: ShouldRevalidateFunction = ({ formData, defaultShouldRevalidate }) =>
  formData?.get("intent") === "simulate" ? false : defaultShouldRevalidate;

type FormError = { path: string; message: string };

function describeIssues(issues: ZodIssue[], raw: unknown): FormError[] {
  const rules = ((raw as { earnRules?: { name?: string }[] } | null)?.earnRules ?? []) as { name?: string }[];
  return issues.map((i) => {
    const [head, idx, ...rest] = i.path;
    let where = i.path.join(" > ");
    if (head === "earnRules" && typeof idx === "number") {
      where = `Rule ${idx + 1}${rules[idx]?.name ? ` (${rules[idx]!.name})` : ""}${rest.length ? " > " + rest.join(" > ") : ""}`;
    }
    return { path: i.path.join("."), message: where ? `${where}: ${i.message}` : i.message };
  });
}

const csv = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

/** A UTC instant that falls on `date` in the shop's timezone (so weekday rules see the right day). */
function instantForLocalDate(date: string, tz: string): string {
  for (const h of [12, 6, 18, 0, 23]) {
    const iso = `${date}T${String(h).padStart(2, "0")}:00:00.000Z`;
    if (windowKey("day", iso, tz) === date) return iso;
  }
  return `${date}T12:00:00.000Z`;
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const form = await request.formData();
  const intent = String(form.get("intent"));

  let raw: unknown;
  try {
    raw = JSON.parse(String(form.get("config")));
  } catch {
    return { intent: intent === "simulate" ? ("simulate" as const) : ("save" as const), ok: false as const, errors: [{ path: "", message: "Could not read the form data." }] };
  }

  if (intent === "save") {
    try {
      await saveConfig(shop.id, raw);
      return { intent: "save" as const, ok: true as const, version: await getConfigVersion(shop.id) };
    } catch (e) {
      if (e instanceof ZodError) return { intent: "save" as const, ok: false as const, errors: describeIssues(e.issues, raw) };
      throw e;
    }
  }

  if (intent === "simulate") {
    const parsed = ProgramConfigSchema.safeParse(raw);
    if (!parsed.success) return { intent: "simulate" as const, ok: false as const, errors: describeIssues(parsed.error.issues, raw) };
    const s = JSON.parse(String(form.get("sample"))) as SimInput;
    const cfg = parsed.data;
    const occurredAt = instantForLocalDate(s.date, cfg.timezone);
    const customer = { id: "simulated-customer", tags: csv(s.customerTags) };
    const event: EarnEvent =
      s.event === "order_paid"
        ? {
            type: "order_paid",
            orderId: "simulated-order",
            occurredAt,
            channel: s.channel,
            customer,
            shippingMinor: s.shippingMinor,
            isFirstOrder: s.firstOrder,
            lines: [{ id: "sim", productId: "sim", collectionIds: [], tags: csv(s.productTags), grossMinor: s.subtotalMinor, discountMinor: s.discountMinor, taxMinor: 0 }],
          }
        : { type: s.event, occurredAt, channel: s.channel, customer };
    return { intent: "simulate" as const, ok: true as const, result: computeEarn(cfg, event) };
  }

  return { intent: "save" as const, ok: false as const, errors: [{ path: "", message: "Unknown action." }] };
};

export default function Program() {
  const { config, version, money, shopTimezone, today } = useLoaderData<typeof loader>();
  const shopify = useAppBridge();
  const saver = useFetcher<typeof action>();

  const [draft, setDraft] = useState<Draft>(config as Draft);
  const [titles, setTitles] = useState<Record<string, string>>({});
  useEffect(() => setDraft(config as Draft), [version, config]);

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(config), [draft, config]);
  const update: Update = (fn) =>
    setDraft((prev) => {
      const next = structuredClone(prev);
      fn(next);
      return next;
    });

  const saving = saver.state !== "idle";
  const saved = saver.data && saver.data.intent === "save" ? saver.data : null;
  useEffect(() => {
    if (saved?.ok) shopify.toast.show("Program saved");
  }, [saved, shopify]);

  const save = () => saver.submit({ intent: "save", config: JSON.stringify(draft) }, { method: "POST" });
  const activeRules = draft.earnRules.filter((r) => r.enabled).length;
  const redemptionEmpty = draft.redemption.enabled && !draft.redemption.rate && draft.redemption.catalog.length === 0;

  return (
    <s-page heading="Program">
      <s-button slot="primary-action" variant="primary" disabled={!dirty || saving} {...(saving ? { loading: true } : {})} onClick={save}>
        Save
      </s-button>
      <s-button slot="secondary-actions" disabled={!dirty || saving} onClick={() => setDraft(config as Draft)}>
        Discard changes
      </s-button>

      {saved && !saved.ok && (
        <s-banner tone="critical" heading="Couldn't save. Fix these first:">
          <s-unordered-list>
            {saved.errors.map((e, i) => (
              <s-list-item key={i}>{e.message}</s-list-item>
            ))}
          </s-unordered-list>
        </s-banner>
      )}
      {activeRules === 0 && <s-banner tone="warning">No earning rule is switched on, so customers won&apos;t earn any points.</s-banner>}
      {redemptionEmpty && (
        <s-banner tone="warning">Spending is on, but there is no points rate and no fixed reward, so customers have nothing to redeem.</s-banner>
      )}

      <s-section heading="How customers earn points">
        <s-stack direction="block" gap="base">
          {draft.earnRules.map((rule, i) => (
            <RuleCard
              key={rule.id}
              rule={rule}
              index={i}
              money={money}
              timezone={draft.timezone}
              titles={titles}
              setTitle={(id, t) => setTitles((p) => ({ ...p, [id]: t }))}
              update={(fn) => update((d) => fn(d.earnRules[i]!))}
              remove={() => update((d) => void d.earnRules.splice(i, 1))}
            />
          ))}
          {draft.earnRules.length === 0 && <s-paragraph>No rules yet. Add one below, or load a template from the side panel.</s-paragraph>}
          <s-stack direction="inline" gap="small-200">
            <s-button onClick={() => update((d) => void d.earnRules.push(newRule("spend", money.decimals)))}>Add spending rule</s-button>
            <s-button onClick={() => update((d) => void d.earnRules.push(newRule("visit", money.decimals)))}>Add visit bonus</s-button>
            <s-button onClick={() => update((d) => void d.earnRules.push(newRule("signup", money.decimals)))}>Add signup bonus</s-button>
            <s-button onClick={() => update((d) => void d.earnRules.push(newRule("birthday", money.decimals)))}>Add birthday bonus</s-button>
            <s-button onClick={() => update((d) => void d.earnRules.push(newRule("multiplier", money.decimals)))}>Add multiplier</s-button>
          </s-stack>
        </s-stack>
      </s-section>

      <s-section heading="How customers spend points">
        <RedemptionEditor draft={draft} update={update} money={money} />
      </s-section>

      <s-section heading="Settings">
        <s-stack direction="block" gap="base">
          <s-select
            label="When an order is refunded"
            value={draft.refunds.policy}
            onChange={(e) => update((d) => void (d.refunds.policy = e.currentTarget.value as Draft["refunds"]["policy"]))}
          >
            <s-option value="proportional">Take back points in proportion to the refund</s-option>
            <s-option value="full_only">Take back points only on a full refund</s-option>
            <s-option value="none">Never take points back</s-option>
          </s-select>
          <s-grid gridTemplateColumns="1fr 1fr" gap="base">
            <s-text-field label="Points name (singular)" value={draft.pointsLabel.singular} onInput={(e) => update((d) => void (d.pointsLabel.singular = e.currentTarget.value))} />
            <s-text-field label="Points name (plural)" value={draft.pointsLabel.plural} onInput={(e) => update((d) => void (d.pointsLabel.plural = e.currentTarget.value))} />
          </s-grid>
          <s-text-field
            label="Timezone"
            value={draft.timezone}
            details={`Decides what "once per day" and weekday rules mean. Your store's timezone is ${shopTimezone}.`}
            onInput={(e) => update((d) => void (d.timezone = e.currentTarget.value))}
          />
          <IntInput
            label="Max points per order or event (all rules together)"
            value={draft.limits.maxPointsPerEvent}
            min={1}
            details="Optional safety net. Leave blank for no limit."
            onChange={(n) => update((d) => void (n && n > 0 ? (d.limits.maxPointsPerEvent = n) : delete d.limits.maxPointsPerEvent))}
          />
        </s-stack>
      </s-section>

      <s-section heading="Try it">
        <Simulator draft={draft} money={money} today={today} />
      </s-section>

      <s-section slot="aside" heading="Status">
        <s-stack direction="block" gap="small-200">
          <s-text>Live version: {version}</s-text>
          <s-text>{activeRules} earning rule{activeRules === 1 ? "" : "s"} on</s-text>
          <s-text color="subdued">Changes apply to new orders only. Points already earned never change.</s-text>
        </s-stack>
      </s-section>

      <s-section slot="aside" heading="Start from a template">
        <s-stack direction="block" gap="small-200">
          <s-button onClick={() => setDraft(spendPreset({ timezone: draft.timezone }))}>Simple: points per dollar</s-button>
          <s-button onClick={() => setDraft(hybridPreset(draft.timezone))}>Full: bonuses included (off)</s-button>
          <s-text color="subdued">Replaces the draft. Nothing changes until you press Save.</s-text>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
