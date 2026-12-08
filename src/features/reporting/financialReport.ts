// Runtime-validated contracts for the authoritative SQL reports
// (public.get_financial_report and public.get_budget_report).
//
// All money values are computed in PostgreSQL NUMERIC. They are transported as
// JSON numbers and only DISPLAYED here; no financial decision is recomputed in
// JavaScript.

import {
  type ReportingCurrency,
  isReportingCurrency,
} from "@/lib/money/currency";

export type FinancialSummary = {
  income: number;
  grossExpense: number;
  refunds: number;
  /** grossExpense - refunds; negative when refunds exceed spending. */
  netSpending: number;
  incomeMinusSpending: number;
  incomeCount: number;
  expenseCount: number;
  refundCount: number;
  /** Pending rows included in income/expense/refund (provisional). */
  pendingCount: number;
  transferCount: number;
  transferInflow: number;
  transferOutflow: number;
  inferredTransferCount: number;
  inferredTransferInflow: number;
  inferredTransferOutflow: number;
  unclassifiedCount: number;
  unclassifiedInflow: number;
  unclassifiedOutflow: number;
  conflictCount: number;
  /** Raw sum of every in-scope amount, transfers and unknown included. */
  netCashFlow: number;
  inferredCurrencyCount: number;
  transactionCount: number;
};

export type OutOfScopeCurrency = { currency: string | null; count: number; unofficial: boolean };

export type CategoryBucket = "category" | "uncategorized" | "unallocated_refund";

export type CategorySpending = {
  categoryId: string | null;
  categoryName: string | null;
  bucket: CategoryBucket;
  grossExpense: number;
  refunds: number;
  netSpending: number;
  expenseCount: number;
  refundCount: number;
  /** Share of total gross spending (basis: positive gross amounts); null when none. */
  shareOfGrossPercent: number | null;
};

export type FinancialReport = {
  currency: ReportingCurrency;
  startDate: string;
  endDate: string;
  summary: FinancialSummary;
  outOfScope: OutOfScopeCurrency[];
  categories: CategorySpending[];
};

export type BudgetUsage = {
  id: string;
  month: string;
  currency: ReportingCurrency;
  amount: number;
  categoryId: string;
  categoryName: string;
  categoryKind: string;
  spent: number;
  grossExpense: number;
  refunds: number;
  /** amount - spent; negative when over budget. */
  remaining: number;
  /** floor(spent * 100 / amount), exact in SQL; may be < 0 or > 100. */
  percentUsed: number;
  isOverBudget: boolean;
  pendingCount: number;
  unclassifiedCount: number;
  unclassifiedOutflow: number;
};

export type BudgetReport = {
  month: string;
  currency: ReportingCurrency;
  budgets: BudgetUsage[];
  otherCurrencyBudgets: { currency: string; count: number }[];
};

export class ReportContractError extends Error {
  constructor(path: string) {
    super(`Financial report contract violation at ${path}`);
    this.name = "ReportContractError";
  }
}

type JsonObject = Record<string, unknown>;

function object(value: unknown, path: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ReportContractError(path);
  }
  return value as JsonObject;
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new ReportContractError(path);
  return value;
}

function money(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ReportContractError(path);
  }
  return value;
}

function count(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ReportContractError(path);
  }
  return value;
}

function integer(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new ReportContractError(path);
  }
  return value;
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string") throw new ReportContractError(path);
  return value;
}

function nullableText(value: unknown, path: string): string | null {
  return value === null ? null : text(value, path);
}

function date(value: unknown, path: string): string {
  const result = text(value, path);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result)) throw new ReportContractError(path);
  return result;
}

function reportingCurrency(value: unknown, path: string): ReportingCurrency {
  if (!isReportingCurrency(value)) throw new ReportContractError(path);
  return value;
}

