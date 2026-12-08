import type { FinancialReport } from "@/features/reporting/financialReport";
import type { TransactionSemantics } from "@/features/transactions/domain/transactionSemantics";
import type { ReportingCurrency } from "@/lib/money/currency";

export type RecentTransaction = TransactionSemantics & {
  id: string;
  name: string;
  amount: number;
  postedDate: string;
  categoryName: string | null;
};

export type DashboardAccount = {
  id: string;
  name: string;
  type: string | null;
  subtype: string | null;
  mask: string | null;
  institutionName: string | null;
  /** plaid_items.id; used to label per-bank Sync All results. */
  plaidItemId: string | null;
  isActive: boolean;
};

export type DashboardData =
  | { ok: true; hasPlaidItems: false }
  | {
      ok: true;
      hasPlaidItems: true;
      currency: ReportingCurrency;
      timeZone: string;
      /** YYYY-MM of the reporting month. */
      month: string;
      todayDate: string;
      /** Month-to-date report (posted_date in the current reporting month). */
      monthReport: FinancialReport;
      /** Report for the current reporting day only. */
      todayReport: FinancialReport;
      recentTransactions: RecentTransaction[];
      accounts: DashboardAccount[];
    }
  | { ok: false; error: string };
