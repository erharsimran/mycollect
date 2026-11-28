import { useState } from "react";
import { useAppBridge } from "@shopify/app-bridge-react";
import { formatMoney, isoToZonedDate, zonedDateToIso } from "../format";
import type { LineScope } from "../engine";
import { CsvInput, Hint, IntInput, MoneyInput, MultiplierInput } from "./fields";
import type { Draft, Money, Rule } from "./types";

type Reward = Rule["reward"];
type Scope = NonNullable<LineScope["include"]>;

export const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const TRIGGERS: { value: Rule["trigger"]; label: string }[] = [
  { value: "order_paid", label: "A paid order" },
  { value: "visit", label: "A store visit (check-in)" },
  { value: "signup", label: "Joining the program" },
  { value: "birthday", label: "Their birthday" },
];

export function defaultReward(type: Reward["type"], decimals: number): Reward {
  if (type === "flat") return { type: "flat", points: 10 };
  if (type === "multiplier") return { type: "multiplier", multiplierBp: 20000 };
  return {
    type: "per_currency",
    rate: { points: 1, perMinor: 10 ** decimals },
    rounding: "floor",
    basis: { discounts: "after", includeShipping: false, includeTax: false },
  };
}

export function newRule(kind: "spend" | "visit" | "signup" | "birthday" | "multiplier", decimals: number): Rule {
  const id = `rule-${Math.random().toString(36).slice(2, 8)}`;
  const base = { id, enabled: true, conditions: {}, priority: 0 };
  switch (kind) {
    case "spend":
      return { ...base, name: "Points for spending", trigger: "order_paid", reward: defaultReward("per_currency", decimals) };
    case "visit":
      return { ...base, name: "Daily check-in", trigger: "visit", reward: { type: "flat", points: 5 }, frequency: { oncePer: "day" } };
    case "signup":
      return { ...base, name: "Welcome bonus", trigger: "signup", reward: { type: "flat", points: 100 } };
    case "birthday":
      return { ...base, name: "Birthday bonus", trigger: "birthday", reward: { type: "flat", points: 100 } };
    case "multiplier":
      return { ...base, name: "Double points weekend", trigger: "order_paid", conditions: { daysOfWeek: [0, 6] }, reward: { type: "multiplier", multiplierBp: 20000 } };
  }
}

/** One plain-English line, so a merchant can scan the list without opening every card. */
export function describeRule(r: Rule, m: Money): string {
  const when = { order_paid: "on a paid order", visit: "for each visit", signup: "for joining", birthday: "on their birthday" }[r.trigger];
  const x = r.reward;
  if (x.type === "flat") return `${x.points} point${x.points === 1 ? "" : "s"} ${when}`;
  if (x.type === "multiplier") return `${x.multiplierBp / 10000}x points ${when}`;
  return `${x.rate.points} point${x.rate.points === 1 ? "" : "s"} per ${formatMoney(x.rate.perMinor, m.code, m.decimals)} spent`;
}

// ---------------------------------------------------------------- product scope

function emptyScope(): Scope {
  return { productIds: [], collectionIds: [], tags: [], vendors: [] };
}

function ScopeEditor(props: {
  title: string;
  scope: Scope | undefined;
  onChange: (s: Scope | undefined) => void;
  titles: Record<string, string>;
  setTitle: (id: string, title: string) => void;
}) {
  const shopify = useAppBridge();
  const s = props.scope ?? emptyScope();
  const set = (patch: Partial<Scope>) => {
    const next = { ...s, ...patch };
    const empty = !next.productIds.length && !next.collectionIds.length && !next.tags.length && !next.vendors.length;
    props.onChange(empty ? undefined : next);
  };

  const pick = async (type: "collection" | "product") => {
    const key = type === "collection" ? "collectionIds" : "productIds";
    const picked = await shopify.resourcePicker({
      type,
      multiple: true,
      selectionIds: s[key].map((id) => ({ id })),
    });
    if (!picked) return; // cancelled
    const items = Array.from(picked) as { id: string; title?: string }[];
    items.forEach((i) => i.title && props.setTitle(i.id, i.title));
    set({ [key]: items.map((i) => i.id) } as Partial<Scope>);
  };

  const names = (ids: string[]) => ids.map((id) => props.titles[id] ?? id.split("/").pop()).join(", ");

  return (
    <s-stack direction="block" gap="small-200">
      <s-text type="strong">{props.title}</s-text>
      <s-stack direction="inline" gap="small-200">
        <s-button onClick={() => pick("collection")}>Collections ({s.collectionIds.length})</s-button>
        <s-button onClick={() => pick("product")}>Products ({s.productIds.length})</s-button>
        {(s.collectionIds.length > 0 || s.productIds.length > 0) && (
          <s-button variant="tertiary" onClick={() => set({ collectionIds: [], productIds: [] })}>
            Clear
          </s-button>
        )}
      </s-stack>
      {(s.collectionIds.length > 0 || s.productIds.length > 0) && <Hint>{names([...s.collectionIds, ...s.productIds])}</Hint>}
      <CsvInput label="Product tags" values={s.tags} onChange={(v) => set({ tags: v ?? [] })} details="Comma separated" />
      <CsvInput label="Vendors" values={s.vendors} onChange={(v) => set({ vendors: v ?? [] })} details="Comma separated" />
    </s-stack>
  );
}

