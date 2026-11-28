import type { DiscountSpec } from "./redeem";

/** Minor units -> Shopify decimal string. 600 (2 decimals) -> "6.00"; 500 (0 decimals) -> "500". */
export function minorToDecimal(minor: number, decimals: number): string {
  const neg = minor < 0;
  const s = String(Math.abs(minor)).padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals);
  return (neg ? "-" : "") + (decimals > 0 ? `${whole}.${frac}` : whole);
}

const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "UGX", "XAF", "XOF", "XPF", "PYG", "RWF", "BIF", "DJF", "GNF", "KMF", "VUV"]);
const THREE_DECIMAL = new Set(["BHD", "KWD", "OMR", "JOD", "TND"]);

export function currencyDecimals(code: string): number {
  const c = code.toUpperCase();
  return ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
}

// No 0/O/1/I/L so codes survive being read aloud or typed from a screenshot.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** 10 random bytes -> "RH-XXXXX-XXXXX". Pass crypto-random bytes in; the function itself is pure. */
export function codeFromBytes(bytes: Uint8Array): string {
  const chars = Array.from(bytes.slice(0, 10), (b) => ALPHABET[b % ALPHABET.length]!);
  return `RH-${chars.slice(0, 5).join("")}-${chars.slice(5, 10).join("")}`;
}

export interface DiscountInputOptions {
  code: string;
  title: string;
  startsAt: string; // ISO
  endsAt: string; // ISO
  customerGid: string;
  decimals: number;
  /** Shopify enforces this at checkout: cart subtotal must be at least this. */
  minSubtotalMinor?: number;
}

export type BuiltDiscount =
  | { kind: "basic"; input: Record<string, unknown> }
  | { kind: "free_shipping"; input: Record<string, unknown> };

/**
 * Builds the Admin GraphQL input for a single-use, customer-locked discount code.
 * A percentage discount with a max amount becomes a fixed amount (Shopify percentage codes have no cap).
 */
export function buildDiscountInput(spec: DiscountSpec, o: DiscountInputOptions): BuiltDiscount {
  const common = {
    title: o.title,
    code: o.code,
    startsAt: o.startsAt,
    endsAt: o.endsAt,
    customerSelection: { customers: { add: [o.customerGid] } },
    appliesOncePerCustomer: true,
    usageLimit: 1,
  };

  if (spec.type === "free_shipping") {
    return {
      kind: "free_shipping",
      input: {
        ...common,
        destination: { all: true },
        combinesWith: { orderDiscounts: true, productDiscounts: true, shippingDiscounts: false },
      },
    };
  }

  const value =
    spec.type === "percentage" && spec.maxMinor === undefined
      ? { percentage: spec.percentBp / 10000 }
      : {
          discountAmount: {
            amount: minorToDecimal(spec.type === "fixed_amount" ? spec.amountMinor : spec.estimatedMinor, o.decimals),
            appliesOnEachItem: false,
          },
        };

  return {
    kind: "basic",
    input: {
      ...common,
      customerGets: { value, items: { all: true } },
      combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
      ...(o.minSubtotalMinor
        ? { minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: minorToDecimal(o.minSubtotalMinor, o.decimals) } } }
        : {}),
    },
  };
}
