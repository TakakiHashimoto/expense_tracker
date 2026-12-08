import type { FinancialReport } from "@/features/reporting/financialReport";
import type { ReportingCurrency } from "@/lib/money/currency";
import type { TransactionSemantics } from "./domain/transactionSemantics";

export type TransactionItem = TransactionSemantics & {
  id: string;
  name: string;
  merchant: string;
  amount: number;
  postedDate: string;
  categoryId: string | null;
  categoryName: string | null;
  accountName: string | null;
  institutionName: string | null;
};

export type TransactionsPageData =
  | {
      ok: true;
      transactions: TransactionItem[];
      currency: ReportingCurrency;
      timeZone: string;
      /** Authoritative SQL report for the month in the reporting currency. */
      report: FinancialReport;
      pagination: {
        page: number;
        pageSize: number;
        totalCount: number;
        totalPages: number;
      };
    }
  | { ok: false; error: string }
  | { ok: false; error: string; code?: "PAGE_OUT_OF_RANGE" };

// List filters. Kind filters use the reporting kind (transactions.transaction_kind);
// "unclassified" includes rows whose classification conflicts with the amount.
export type TransactionTypeFilter =
  | "all"
  | "income"
  | "expense"
  | "refund"
  | "transfer"
  | "unclassified"
  | "uncategorized";

export const TRANSACTION_TYPE_FILTERS: readonly TransactionTypeFilter[] = [
  "all",
  "income",
  "expense",
  "refund",
  "transfer",
  "unclassified",
  "uncategorized",
];

// types for sorting
export type TransactionSort =
  | "date_desc"
  | "date_asc"
  | "amount_desc"
  | "amount_asc";

export type TransactionFilters = {
  type: TransactionTypeFilter;
  sort: TransactionSort;
};

export function parseTransactionTypeFilter(
  value: string | undefined,
): TransactionTypeFilter {
  return (TRANSACTION_TYPE_FILTERS as readonly string[]).includes(value ?? "")
    ? (value as TransactionTypeFilter)
    : "all";
}

export function parseTransactionTypeSort(
  value: string | undefined,
): TransactionSort {
  if (
    value === "amount_desc" ||
    value === "amount_asc" ||
    value === "date_asc" ||
    value === "date_desc"
  ) {
    return value;
  }

  return "date_desc";
}

export type TransactionDetail = TransactionSemantics & {
  id: string;
  amount: number;
  merchant: string | null;
  note: string | null;
  name: string | null;

  postedDate: string;
  postedDatetime: string | null;
  authorizedDate: string | null;

  paymentChannel: string | null;

  category: {
    id: string;
    name: string | null;
    kind: "income" | "expense" | null;
  } | null;

  institutionName: string | null;

  account: {
    name: string | null;
    type: string;
    mask: string | null;
    currency: string | null;
  } | null;
};

export type CategoryType = {
  id: string;
  name: string;
  kind: "income" | "expense";
};

/** The reporting kind a list filter selects, or null for non-kind filters. */
export function kindForFilter(
  type: TransactionTypeFilter,
): "income" | "expense" | "refund" | "transfer" | "unknown" | null {
  switch (type) {
    case "income":
    case "expense":
    case "refund":
    case "transfer":
      return type;
    case "unclassified":
      return "unknown";
    default:
      return null;
  }
}
