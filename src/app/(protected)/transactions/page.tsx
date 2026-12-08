import { getTransactionPageData } from "@/features/transactions/actions";
import TransactionPageClient from "@/features/transactions/pages/TransactionPage";
import {
  parseTransactionTypeFilter,
  parseTransactionTypeSort,
} from "@/features/transactions/types";
import { parseReportingCurrency } from "@/lib/money/currency";
import {
  getReportingToday,
  monthStartDate,
  parseYearMonth,
} from "@/lib/reportingCalendar";
import { redirect } from "next/navigation";

type Props = {
  searchParams: Promise<{
    type?: string;
    q?: string;
    sort?: string;
    month?: string | string[];
    page?: string;
    currency?: string | string[];
  }>;
};

async function TransactionPage({ searchParams }: Props) {
  // This is how Nexjs catches the params
  const params = await searchParams;
  const filters = {
    type: parseTransactionTypeFilter(params.type),
    sort: parseTransactionTypeSort(params.sort),
  };
  const currency = parseReportingCurrency(params.currency);

  const normalizedQuery = params.q?.trim().toLowerCase() || "";

  const selectedMonth = parseYearMonth(params.month);

  // An absent or invalid month opens the current reporting month.
  if (!selectedMonth) {
    const { currentMonth } = getReportingToday();
    redirect(`/transactions?month=${currentMonth}&currency=${currency}`);
  }

  const transactions = await getTransactionPageData({
    filters,
    q: normalizedQuery,
    month: monthStartDate(selectedMonth),
    page: params.page,
    currency,
  });

  if (
    !transactions.ok &&
    "code" in transactions &&
    transactions.code === "PAGE_OUT_OF_RANGE"
  ) {
    const redirectParams = new URLSearchParams();

    redirectParams.set("month", selectedMonth);
    redirectParams.set("currency", currency);

    if (filters.type !== "all") {
      redirectParams.set("type", filters.type);
    }

    if (filters.sort !== "date_desc") {
      redirectParams.set("sort", filters.sort);
    }

    if (normalizedQuery) {
      redirectParams.set("q", normalizedQuery);
    }

    redirect(`/transactions?${redirectParams.toString()}`);
  }

  return (
    <TransactionPageClient
      transactions={transactions}
      filters={filters}
      month={selectedMonth}
      q={normalizedQuery}
    />
  );
}

export default TransactionPage;
