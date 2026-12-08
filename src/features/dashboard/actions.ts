"use server";

import { createClient } from "@/lib/supabase/server";
import { type SupabaseClient, type User } from "@supabase/supabase-js";
import type { Database } from "@/types/database.types";
import {
  type DashboardData,
  type DashboardAccount,
  type RecentTransaction,
} from "./type";
import { getReportingToday } from "@/lib/reportingCalendar";
import { grabUser } from "@/lib/getUser";
import { parseReportingCurrency } from "@/lib/money/currency";
import { fetchFinancialReport } from "@/features/reporting/server";
import {
  TRANSACTION_SEMANTIC_COLUMNS,
  parseTransactionSemantics,
} from "@/features/transactions/domain/transactionSemantics";

type Client = SupabaseClient<Database>;

// The latest 20 transactions in every currency; each is displayed in its own
// currency. This is a list, not an aggregate: no money is summed here.
async function getRecentTransactions(
  user: User,
  supabase: Client,
): Promise<RecentTransaction[]> {
  const { data, error } = await supabase
    .from("transactions")
    .select(
      `id, posted_date, amount, merchant, name, ${TRANSACTION_SEMANTIC_COLUMNS}, category:categories(name)`,
    )
    .eq("user_id", user.id)
    .eq("is_removed", false)
    .order("posted_date", { ascending: false })
    .order("id", { ascending: false })
    .limit(20);

  if (error) {
    throw new Error("Failed to fetch recent transactions");
  }

  return (data ?? []).map((row) => ({
    id: row.id,
    name: row.merchant ?? row.name ?? "Unknown Merchant",
    amount: Number(row.amount),
    postedDate: row.posted_date,
    categoryName: row.category?.name ?? null,
    ...parseTransactionSemantics(row, row.id),
  }));
}

async function getDashboardAccounts(
  user: User,
  supabase: Client,
): Promise<DashboardAccount[]> {
  const { data: accountsData, error: accountsError } = await supabase
    .from("accounts")
    .select(
      "id, name, type, subtype, is_active, mask, plaid_item:plaid_items!accounts_user_id_plaid_item_id_fkey (id,institution_name)",
    )
    .eq("user_id", user.id)
    .order("created_at", { ascending: false });

  if (accountsError) {
    console.error("getDashboardAccounts failed:", accountsError);
    throw new Error("Failed to fetch accounts");
  }

  return (accountsData ?? []).map((account) => ({
    id: account.id,
    name: account.name ?? "Unknown account",
    type: account.type,
    subtype: account.subtype,
    mask: account.mask,
    isActive: account.is_active,
    institutionName: account.plaid_item?.institution_name ?? null,
    plaidItemId: account.plaid_item?.id ?? null,
  }));
}

export async function getDashboardData(
  requestedCurrency?: unknown,
): Promise<DashboardData> {
  // Server Actions receive untrusted arguments: validate at runtime.
  const currency = parseReportingCurrency(requestedCurrency);
  const supabase = await createClient();
  const user = await grabUser(supabase);

  const { count, error: plaidItemsError } = await supabase
    .from("plaid_items")
    .select("id", { count: "exact", head: true })
    .eq("user_id", user.id);

  if (plaidItemsError) {
    return { ok: false, error: plaidItemsError.message };
  }

  if ((count ?? 0) === 0) {
    return { ok: true, hasPlaidItems: false };
  }

  // One reporting clock (America/Vancouver) for "this month" and "today".
  const today = getReportingToday();

  const [monthReport, todayReport, recentTransactions, accounts] =
    await Promise.all([
      fetchFinancialReport(
        supabase,
        { startDate: today.monthStartDate, endDate: today.nextMonthStartDate },
        currency,
      ),
      fetchFinancialReport(
        supabase,
        { startDate: today.todayDate, endDate: today.tomorrowDate },
        currency,
      ),
      getRecentTransactions(user, supabase),
      getDashboardAccounts(user, supabase),
    ]);

  return {
    ok: true,
    hasPlaidItems: true,
    currency,
    timeZone: today.timeZone,
    month: today.currentMonth,
    todayDate: today.todayDate,
    monthReport,
    todayReport,
    recentTransactions,
    accounts,
  };
}
