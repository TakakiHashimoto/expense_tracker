"use server";

import { grabUser } from "@/lib/getUser";
import { createClient } from "@/lib/supabase/server";
import { BudgetAnalysisReturn, CategoryReturnType } from "./types";
import { isMonthStartDate } from "@/lib/reportingCalendar";
import {
  parseReportingCurrency,
  requireReportingCurrency,
} from "@/lib/money/currency";
import { fetchBudgetReport } from "@/features/reporting/server";
import { validateBudgetAmount } from "./domain/budgetInput";

/**
 * @params categoryId, amount, month (YYYY-MM-01), currency (CAD | USD | JPY)
 */
export async function addBudget({
  categoryId,
  amount,
  month,
  currency,
}: {
  categoryId: string;
  amount: number;
  month: string;
  currency: string;
}) {
  const supabase = await createClient();
  const user = await grabUser(supabase);

  if (!categoryId) {
    return { ok: false, error: "Category is required" };
  }

  const budgetCurrency = requireReportingCurrency(currency);
  if (!budgetCurrency) {
    return { ok: false, error: "Unsupported budget currency" };
  }

  const validAmount = validateBudgetAmount(amount, budgetCurrency);
  if (!validAmount.ok) {
    return validAmount;
  }

  // validate month: an explicit year and month, e.g. "2027-01-01"
  if (!isMonthStartDate(month)) {
    return { ok: false, error: "Invalid month format" };
  }

  // check if category exists
  const { data: categoryData, error: categoryError } = await supabase
    .from("categories")
    .select("id, name, kind")
    .eq("user_id", user.id)
    .eq("id", categoryId)
    .eq("kind", "expense")
    .single();

  if (!categoryData || categoryError) {
    console.error(categoryError);
    throw new Error("Failed to fetch category");
  }

  // add budget to database
  const { error: budgetError } = await supabase.from("budgets").insert({
    user_id: user.id,
    category_id: categoryData.id,
    month,
    amount: validAmount.amount,
    currency: budgetCurrency,
  });

  if (budgetError) {
    if (budgetError.code === "23505") {
      return {
        ok: false,
        error: `A ${budgetCurrency} budget for this category already exists for this month`,
      };
    }
    throw new Error("Failed to add budget");
  }

  return { ok: true };
}

export async function getCategories(): Promise<CategoryReturnType> {
  const supabase = await createClient();
  const user = await grabUser(supabase);

  const { data: categoryData, error: categoryError } = await supabase
    .from("categories")
    .select("id, name")
    .eq("user_id", user.id)
    .eq("kind", "expense");

  if (!categoryData || categoryError) {
    console.error(categoryError);
    return { ok: false, error: "Failed to fetch categories" };
  }

  return { ok: true, categories: categoryData };
}

/**
 * Budgets of one month in one currency. Spent, remaining, percentage and the
 * over-budget flag are computed in PostgreSQL NUMERIC (get_budget_report),
 * over the complete transaction set, never in JavaScript floating point.
 */
export async function getBudgets(
  month: string,
  requestedCurrency?: unknown,
): Promise<BudgetAnalysisReturn> {
  const supabase = await createClient();
  await grabUser(supabase);
  const currency = parseReportingCurrency(requestedCurrency);

  if (!isMonthStartDate(month)) {
    return { ok: false, error: "Invalid month" };
  }

  const report = await fetchBudgetReport(supabase, month, currency);

  for (const budget of report.budgets) {
    if (budget.categoryKind !== "expense") {
      throw new Error(`Budget ${budget.id} references a non-expense category`);
    }
  }

  return {
    ok: true,
    currency: report.currency,
    data: report.budgets,
    otherCurrencyBudgets: report.otherCurrencyBudgets,
  };
}

export async function updateBudget({
  budgetId,
  amount,
}: {
  budgetId: string;
  amount: number;
}) {
  const supabase = await createClient();
  const user = await grabUser(supabase);

  // The budget's own currency decides the allowed precision.
  const { data: budget, error: budgetError } = await supabase
    .from("budgets")
    .select("id, currency")
    .eq("id", budgetId)
    .eq("user_id", user.id)
    .maybeSingle();

  if (budgetError) {
    throw new Error("Failed to update amount for this budget");
  }
  if (!budget) {
    return { ok: false, error: "Budget not found" };
  }

  const currency = requireReportingCurrency(budget.currency);
  if (!currency) {
    return { ok: false, error: "Unsupported budget currency" };
  }

  const validAmount = validateBudgetAmount(amount, currency);
  if (!validAmount.ok) {
    return validAmount;
  }

  const { data: updatedBudget, error: updateError } = await supabase
    .from("budgets")
    .update({ amount: validAmount.amount })
    .eq("id", budgetId)
    .eq("user_id", user.id)
    .select("id")
    .maybeSingle();

  if (updateError) {
    throw new Error("Failed to update amount for this budget");
  }

  if (!updatedBudget) {
    return { ok: false, error: "Budget not found" };
  }
  return { ok: true };
}

export async function deleteBudget({ budgetId }: { budgetId: string }) {
  const supabase = await createClient();
  const user = await grabUser(supabase);

  const { data: deletedBudget, error: deleteError } = await supabase
    .from("budgets")
    .delete()
    .eq("id", budgetId)
    .eq("user_id", user.id)
    .select("id")
    .maybeSingle();

  if (deleteError) {
    throw new Error("Failed to delete budget");
  }

  if (!deletedBudget) {
    return { ok: false, error: "Budget not found" };
  }

  return { ok: true };
}
