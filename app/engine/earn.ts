import type { Conditions, EarnRule, LineScope, ProgramConfig } from "./schema";
import type { EarnEvent, OrderLine, OrderPaidEvent } from "./events";
import { mulDiv } from "./money";
import { localWeekday, windowKey, type Window } from "./time";

export interface Grant {
  ruleId: string;
  ruleName: string;
  kind: "flat" | "per_currency";
  /** points before multipliers */
  basePoints: number;
  /** combined multiplier in basis points (10000 = 1x) */
  multiplierBp: number;
  /** final points to credit */
  points: number;
  /** money that the per_currency rate was applied to */
  spendBasisMinor?: number;
  /** unique per (shop, rule, event/window): the DB unique constraint makes retries safe */
  idempotencyKey: string;
}

export interface SkippedRule {
  ruleId: string;
  reason: string;
}

export interface EarnResult {
  points: number;
  grants: Grant[];
  skipped: SkippedRule[];
  multipliers: { ruleId: string; multiplierBp: number }[];
  /** merchandise subtotal after discounts; the denominator for refund proration */
  orderSubtotalMinor?: number;
}

// ---------------------------------------------------------------------------

export function merchandiseSubtotal(event: OrderPaidEvent): number {
  return event.lines.reduce((s, l) => s + Math.max(0, l.grossMinor - l.discountMinor), 0);
}

function lower(xs: string[]) {
  return xs.map((x) => x.toLowerCase());
}

function matchesSet(line: OrderLine, s: NonNullable<LineScope["include"]>): boolean {
  if (line.productId && s.productIds.includes(line.productId)) return true;
  if (line.collectionIds.some((c) => s.collectionIds.includes(c))) return true;
  const tags = lower(s.tags);
  if (line.tags.some((t) => tags.includes(t.toLowerCase()))) return true;
  if (line.vendor && lower(s.vendors).includes(line.vendor.toLowerCase())) return true;
  return false;
}

function nonEmpty(s: NonNullable<LineScope["include"]>): boolean {
  return s.productIds.length + s.collectionIds.length + s.tags.length + s.vendors.length > 0;
}

export function lineInScope(line: OrderLine, scope?: LineScope): boolean {
  if (!scope) return true;
  if (scope.exclude && matchesSet(line, scope.exclude)) return false;
  if (scope.include && nonEmpty(scope.include)) return matchesSet(line, scope.include);
  return true;
}

/** Returns a human-readable reason if the conditions FAIL, else null. */
function checkConditions(
  c: Conditions,
  event: EarnEvent,
  tz: string,
  orderSubtotalMinor: number | undefined
): string | null {
  if (c.channels && !c.channels.includes(event.channel)) return `channel ${event.channel} not allowed`;

  if (c.minOrderMinor !== undefined || c.maxOrderMinor !== undefined) {
    if (orderSubtotalMinor === undefined) return "order amount conditions only apply to orders";
    if (c.minOrderMinor !== undefined && orderSubtotalMinor < c.minOrderMinor) return "order below minimum";
    if (c.maxOrderMinor !== undefined && orderSubtotalMinor > c.maxOrderMinor) return "order above maximum";
  }

  const tags = lower(event.customer.tags);
  if (c.customerTagsAny && !c.customerTagsAny.some((t) => tags.includes(t.toLowerCase()))) {
    return "customer lacks required tag";
  }
  if (c.customerTagsNone && c.customerTagsNone.some((t) => tags.includes(t.toLowerCase()))) {
    return "customer has excluded tag";
  }
  if (c.tiers && !(event.customer.tier && c.tiers.includes(event.customer.tier))) {
    return "customer tier not eligible";
  }
  if (c.firstOrderOnly && !(event.type === "order_paid" && event.isFirstOrder)) {
    return "not the customer's first order";
  }

  const t = Date.parse(event.occurredAt);
  if (c.activeFrom && t < Date.parse(c.activeFrom)) return "not active yet";
  if (c.activeUntil && t > Date.parse(c.activeUntil)) return "expired";
  if (c.daysOfWeek && !c.daysOfWeek.includes(localWeekday(event.occurredAt, tz))) return "not an active weekday";

  return null;
}

function spendBasis(
  event: OrderPaidEvent,
  r: { basis: { discounts: "after" | "before"; includeShipping: boolean; includeTax: boolean }; scope?: LineScope }
): number {
  let total = 0;
  for (const l of event.lines) {
    if (!lineInScope(l, r.scope)) continue;
    let v = l.grossMinor;
    if (r.basis.discounts === "after") v -= l.discountMinor;
    if (r.basis.includeTax) v += l.taxMinor;
    total += Math.max(0, v);
  }
  // Shipping is an order-level amount, so it is only counted when no line scope narrows the rule.
  if (r.basis.includeShipping && !r.scope) total += event.shippingMinor;
  return total;
}

