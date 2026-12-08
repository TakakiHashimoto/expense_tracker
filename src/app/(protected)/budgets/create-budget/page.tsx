import { getCategories } from "@/features/budgets/actions";
import BudgetCreatePageClient from "@/features/budgets/pages/BudgetCreatePageClient";
import { parseReportingCurrency } from "@/lib/money/currency";
import {
  getBudgetMonthOptions,
  getReportingToday,
  monthStartDate,
  parseYearMonth,
} from "@/lib/reportingCalendar";

async function page({
  searchParams,
}: {
  searchParams: Promise<{
    month?: string | string[];
    currency?: string | string[];
  }>;
}) {
  const params = await searchParams;
  const categData = await getCategories();
  if (!categData.ok) {
    return (
      <div>
        <p>Failed to fetch categories</p>
      </div>
    );
  }

  // Month choices come from the reporting calendar (America/Vancouver), with
  // an explicit year: in December 2026 they include January 2027.
  const { currentMonth } = getReportingToday();
  const monthOptions = getBudgetMonthOptions(currentMonth);
  const requested = parseYearMonth(params.month);
  const requestedValue = requested ? monthStartDate(requested) : null;
  const defaultMonth =
    requestedValue && monthOptions.some((o) => o.value === requestedValue)
      ? requestedValue
      : monthStartDate(currentMonth);

  return (
    <BudgetCreatePageClient
      categories={categData.categories}
      monthOptions={monthOptions}
      defaultMonth={defaultMonth}
      defaultCurrency={parseReportingCurrency(params.currency)}
    />
  );
}

export default page;
