import { useState } from "react";
import { useFetcher } from "react-router";
import { formatPoints } from "../format";
import { Hint, MoneyInput } from "./fields";
import type { Draft, Money } from "./types";
import type { action } from "../routes/app.program";

export interface SimInput {
  event: "order_paid" | "visit" | "signup" | "birthday";
  subtotalMinor: number;
  discountMinor: number;
  shippingMinor: number;
  channel: "online" | "pos" | "other";
  date: string; // YYYY-MM-DD, in the shop timezone
  customerTags: string;
  productTags: string;
  firstOrder: boolean;
}

export function Simulator({ draft, money, today }: { draft: Draft; money: Money; today: string }) {
  const fetcher = useFetcher<typeof action>();
  const [sim, setSim] = useState<SimInput>({
    event: "order_paid",
    subtotalMinor: 5000 * (money.decimals === 0 ? 1 : 10 ** money.decimals / 100),
    discountMinor: 0,
    shippingMinor: 0,
    channel: "online",
    date: today,
    customerTags: "",
    productTags: "",
    firstOrder: false,
  });
  const set = (patch: Partial<SimInput>) => setSim((s) => ({ ...s, ...patch }));
  const busy = fetcher.state !== "idle";
  const data = fetcher.data && "intent" in fetcher.data && fetcher.data.intent === "simulate" ? fetcher.data : null;
  const names = new Map(draft.earnRules.map((r) => [r.id, r.name]));

  return (
    <s-stack direction="block" gap="base">
      <Hint>Try an order against the rules above, including changes you haven&apos;t saved yet.</Hint>
      <s-grid gridTemplateColumns="repeat(auto-fit, minmax(180px, 1fr))" gap="base">
        <s-select label="Event" value={sim.event} onChange={(e) => set({ event: e.currentTarget.value as SimInput["event"] })}>
          <s-option value="order_paid">Paid order</s-option>
          <s-option value="visit">Visit</s-option>
          <s-option value="signup">Signup</s-option>
          <s-option value="birthday">Birthday</s-option>
        </s-select>
        <s-date-field label="Date" value={sim.date} onChange={(e) => set({ date: e.currentTarget.value || today })} />
        <s-select label="Channel" value={sim.channel} onChange={(e) => set({ channel: e.currentTarget.value as SimInput["channel"] })}>
          <s-option value="online">Online store</s-option>
          <s-option value="pos">In person (POS)</s-option>
          <s-option value="other">Other</s-option>
        </s-select>
      </s-grid>
      {sim.event === "order_paid" && (
        <s-stack direction="block" gap="base">
          <s-grid gridTemplateColumns="repeat(auto-fit, minmax(180px, 1fr))" gap="base">
            <MoneyInput label="Products total" minor={sim.subtotalMinor} decimals={money.decimals} symbol={money.symbol} onChange={(n) => set({ subtotalMinor: n ?? 0 })} />
            <MoneyInput label="Discount applied" minor={sim.discountMinor} decimals={money.decimals} symbol={money.symbol} onChange={(n) => set({ discountMinor: n ?? 0 })} />
            <MoneyInput label="Shipping" minor={sim.shippingMinor} decimals={money.decimals} symbol={money.symbol} onChange={(n) => set({ shippingMinor: n ?? 0 })} />
          </s-grid>
          <s-checkbox label="First order for this customer" checked={sim.firstOrder} onChange={(e) => set({ firstOrder: e.currentTarget.checked })} />
        </s-stack>
      )}
      <s-grid gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))" gap="base">
        <s-text-field label="Customer tags" value={sim.customerTags} details="Comma separated" onInput={(e) => set({ customerTags: e.currentTarget.value })} />
        {sim.event === "order_paid" && (
          <s-text-field label="Product tags" value={sim.productTags} details="To test tag-based rules" onInput={(e) => set({ productTags: e.currentTarget.value })} />
        )}
      </s-grid>
      <s-stack direction="inline">
        <s-button
          {...(busy ? { loading: true } : {})}
          onClick={() => fetcher.submit({ intent: "simulate", config: JSON.stringify(draft), sample: JSON.stringify(sim) }, { method: "POST" })}
        >
          Simulate
        </s-button>
      </s-stack>

      {data && !data.ok && (
        <s-banner tone="critical" heading="Fix these first">
          <s-unordered-list>
            {data.errors.map((e, i) => (
              <s-list-item key={i}>{e.message}</s-list-item>
            ))}
          </s-unordered-list>
        </s-banner>
      )}

      {data?.ok && (
        <s-stack direction="block" gap="base">
          <s-heading>
            {formatPoints(data.result.points)} point{data.result.points === 1 ? "" : "s"}
          </s-heading>
          {data.result.grants.length > 0 && (
            <s-table>
              <s-table-header-row>
                <s-table-header>Rule</s-table-header>
                <s-table-header format="numeric">Before multipliers</s-table-header>
                <s-table-header format="numeric">Multiplier</s-table-header>
                <s-table-header format="numeric">Points</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {data.result.grants.map((g) => (
                  <s-table-row key={g.ruleId}>
                    <s-table-cell>{g.ruleName}</s-table-cell>
                    <s-table-cell>{formatPoints(g.basePoints)}</s-table-cell>
                    <s-table-cell>{g.multiplierBp / 10000}x</s-table-cell>
                    <s-table-cell>{formatPoints(g.points)}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
          {data.result.skipped.length > 0 && (
            <s-stack direction="block" gap="small-200">
              <s-text type="strong">Rules that didn&apos;t apply</s-text>
              {data.result.skipped.map((s) => (
                <Hint key={s.ruleId}>
                  {names.get(s.ruleId) ?? s.ruleId}: {s.reason}
                </Hint>
              ))}
            </s-stack>
          )}
          {data.result.grants.length === 0 && data.result.skipped.length === 0 && <Hint>No enabled rule matches this kind of event.</Hint>}
        </s-stack>
      )}
    </s-stack>
  );
}
