import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import type { ReportingCurrency } from "@/lib/money/currency";
import type { Database } from "@/types/database.types";
import {
  type BudgetReport,
  type FinancialReport,
  parseBudgetReport,
  parseFinancialReport,
} from "./financialReport";

/**
 * Authoritative report for [startDate, endDate) in one reporting currency.
 * Runs as the signed-in user (RLS client): the SQL function is SECURITY
 * INVOKER and filters by auth.uid().
 */
export async function fetchFinancialReport(
  supabase: SupabaseClient<Database>,
  range: { startDate: string; endDate: string },
  currency: ReportingCurrency,
): Promise<FinancialReport> {
  const { data, error } = await supabase.rpc("get_financial_report", {
    p_start: range.startDate,
    p_end: range.endDate,
    p_currency: currency,
  });

  if (error) {
    console.error("get_financial_report failed", error);
    throw new Error("Failed to load the financial report");
  }

  return parseFinancialReport(data);
}

export async function fetchBudgetReport(
  supabase: SupabaseClient<Database>,
  monthStart: string,
  currency: ReportingCurrency,
): Promise<BudgetReport> {
  const { data, error } = await supabase.rpc("get_budget_report", {
    p_month: monthStart,
    p_currency: currency,
  });

  if (error) {
    console.error("get_budget_report failed", error);
    throw new Error("Failed to load the budget report");
  }

  return parseBudgetReport(data);
}
