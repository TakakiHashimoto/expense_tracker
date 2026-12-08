// Transaction semantics shared by the UI and the server boundary.
//
// A category (Food, Bills, Salary) describes the PURPOSE of a transaction.
// A transaction kind describes its FINANCIAL MEANING:
//   income    money earned (salary, interest, dividends, tax refund)
//   expense   money spent
//   refund    money returned by a merchant; reduces spending, is not income
//   transfer  money moved between the user's own accounts; neither
//   unknown   not determined yet; disclosed, never silently counted
//
// The automatic classification rules live in ONE place: the PostgreSQL
// function public.classify_plaid_transaction (migration
// 20261208055849_financial_correctness.sql), applied by trigger to every
// stored row. They started life as classifyTransaction() in this file; the
// rules were moved to SQL so backfill, inserts and provider modifications can
// never drift from each other. This module keeps only the types, runtime
// validation and presentation helpers.

export const TRANSACTION_KINDS = [
  "income",
  "expense",
  "transfer",
  "refund",
  "unknown",
] as const;

export type TransactionKind = (typeof TRANSACTION_KINDS)[number];

export function isTransactionKind(value: unknown): value is TransactionKind {
  return (
    typeof value === "string" &&
    (TRANSACTION_KINDS as readonly string[]).includes(value)
  );
}

/** Runtime validation for untrusted input (Server Action arguments). */
export function parseTransactionKind(value: unknown): TransactionKind | null {
  return isTransactionKind(value) ? value : null;
}

export type AmountDirection = "inflow" | "outflow" | "zero";

/** Direction comes from the stored amount sign (positive = inflow), never from a category. */
export function amountDirection(amount: number): AmountDirection {
  if (amount > 0) return "inflow";
  if (amount < 0) return "outflow";
  return "zero";
}

/**
 * Presentation hint mirroring public.transaction_kind_matches_amount, used to
 * offer only sensible choices in the UI. The database trigger is the
 * authoritative check.
 */
export function kindAllowedForAmount(
  kind: TransactionKind,
  amount: number,
): boolean {
  switch (kind) {
    case "unknown":
    case "transfer":
      return true;
    case "income":
    case "refund":
      return amount > 0;
    case "expense":
      return amount < 0;
  }
}

export const TRANSACTION_KIND_LABELS: Record<TransactionKind, string> = {
  income: "Income",
  expense: "Expense",
  transfer: "Transfer",
  refund: "Refund",
  unknown: "Unclassified",
};

export const CURRENCY_SOURCES = [
  "provider_iso",
  "provider_unofficial",
  "account_inferred",
  "unknown",
] as const;

export type CurrencySource = (typeof CURRENCY_SOURCES)[number];

export function isCurrencySource(value: unknown): value is CurrencySource {
  return (
    typeof value === "string" &&
    (CURRENCY_SOURCES as readonly string[]).includes(value)
  );
}