// ---------------------------------------------------------------- the card

export function RuleCard(props: {
  rule: Rule;
  index: number;
  update: (fn: (r: Rule) => void) => void;
  remove: () => void;
  money: Money;
  timezone: string;
  titles: Record<string, string>;
  setTitle: (id: string, title: string) => void;
}) {
  const { rule: r, update: edit, money, timezone } = props;
  const [open, setOpen] = useState(false);
  const isOrder = r.trigger === "order_paid";
  const c = r.conditions;
  const setCond = (patch: Partial<Rule["conditions"]>) =>
    edit((x) => {
      const next = { ...x.conditions, ...patch };
      for (const k of Object.keys(next) as (keyof typeof next)[]) {
        const v = next[k];
        if (v === undefined || v === false || (Array.isArray(v) && v.length === 0)) delete next[k];
      }
      x.conditions = next;
    });

  const rewardOptions = isOrder
    ? [
        { value: "per_currency", label: "Points per amount spent" },
        { value: "flat", label: "Fixed number of points" },
        { value: "multiplier", label: "Multiply points" },
      ]
    : [
        { value: "flat", label: "Fixed number of points" },
        { value: "multiplier", label: "Multiply points" },
      ];

  const frequencyOptions = [
    ...(isOrder ? [{ value: "", label: "Every time" }] : []),
    { value: "day", label: "Once per day" },
    { value: "week", label: "Once per week" },
    { value: "month", label: "Once per month" },
    { value: "year", label: "Once per year" },
    { value: "lifetime", label: "Once per customer, ever" },
  ];

  return (
    <s-box padding="base" borderWidth="base" borderRadius="base" background={r.enabled ? undefined : "subdued"}>
      <s-stack direction="block" gap="base">
        <s-stack direction="inline" gap="base" justifyContent="space-between" alignItems="center">
          <s-stack direction="block" gap="small-200">
            <s-text type="strong">{r.name || "Untitled rule"}</s-text>
            <Hint>{describeRule(r, money)}</Hint>
          </s-stack>
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-switch label="On" checked={r.enabled} onChange={(e) => edit((x) => void (x.enabled = e.currentTarget.checked))} />
            <s-button variant="tertiary" onClick={() => setOpen(!open)}>
              {open ? "Close" : "Edit"}
            </s-button>
          </s-stack>
        </s-stack>

        {open && (
          <s-stack direction="block" gap="base">
            <s-text-field label="Rule name" value={r.name} onInput={(e) => edit((x) => void (x.name = e.currentTarget.value))} />

            <s-select
              label="Customer gets points for"
              value={r.trigger}
              onChange={(e) =>
                edit((x) => {
                  const t = e.currentTarget.value as Rule["trigger"];
                  x.trigger = t;
                  if (t !== "order_paid") {
                    if (x.reward.type === "per_currency") x.reward = defaultReward("flat", money.decimals);
                    if (x.conditions.minOrderMinor !== undefined || x.conditions.maxOrderMinor !== undefined || x.conditions.firstOrderOnly) {
                      delete x.conditions.minOrderMinor;
                      delete x.conditions.maxOrderMinor;
                      delete x.conditions.firstOrderOnly;
                    }
                    if (!x.frequency) x.frequency = { oncePer: t === "signup" ? "lifetime" : t === "birthday" ? "year" : "day" };
                  }
                })
              }
            >
              {TRIGGERS.map((t) => (
                <s-option key={t.value} value={t.value}>
                  {t.label}
                </s-option>
              ))}
            </s-select>

            <s-select
              label="Reward"
              value={r.reward.type}
              onChange={(e) => edit((x) => void (x.reward = defaultReward(e.currentTarget.value as Reward["type"], money.decimals)))}
            >
              {rewardOptions.map((o) => (
                <s-option key={o.value} value={o.value}>
                  {o.label}
                </s-option>
              ))}
            </s-select>

            {r.reward.type === "per_currency" && (
              <s-stack direction="block" gap="base">
                <s-grid gridTemplateColumns="1fr 1fr" gap="base">
                  <IntInput
                    label="Points"
                    value={r.reward.rate.points}
                    min={1}
                    onChange={(n) => edit((x) => x.reward.type === "per_currency" && void (x.reward.rate.points = Math.max(1, n ?? 1)))}
                  />
                  <MoneyInput
                    label="For every amount spent"
                    minor={r.reward.rate.perMinor}
                    decimals={money.decimals}
                    symbol={money.symbol}
                    onChange={(n) => edit((x) => x.reward.type === "per_currency" && void (x.reward.rate.perMinor = Math.max(1, n ?? 10 ** money.decimals)))}
                  />
                </s-grid>
                <s-select
                  label="Rounding"
                  value={r.reward.rounding}
                  onChange={(e) => edit((x) => x.reward.type === "per_currency" && void (x.reward.rounding = e.currentTarget.value as "floor" | "round" | "ceil"))}
                >
                  <s-option value="floor">Round down</s-option>
                  <s-option value="round">Round to nearest</s-option>
                  <s-option value="ceil">Round up</s-option>
                </s-select>
                <s-stack direction="block" gap="small-200">
                  <s-checkbox
                    label="Count discounted amounts (ignore discounts)"
                    checked={r.reward.basis.discounts === "before"}
                    onChange={(e) => edit((x) => x.reward.type === "per_currency" && void (x.reward.basis.discounts = e.currentTarget.checked ? "before" : "after"))}
                  />
                  <s-checkbox
                    label="Include shipping"
                    checked={r.reward.basis.includeShipping}
                    onChange={(e) => edit((x) => x.reward.type === "per_currency" && void (x.reward.basis.includeShipping = e.currentTarget.checked))}
                  />
                  <s-checkbox
                    label="Include tax"
                    checked={r.reward.basis.includeTax}
                    onChange={(e) => edit((x) => x.reward.type === "per_currency" && void (x.reward.basis.includeTax = e.currentTarget.checked))}
                  />
                </s-stack>
                <ScopeEditor
                  title="Only count these products"
                  scope={r.reward.scope?.include}
                  titles={props.titles}
                  setTitle={props.setTitle}
                  onChange={(s) =>
                    edit((x) => {
                      if (x.reward.type !== "per_currency") return;
                      const ex = x.reward.scope?.exclude;
                      x.reward.scope = s || ex ? { include: s, exclude: ex } : undefined;
                    })
                  }
                />
                <ScopeEditor
                  title="Never count these products"
                  scope={r.reward.scope?.exclude}
                  titles={props.titles}
                  setTitle={props.setTitle}
                  onChange={(s) =>
                    edit((x) => {
                      if (x.reward.type !== "per_currency") return;
                      const inc = x.reward.scope?.include;
                      x.reward.scope = s || inc ? { include: inc, exclude: s } : undefined;
                    })
                  }
                />
              </s-stack>
            )}

            {r.reward.type === "flat" && (
              <IntInput
                label="Points"
                value={r.reward.points}
                min={1}
                onChange={(n) => edit((x) => x.reward.type === "flat" && void (x.reward.points = Math.max(1, n ?? 1)))}
              />
            )}

            {r.reward.type === "multiplier" && (
              <MultiplierInput
                label="Multiplier"
                bp={r.reward.multiplierBp}
                details="2 doubles every points reward earned in the same event. 1.5 adds half again."
                onChange={(bp) => edit((x) => x.reward.type === "multiplier" && void (x.reward.multiplierBp = bp))}
              />
            )}

            <s-divider />
            <s-text type="strong">Only when</s-text>

            {isOrder && (
              <s-grid gridTemplateColumns="1fr 1fr" gap="base">
                <MoneyInput
                  label="Order is at least"
                  minor={c.minOrderMinor}
                  decimals={money.decimals}
                  symbol={money.symbol}
                  details="After discounts. Leave blank for no minimum."
                  onChange={(n) => setCond({ minOrderMinor: n })}
                />
                <MoneyInput
                  label="Order is at most"
                  minor={c.maxOrderMinor}
                  decimals={money.decimals}
                  symbol={money.symbol}
                  onChange={(n) => setCond({ maxOrderMinor: n })}
                />
              </s-grid>
            )}
            {isOrder && (
              <s-checkbox label="It's the customer's first order" checked={!!c.firstOrderOnly} onChange={(e) => setCond({ firstOrderOnly: e.currentTarget.checked })} />
            )}

            <s-stack direction="block" gap="small-200">
              <s-text>On these days (in your store&apos;s timezone). None selected means every day.</s-text>
              <s-stack direction="inline" gap="base">
                {DAYS.map((d, i) => (
                  <s-checkbox
                    key={d}
                    label={d}
                    checked={c.daysOfWeek?.includes(i) ?? false}
                    onChange={(e) => {
                      const set = new Set(c.daysOfWeek ?? []);
                      if (e.currentTarget.checked) set.add(i);
                      else set.delete(i);
                      setCond({ daysOfWeek: [...set].sort() });
                    }}
                  />
                ))}
              </s-stack>
            </s-stack>

            <s-stack direction="inline" gap="base">
              {(["online", "pos", "other"] as const).map((ch) => (
                <s-checkbox
                  key={ch}
                  label={{ online: "Online store", pos: "In person (POS)", other: "Other channels" }[ch]}
                  checked={c.channels?.includes(ch) ?? false}
                  onChange={(e) => {
                    const set = new Set(c.channels ?? []);
                    if (e.currentTarget.checked) set.add(ch);
                    else set.delete(ch);
                    setCond({ channels: [...set] });
                  }}
                />
              ))}
            </s-stack>
            <Hint>No channel selected means all channels.</Hint>

            <s-grid gridTemplateColumns="1fr 1fr" gap="base">
              <s-date-field
                label="Starts"
                value={c.activeFrom ? isoToZonedDate(c.activeFrom, timezone) : ""}
                onChange={(e) => setCond({ activeFrom: e.currentTarget.value ? zonedDateToIso(e.currentTarget.value, "start", timezone) : undefined })}
              />
              <s-date-field
                label="Ends"
                value={c.activeUntil ? isoToZonedDate(c.activeUntil, timezone) : ""}
                onChange={(e) => setCond({ activeUntil: e.currentTarget.value ? zonedDateToIso(e.currentTarget.value, "end", timezone) : undefined })}
              />
            </s-grid>

            <CsvInput
              label="Customer has any of these tags"
              values={c.customerTagsAny}
              onChange={(v) => setCond({ customerTagsAny: v })}
              details="For example VIP, Wholesale. Leave blank for everyone."
            />
            <CsvInput label="Customer has none of these tags" values={c.customerTagsNone} onChange={(v) => setCond({ customerTagsNone: v })} />

            <s-divider />
            <s-text type="strong">Limits</s-text>
            <s-grid gridTemplateColumns="1fr 1fr" gap="base">
              {r.reward.type !== "multiplier" && (
                <s-select
                  label="How often"
                  value={r.frequency?.oncePer ?? ""}
                  onChange={(e) =>
                    edit((x) => {
                      const v = e.currentTarget.value;
                      if (!v) delete x.frequency;
                      else x.frequency = { oncePer: v as "day" | "week" | "month" | "year" | "lifetime" };
                    })
                  }
                >
                  {frequencyOptions.map((o) => (
                    <s-option key={o.value} value={o.value}>
                      {o.label}
                    </s-option>
                  ))}
                </s-select>
              )}
              {r.reward.type !== "multiplier" && (
                <IntInput
                  label="Max points from this rule per event"
                  value={r.capPoints}
                  min={1}
                  details="Blank for no limit."
                  onChange={(n) => edit((x) => void (n && n > 0 ? (x.capPoints = n) : delete x.capPoints))}
                />
              )}
            </s-grid>
            <s-text-field
              label="Don't combine with (group name)"
              value={r.stackGroup ?? ""}
              details="Rules with the same group name don't stack: only the best one applies."
              onInput={(e) => edit((x) => void (e.currentTarget.value.trim() ? (x.stackGroup = e.currentTarget.value.trim()) : delete x.stackGroup))}
            />

            <s-stack direction="inline" justifyContent="end">
              <s-button tone="critical" variant="tertiary" onClick={props.remove}>
                Delete rule
              </s-button>
            </s-stack>
          </s-stack>
        )}
      </s-stack>
    </s-box>
  );
}

export type { Draft };
