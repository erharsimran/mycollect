import { IntInput, MoneyInput, PercentInput, Hint } from "./fields";
import type { Draft, Money, Update } from "./types";

type Item = Draft["redemption"]["catalog"][number];

function newItem(decimals: number): Item {
  return {
    id: `reward-${Math.random().toString(36).slice(2, 8)}`,
    name: "$5 off",
    type: "fixed_amount",
    pointsCost: 500,
    valueMinor: 5 * 10 ** decimals,
  };
}

function withType(it: Item, type: Item["type"], decimals: number): Item {
  const base = { id: it.id, name: it.name, pointsCost: it.pointsCost };
  if (type === "fixed_amount") return { ...base, type, valueMinor: 5 * 10 ** decimals };
  if (type === "percentage") return { ...base, type, percentBp: 1000 };
  return { ...base, type };
}

export function RedemptionEditor({ draft, update, money }: { draft: Draft; update: Update; money: Money }) {
  const r = draft.redemption;
  const setItem = (i: number, fn: (it: Item) => void) => update((d) => fn(d.redemption.catalog[i]!));

  return (
    <s-stack direction="block" gap="base">
      <s-switch
        label="Let customers spend points on discounts"
        checked={r.enabled}
        onChange={(e) => update((d) => void (d.redemption.enabled = e.currentTarget.checked))}
      />

      {r.enabled && (
        <s-stack direction="block" gap="base">
          <s-checkbox
            label="Customers choose how many points to spend"
            checked={!!r.rate}
            onChange={(e) =>
              update((d) => {
                if (e.currentTarget.checked) d.redemption.rate = { points: 100, valueMinor: 10 ** money.decimals };
                else delete d.redemption.rate;
              })
            }
          />

          {r.rate && (
            <s-stack direction="block" gap="base">
              <s-grid gridTemplateColumns="1fr 1fr" gap="base">
                <IntInput
                  label="Points"
                  value={r.rate.points}
                  min={1}
                  onChange={(n) => update((d) => d.redemption.rate && void (d.redemption.rate.points = Math.max(1, n ?? 1)))}
                />
                <MoneyInput
                  label="Are worth"
                  minor={r.rate.valueMinor}
                  decimals={money.decimals}
                  symbol={money.symbol}
                  onChange={(n) => update((d) => d.redemption.rate && void (d.redemption.rate.valueMinor = Math.max(1, n ?? 10 ** money.decimals)))}
                />
              </s-grid>
              <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="base">
                <IntInput
                  label="Minimum points to redeem"
                  value={r.minPoints}
                  min={0}
                  onChange={(n) => update((d) => void (d.redemption.minPoints = Math.max(0, n ?? 0)))}
                />
                <IntInput
                  label="Redeem in steps of"
                  value={r.stepPoints}
                  min={1}
                  details="For example 100 so customers redeem 100, 200, 300..."
                  onChange={(n) => update((d) => void (d.redemption.stepPoints = Math.max(1, n ?? 1)))}
                />
                <PercentInput
                  label="Max share of the order"
                  bp={r.maxPercentOfOrderBp}
                  details="Protects your margin. 100% lets points cover a whole order."
                  onChange={(bp) => update((d) => void (d.redemption.maxPercentOfOrderBp = bp))}
                />
              </s-grid>
            </s-stack>
          )}

          <IntInput
            label="Discount code expires after (minutes)"
            value={r.codeTtlMinutes}
            min={5}
            max={1440}
            details="Unused points are returned to the customer after the code expires."
            onChange={(n) => update((d) => void (d.redemption.codeTtlMinutes = Math.min(1440, Math.max(5, n ?? 30))))}
          />

          <s-divider />
          <s-text type="strong">Fixed rewards</s-text>
          <Hint>Optional. For example &quot;500 points = $5 off&quot; or &quot;300 points = free shipping&quot;.</Hint>

          {r.catalog.map((it, i) => (
            <s-box key={it.id} padding="base" borderWidth="base" borderRadius="base">
              <s-stack direction="block" gap="base">
                <s-grid gridTemplateColumns="2fr 1fr 1fr" gap="base">
                  <s-text-field label="Name" value={it.name} onInput={(e) => setItem(i, (x) => void (x.name = e.currentTarget.value))} />
                  <s-select
                    label="Type"
                    value={it.type}
                    onChange={(e) => update((d) => void (d.redemption.catalog[i] = withType(it, e.currentTarget.value as Item["type"], money.decimals)))}
                  >
                    <s-option value="fixed_amount">Amount off</s-option>
                    <s-option value="percentage">Percent off</s-option>
                    <s-option value="free_shipping">Free shipping</s-option>
                  </s-select>
                  <IntInput label="Costs (points)" value={it.pointsCost} min={1} onChange={(n) => setItem(i, (x) => void (x.pointsCost = Math.max(1, n ?? 1)))} />
                </s-grid>
                {it.type === "fixed_amount" && (
                  <MoneyInput
                    label="Discount amount"
                    minor={it.valueMinor}
                    decimals={money.decimals}
                    symbol={money.symbol}
                    onChange={(n) => setItem(i, (x) => x.type === "fixed_amount" && void (x.valueMinor = Math.max(1, n ?? 1)))}
                  />
                )}
                {it.type === "percentage" && (
                  <s-grid gridTemplateColumns="1fr 1fr" gap="base">
                    <PercentInput label="Percent off" bp={it.percentBp} onChange={(bp) => setItem(i, (x) => x.type === "percentage" && void (x.percentBp = bp))} />
                    <MoneyInput
                      label="Maximum discount"
                      minor={it.maxDiscountMinor}
                      decimals={money.decimals}
                      symbol={money.symbol}
                      details="Optional cap. With a cap the code is issued as a fixed amount."
                      onChange={(n) => setItem(i, (x) => x.type === "percentage" && void (n && n > 0 ? (x.maxDiscountMinor = n) : delete x.maxDiscountMinor))}
                    />
                  </s-grid>
                )}
                <s-stack direction="inline" justifyContent="end">
                  <s-button tone="critical" variant="tertiary" onClick={() => update((d) => void d.redemption.catalog.splice(i, 1))}>
                    Remove reward
                  </s-button>
                </s-stack>
              </s-stack>
            </s-box>
          ))}
          <s-stack direction="inline">
            <s-button onClick={() => update((d) => void d.redemption.catalog.push(newItem(money.decimals)))}>Add fixed reward</s-button>
          </s-stack>
        </s-stack>
      )}
    </s-stack>
  );
}