export function parseFinancialReport(value: unknown): FinancialReport {
  const root = object(value, "report");
  const s = object(root.summary, "summary");
  const bucketValues: CategoryBucket[] = ["category", "uncategorized", "unallocated_refund"];

  return {
    currency: reportingCurrency(root.currency, "currency"),
    startDate: date(root.start_date, "start_date"),
    endDate: date(root.end_date, "end_date"),
    summary: {
      income: money(s.income, "summary.income"),
      grossExpense: money(s.gross_expense, "summary.gross_expense"),
      refunds: money(s.refunds, "summary.refunds"),
      netSpending: money(s.net_spending, "summary.net_spending"),
      incomeMinusSpending: money(s.income_minus_spending, "summary.income_minus_spending"),
      incomeCount: count(s.income_count, "summary.income_count"),
      expenseCount: count(s.expense_count, "summary.expense_count"),
      refundCount: count(s.refund_count, "summary.refund_count"),
      pendingCount: count(s.pending_count, "summary.pending_count"),
      transferCount: count(s.transfer_count, "summary.transfer_count"),
      transferInflow: money(s.transfer_inflow, "summary.transfer_inflow"),
      transferOutflow: money(s.transfer_outflow, "summary.transfer_outflow"),
      inferredTransferCount: count(s.inferred_transfer_count, "summary.inferred_transfer_count"),
      inferredTransferInflow: money(s.inferred_transfer_inflow, "summary.inferred_transfer_inflow"),
      inferredTransferOutflow: money(s.inferred_transfer_outflow, "summary.inferred_transfer_outflow"),
      unclassifiedCount: count(s.unclassified_count, "summary.unclassified_count"),
      unclassifiedInflow: money(s.unclassified_inflow, "summary.unclassified_inflow"),
      unclassifiedOutflow: money(s.unclassified_outflow, "summary.unclassified_outflow"),
      conflictCount: count(s.conflict_count, "summary.conflict_count"),
      netCashFlow: money(s.net_cash_flow, "summary.net_cash_flow"),
      inferredCurrencyCount: count(s.inferred_currency_count, "summary.inferred_currency_count"),
      transactionCount: count(s.transaction_count, "summary.transaction_count"),
    },
    outOfScope: array(root.out_of_scope, "out_of_scope").map((entry, i) => {
      const o = object(entry, `out_of_scope[${i}]`);
      return {
        unofficial: o.unofficial === true,
        currency: nullableText(o.currency, `out_of_scope[${i}].currency`),
        count: count(o.count, `out_of_scope[${i}].count`),
      };
    }),
    categories: array(root.categories, "categories").map((entry, i) => {
      const c = object(entry, `categories[${i}]`);
      const bucket = c.bucket;
      if (!bucketValues.includes(bucket as CategoryBucket)) {
        throw new ReportContractError(`categories[${i}].bucket`);
      }
      return {
        categoryId: nullableText(c.category_id, `categories[${i}].category_id`),
        categoryName: nullableText(c.category_name, `categories[${i}].category_name`),
        bucket: bucket as CategoryBucket,
        grossExpense: money(c.gross_expense, `categories[${i}].gross_expense`),
        refunds: money(c.refunds, `categories[${i}].refunds`),
        netSpending: money(c.net_spending, `categories[${i}].net_spending`),
        expenseCount: count(c.expense_count, `categories[${i}].expense_count`),
        refundCount: count(c.refund_count, `categories[${i}].refund_count`),
        shareOfGrossPercent:
          c.share_of_gross_percent === null
            ? null
            : money(c.share_of_gross_percent, `categories[${i}].share_of_gross_percent`),
      };
    }),
  };
}

export function parseBudgetReport(value: unknown): BudgetReport {
  const root = object(value, "budget_report");
  return {
    month: date(root.month, "month"),
    currency: reportingCurrency(root.currency, "currency"),
    budgets: array(root.budgets, "budgets").map((entry, i) => {
      const b = object(entry, `budgets[${i}]`);
      return {
        id: text(b.id, `budgets[${i}].id`),
        month: date(b.month, `budgets[${i}].month`),
        currency: reportingCurrency(b.currency, `budgets[${i}].currency`),
        amount: money(b.amount, `budgets[${i}].amount`),
        categoryId: text(b.category_id, `budgets[${i}].category_id`),
        categoryName: text(b.category_name, `budgets[${i}].category_name`),
        categoryKind: text(b.category_kind, `budgets[${i}].category_kind`),
        spent: money(b.spent, `budgets[${i}].spent`),
        grossExpense: money(b.gross_expense, `budgets[${i}].gross_expense`),
        refunds: money(b.refunds, `budgets[${i}].refunds`),
        remaining: money(b.remaining, `budgets[${i}].remaining`),
        percentUsed: integer(b.percent_used, `budgets[${i}].percent_used`),
        isOverBudget: (() => {
          if (typeof b.is_over_budget !== "boolean") {
            throw new ReportContractError(`budgets[${i}].is_over_budget`);
          }
          return b.is_over_budget;
        })(),
        pendingCount: count(b.pending_count, `budgets[${i}].pending_count`),
        unclassifiedCount: count(b.unclassified_count, `budgets[${i}].unclassified_count`),
        unclassifiedOutflow: money(b.unclassified_outflow, `budgets[${i}].unclassified_outflow`),
      };
    }),
    otherCurrencyBudgets: array(root.other_currency_budgets, "other_currency_budgets").map(
      (entry, i) => {
        const o = object(entry, `other_currency_budgets[${i}]`);
        return {
          currency: text(o.currency, `other_currency_budgets[${i}].currency`),
          count: count(o.count, `other_currency_budgets[${i}].count`),
        };
      },
    ),
  };
}
