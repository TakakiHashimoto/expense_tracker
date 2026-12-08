import { getBudgets } from "@/features/budgets/actions";
import BudgetDisplayPageClient from "@/features/budgets/pages/BudgetDisplayPageClient";
import { parseReportingCurrency } from "@/lib/money/currency";
import {
  REPORTING_TIME_ZONE,
  getReportingToday,
  monthStartDate,
  parseYearMonth,
} from "@/lib/reportingCalendar";
import { redirect } from "next/navigation";

async function page({
  searchParams,
}: {
  searchParams: Promise<{
    month?: string | string[];
    currency?: string | string[];
  }>;
}) {
  // get month from params and pass it to getBudgets(month)
  const params = await searchParams;
  const currency = parseReportingCurrency(params.currency);
  const selectedMonth = parseYearMonth(params.month);

  // An absent or invalid month opens the current reporting month.
  if (!selectedMonth) {
    const { currentMonth } = getReportingToday();
    redirect(`/budgets?month=${currentMonth}&currency=${currency}`);
  }

  const res = await getBudgets(monthStartDate(selectedMonth), currency);
  if (!res.ok) {
    return (
      <div>
        <p>{res.error}</p>
      </div>
    );
  }

  return (
    <BudgetDisplayPageClient
      budgets={res.data}
      month={selectedMonth}
      currency={res.currency}
      otherCurrencyBudgets={res.otherCurrencyBudgets}
      timeZone={REPORTING_TIME_ZONE}
    />
  );
}

export default page;
