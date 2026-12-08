import type { BudgetUsage } from "@/features/reporting/financialReport";
import type { ReportingCurrency } from "@/lib/money/currency";

export type Categories = { id: string; name: string };

export type CategoryReturnType =
  | { ok: true; categories: Categories[] }
  | { ok: false; error: string };

/** One budget with its exact SQL usage figures. */
export type BudgetAnalysis = BudgetUsage;

export type BudgetAnalysisReturn =
  | { ok: false; error: string }
  | {
      ok: true;
      currency: ReportingCurrency;
      data: BudgetAnalysis[];
      otherCurrencyBudgets: { currency: string; count: number }[];
    };
