// Small display helpers shared by the admin pages. Pure formatting —
// nothing here touches the database or Shopify, so it's safe to import
// from any route, server or client.

import type { LedgerType } from "@prisma/client";

/** Human label for a ledger row type. */
export function ledgerTypeLabel(type: LedgerType): string {
  switch (type) {
    case "EARN":
      return "Earned";
    case "REFUND_REVERSAL":
      return "Refund reversal";
    case "REDEEM":
      return "Redeemed";
    case "REDEEM_REVERSAL":
      return "Points returned";
    case "ADJUST":
      return "Manual adjustment";
  }
}

/**
 * Short display id for a Shopify customer GID: "gid://shopify/Customer/123"
 * becomes "#123". The full GID is still shown on the detail page, but a
 * table full of gid:// URLs is unreadable.
 */
export function shortCustomerId(gid: string): string {
  const parts = gid.split("/");
  const last = parts[parts.length - 1];
  return last ? `#${last}` : gid;
}

/** "Nov 29, 2026, 10:15 AM" — short, readable, no seconds. */
export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-CA", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "Nov 29, 2026". */
export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-CA", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}