function effectiveWindow(rule: EarnRule): Window | null {
  if (rule.frequency) return rule.frequency.oncePer;
  switch (rule.trigger) {
    case "visit":
      return "day";
    case "signup":
      return "lifetime";
    case "birthday":
      return "year";
    case "order_paid":
      return null; // every order
  }
}

function idempotencyKey(rule: EarnRule, event: EarnEvent, tz: string): string {
  const w = effectiveWindow(rule);
  if (w) return `${rule.trigger}:${rule.id}:${event.customer.id}:${windowKey(w, event.occurredAt, tz)}`;
  // order_paid with no frequency limit: once per order per rule
  return `order:${(event as OrderPaidEvent).orderId}:${rule.id}`;
}

const byPriority = (a: EarnRule, b: EarnRule) => b.priority - a.priority || a.id.localeCompare(b.id);

/** Keep ungrouped items, and only the highest-scoring item in each stack group. */
function resolveStackGroups<T extends { rule: EarnRule }>(
  items: T[],
  score: (t: T) => number,
  skipped: SkippedRule[]
): T[] {
  const best = new Map<string, T>();
  for (const it of items) {
    const g = it.rule.stackGroup;
    if (!g) continue;
    const cur = best.get(g);
    if (!cur || score(it) > score(cur)) best.set(g, it);
  }
  return items.filter((it) => {
    const g = it.rule.stackGroup;
    if (!g) return true;
    const winner = best.get(g)!;
    if (winner === it) return true;
    skipped.push({ ruleId: it.rule.id, reason: `outcompeted by "${winner.rule.id}" in stack group "${g}"` });
    return false;
  });
}

// ---------------------------------------------------------------------------

export function computeEarn(config: ProgramConfig, event: EarnEvent): EarnResult {
  const tz = config.timezone;
  const skipped: SkippedRule[] = [];
  const orderSubtotalMinor = event.type === "order_paid" ? merchandiseSubtotal(event) : undefined;

  const rules = config.earnRules.filter((r) => r.enabled && r.trigger === event.type).sort(byPriority);

  const bases: { rule: EarnRule; kind: "flat" | "per_currency"; base: number; basis?: number }[] = [];
  const mults: { rule: EarnRule; bp: number }[] = [];

  for (const rule of rules) {
    const fail = checkConditions(rule.conditions, event, tz, orderSubtotalMinor);
    if (fail) {
      skipped.push({ ruleId: rule.id, reason: fail });
      continue;
    }
    const r = rule.reward;
    if (r.type === "multiplier") {
      mults.push({ rule, bp: r.multiplierBp });
    } else if (r.type === "flat") {
      bases.push({ rule, kind: "flat", base: r.points });
    } else if (event.type === "order_paid") {
      const basis = spendBasis(event, r);
      const base = mulDiv(basis, r.rate.points, r.rate.perMinor, r.rounding);
      if (base <= 0) {
        skipped.push({ ruleId: rule.id, reason: "rate yields 0 points for this order" });
        continue;
      }
      bases.push({ rule, kind: "per_currency", base, basis });
    }
  }

  const keptBases = resolveStackGroups(bases, (b) => b.base, skipped);
  const keptMults = resolveStackGroups(mults, (m) => m.bp, skipped);

  // Combine multipliers exactly (BigInt) so 1.5x * 2x is exactly 3x, then floor once per grant.
  let num = 1n;
  for (const m of keptMults) num *= BigInt(m.bp);
  const den = 10000n ** BigInt(keptMults.length);
  const effectiveBp = Number((num * 10000n) / den);

  let remaining = config.limits.maxPointsPerEvent ?? Number.POSITIVE_INFINITY;
  const grants: Grant[] = [];
  for (const b of keptBases) {
    let points = Number((BigInt(b.base) * num) / den);
    if (b.rule.capPoints) points = Math.min(points, b.rule.capPoints);
    points = Math.min(points, remaining);
    if (points <= 0) {
      skipped.push({ ruleId: b.rule.id, reason: "capped to 0 points" });
      continue;
    }
    remaining -= points;
    grants.push({
      ruleId: b.rule.id,
      ruleName: b.rule.name,
      kind: b.kind,
      basePoints: b.base,
      multiplierBp: effectiveBp,
      points,
      spendBasisMinor: b.basis,
      idempotencyKey: idempotencyKey(b.rule, event, tz),
    });
  }

  return {
    points: grants.reduce((s, g) => s + g.points, 0),
    grants,
    skipped,
    multipliers: keptMults.map((m) => ({ ruleId: m.rule.id, multiplierBp: m.bp })),
    orderSubtotalMinor,
  };
}
