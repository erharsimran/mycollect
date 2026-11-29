import { useState } from "react";
import { formatMoney, formatPoints } from "../format";
import type { RedeemPlan } from "../engine";
import { Hint, MoneyInput } from "./fields";
import type { Money } from "./types";

/** A plain overlay (not App Bridge's modal, which doesn't reliably render inside Shopify POS). */
export function Popup({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{ background: "var(--p-color-bg-surface, #ffffff)", color: "inherit", borderRadius: 14, padding: 20, width: "100%", maxWidth: 520, maxHeight: "90vh", overflowY: "auto" }}
      >
        {children}
      </div>
    </div>
  );
}

export interface PopupBodyProps {
  name: string;
  balance: number;
  label: { singular: string; plural: string };
  money: Money;
  saleMinor: number;
  /** round-money choices, e.g. $5, $10, $15 */
  options: RedeemPlan[];
  max: RedeemPlan | null;
  catalog: { id: string; name: string; pointsCost: number }[];
  /** what any typed amount would cost, or null if not allowed */
  planFor: (amountMinor: number) => RedeemPlan | null;
  busy: boolean;
  onPickPoints: (points: number) => void;
  onPickReward: (rewardId: string) => void;
  onClose: () => void;
}

export function RedeemPopupBody(p: PopupBodyProps) {
  const [custom, setCustom] = useState<number | undefined>(undefined);
  const customPlan = custom ? p.planFor(custom) : null;
  const pts = (n: number) => `${formatPoints(n)} ${n === 1 ? p.label.singular : p.label.plural}`;
  const money = (n: number) => formatMoney(n, p.money.code, p.money.decimals);
  const affordable = p.catalog.filter((i) => p.balance >= i.pointsCost);
  const nothing = p.options.length === 0 && !p.max && affordable.length === 0;

  return (
    <s-stack direction="block" gap="base">
      <s-heading>How much does {p.name} want to use?</s-heading>
      <Hint>
        {pts(p.balance)} available. Sale total {money(p.saleMinor)}.
      </Hint>

      {nothing && <s-banner tone="warning">Not enough points for this sale yet, or the sale is too small for your minimum.</s-banner>}

      {p.options.length > 0 && (
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(150px, 1fr))" gap="small-200">
          {p.options.map((o) => (
            <s-button key={o.amountMinor} variant="primary" disabled={p.busy} onClick={() => p.onPickPoints(o.points)}>
              {`${money(o.amountMinor)} off (${pts(o.points)})`}
            </s-button>
          ))}
        </s-grid>
      )}

      {p.max && (
        <s-button disabled={p.busy} onClick={() => p.onPickPoints(p.max!.points)}>
          {`Use the most possible: ${money(p.max.amountMinor)} off (${pts(p.max.points)})`}
        </s-button>
      )}

      {(p.options.length > 0 || p.max) && (
        <s-stack direction="block" gap="small-200">
          <MoneyInput label="Or another amount" minor={custom} decimals={p.money.decimals} symbol={p.money.symbol} onChange={setCustom} />
          {custom !== undefined && custom > 0 && !customPlan && <Hint>Not possible with this balance, minimum or sale total.</Hint>}
          {customPlan && (
            <s-button disabled={p.busy} onClick={() => p.onPickPoints(customPlan.points)}>
              {`Use ${money(customPlan.amountMinor)} off (${pts(customPlan.points)})`}
            </s-button>
          )}
        </s-stack>
      )}

      {affordable.length > 0 && (
        <s-stack direction="block" gap="small-200">
          <s-text type="strong">Rewards</s-text>
          {affordable.map((i) => (
            <s-button key={i.id} disabled={p.busy} onClick={() => p.onPickReward(i.id)}>
              {`${i.name} (${pts(i.pointsCost)})`}
            </s-button>
          ))}
        </s-stack>
      )}

      <s-button variant="tertiary" onClick={p.onClose}>
        Not now
      </s-button>
    </s-stack>
  );
}
