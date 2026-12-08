import { formatMoney } from "@/lib/money/format";
import { addMonths, formatMonthLabel } from "@/lib/reportingCalendar";
import ReportingCurrencySwitcher from "@/features/reporting/components/ReportingCurrencySwitcher";
import FinancialDisclosures from "@/features/reporting/components/FinancialDisclosures";
import {
  TransactionFilters,
  TransactionItem,
  TransactionsPageData,
} from "../types";
import TransactionStats from "../components/TransactionStats";
import TransactionByDate from "../components/TransactionByDate";
import Search from "../components/Search";
import TransactionTypeFilter from "../components/TransactionTypeFilter";
import TransactionSort from "../components/TransactionSort";
import Link from "next/link";
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  CircleChevronLeft,
  CircleChevronRight,
} from "lucide-react";

type Props = {
  transactions: TransactionsPageData;
  filters: TransactionFilters;
  month: string;
  q: string;
};

const dateMonthMap: Record<string, string> = {
  "01": "Jan",
  "02": "Feb",
  "03": "Mar",
  "04": "Apr",
  "05": "May",
  "06": "Jun",
  "07": "Jul",
  "08": "Aug",
  "09": "Sep",
  "10": "Oct",
  "11": "Nov",
  "12": "Dec",
};

function convertDate(postedDate: string) {
  const [, monthNum, day] = postedDate.split("-");
  const month = dateMonthMap[monthNum] ?? monthNum; // May
  return `${month}, ${day}`;
}

function TransactionPageClient({ transactions, filters, month, q }: Props) {
  if (!transactions.ok) {
    return (
      <div className="pt-32 pb-20 px-10 max-w-7xl mx-auto">
        <h1 className="text-4xl font-black tracking-tight text-on-surface">
          Transactions
        </h1>
        <p className="mt-4 text-tertiary">{transactions.error}</p>
      </div>
    );
  }

  const reportingCurrency = transactions.currency;

  function buildMonthHref(targetMonth: string) {
    const params = new URLSearchParams();

    params.set("month", targetMonth);
    params.set("currency", reportingCurrency);

    if (filters.type !== "all") {
      params.set("type", filters.type);
    }

    if (filters.sort !== "date_desc") {
      params.set("sort", filters.sort);
    }

    if (q) {
      params.set("q", q);
    }

    // EX) month=2026-09&type=expense&sort=amount_desc&q=coffee
    return `/transactions?${params.toString()}`;
  }

  function buildPageHref(targetPage: number) {
    const params = new URLSearchParams();

    params.set("month", month);
    params.set("currency", reportingCurrency);

    if (filters.type !== "all") {
      params.set("type", filters.type);
    }

    if (filters.sort !== "date_desc") {
      params.set("sort", filters.sort);
    }

    if (q) {
      params.set("q", q);
    }

    params.set("page", String(targetPage));

    return `/transactions?${params.toString()}`;
  }

  const transactionData = transactions.transactions;

  const dateMap = new Map<string, TransactionItem[]>();

  for (const transaction of transactionData) {
    const postedDate = transaction.postedDate;

    const currentGroup = dateMap.get(postedDate) ?? [];
    currentGroup.push(transaction);

    dateMap.set(postedDate, currentGroup);
  }

  const { report, currency } = transactions;
  const summary = report.summary;
  const transactionStatsMap = [
    {
      title: "Income",
      amount: formatMoney(summary.income, currency),
      tone: "income" as const,
    },
    {
      title: "Net Spending",
      amount: formatMoney(summary.netSpending, currency),
      tone: "spending" as const,
      note:
        summary.refunds > 0
          ? `${formatMoney(summary.grossExpense, currency)} spent − ${formatMoney(summary.refunds, currency)} refunds`
          : null,
    },
    {
      title: "Income − Spending",
      amount: formatMoney(summary.incomeMinusSpending, currency, {
        signDisplay: "exceptZero",
      }),
      tone: "neutral" as const,
      note: `Net cash movement incl. transfers & unclassified: ${formatMoney(summary.netCashFlow, currency, { signDisplay: "exceptZero" })}`,
    },
  ];

  const prevMonth = addMonths(month, -1);
  const nextMonth = addMonths(month, 1);
  const formattedDate = formatMonthLabel(month);

  const hasActiveFilter = q !== "" || filters.type !== "all";
  const { page, totalPages } = transactions.pagination;

  const hasPrevious = page > 1;
  const hasNext = page < totalPages;

  return (
    <div className="pt-20 px-4 pb-20 max-w-7xl mx-auto space-y-10 lg:pt-15 lg:pl-80 lg:pr-10">
      <section>
        <h1 className="text-4xl font-black tracking-tight text-on-surface">
          Transactions
        </h1>
        <p className="text-on-surface-variant mt-2 text-lg">
          Review your income, spending, and transactions for{" "}
          <span className="text-on-surface font-bold text-2xl">
            {formattedDate}
          </span>
        </p>
      </section>

      <ReportingCurrencySwitcher currency={currency} />
      <section className="grid grid-cols-1 md:grid-cols-3 gap-6">
        {transactionStatsMap.map((item) => (
          <TransactionStats
            key={item.title}
            title={item.title}
            amount={item.amount}
            tone={item.tone}
            note={item.note}
          />
        ))}
      </section>
      <FinancialDisclosures
        report={report}
        timeZone={transactions.timeZone}
        reviewHref={`/transactions?month=${month}&type=unclassified&currency=${currency}`}
      />
      <section className="flex flex-col gap-6 items-center justify-between">
        <div className="flex lg:flex-row flex-col justify-between items-center w-full gap-3">
          <div className="flex items-center gap-1 bg-surface-container-low border border-white/10 rounded-xl p-1.5 shadow-sm w-full justify-center">
            <Link
              href={buildMonthHref(prevMonth)}
              className="w-9 h-9 rounded-lg flex items-center justify-center text-slate-muted hover:text-on-surface hover:bg-surface-container-high transition-colors"
              aria-label="Previous Month"
            >
              <CircleChevronLeft className="material-symbols-outlined text-[20px]" />
            </Link>
            <Link
              href={buildMonthHref(month)}
              className="flex items-center gap-2 px-3"
            >
              <Calendar className="material-symbols-outlined text-primary text-[18px]" />
              <span className="font-label-bold text-label-bold text-on-surface tracking-wide uppercase">
                {formattedDate}
              </span>
            </Link>
            <Link
              href={buildMonthHref(nextMonth)}
              className="w-9 h-9 rounded-lg flex items-center justify-center text-slate-muted hover:text-on-surface hover:bg-surface-container-high transition-colors"
              aria-label="Next Month"
            >
              <CircleChevronRight className="material-symbols-outlined text-[20px]" />
            </Link>
          </div>
          <Search placeholder="Search..." />
        </div>
        <div className="flex w-full flex-col gap-2 lg:w-auto lg:flex-row lg:items-center lg:justify-center">
          <TransactionSort sort={filters.sort} />
          <TransactionTypeFilter filterType={filters.type} />
        </div>
      </section>
      {transactionData.length === 0 ? (
        <section className="rounded-2xl bg-surface-container-low p-8">
          <p className="text-on-surface-variant">
            {hasActiveFilter
              ? "No transactions match"
              : "No transactions found for this month"}
          </p>
        </section>
      ) : (
        <section className="space-y-4">
          {Array.from(dateMap.entries()).map(
            ([key, value]) =>
              value.length > 0 && (
                <TransactionByDate
                  key={key}
                  convertedDate={convertDate(key)}
                  transactions={value}
                />
              ),
          )}
        </section>
      )}

      {totalPages > 1 && (
        <footer className="pt-8 pb-16 flex flex-col md:flex-row items-center justify-between gap-4 border-t border-outline-variant/10">
          <p className="text-sm text-on-surface-variant">
            Page <span className="font-semibold text-on-surface">{page}</span>{" "}
            of{" "}
            <span className="font-semibold text-on-surface">{totalPages}</span>
          </p>

          <div className="flex items-center gap-2">
            {/* Previous */}
            {hasPrevious ? (
              <Link
                href={buildPageHref(page - 1)}
                className="flex items-center justify-center h-9 px-3 rounded-lg text-sm font-medium text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors "
              >
                <ChevronLeft className="material-symbols-outlined text-base" />
                <span className="hidden md:inline ml-1">Previous</span>
              </Link>
            ) : (
              <button
                className="flex items-center justify-center h-9 px-3 rounded-lg text-sm font-medium text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                disabled={!hasPrevious}
              >
                <ChevronLeft className="material-symbols-outlined text-base" />
                Previous
              </button>
            )}

            {hasNext ? (
              <Link
                href={buildPageHref(page + 1)}
                className="flex items-center justify-center h-9 px-3 rounded-lg text-sm font-medium text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors"
              >
                <span className="hidden md:inline ml-1">Next</span>
                <ChevronRight className="material-symbols-outlined text-base" />
              </Link>
            ) : (
              <button
                className="flex items-center justify-center h-9 px-3 rounded-lg text-sm font-medium text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                disabled={!hasNext}
              >
                Next
              </button>
            )}

            {/* Next */}
          </div>
        </footer>
      )}
      {/* <footer className="pt-8 pb-16 flex flex-col md:flex-row items-center justify-between gap-4 border-t border-outline-variant/10">
        <div className="text-sm text-on-surface-variant">
          <p className="">
            Showing{" "}
            <span className="font-semibold text-on-surface">
              {transactions.pagination.page}
            </span>{" "}
            of{" "}
            <span className="font-semibold text-on-surface">
              {transactions.pagination.totalPages}
            </span>{" "}
            pages
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Link
            href={""}
            className="flex items-center justify-center h-9 px-3 rounded-lg text-sm font-medium text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50 disabled:pointer-events-none"
          >
            <ChevronLeft className="material-symbols-outlined text-base" />
            <span className="hidden md:inline ml-1">Previous</span>
          </Link>
          <Link
            href={""}
            className="h-9 w-9 rounded-lg text-sm font-bold bg-primary text-on-primary shadow-sm flex items-center justify-center transition-transform active:scale-95"
          >
            1
          </Link>
          <button className="h-9 w-9 rounded-lg text-sm font-medium text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high flex items-center justify-center transition-colors">
            2
          </button>
          <button className="h-9 w-9 rounded-lg text-sm font-medium text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high flex items-center justify-center transition-colors">
            3
          </button>
          <span className="h-9 w-8 flex items-center justify-center text-xs font-bold text-on-surface-variant/50">
            •••
          </span>
          <button className="h-9 w-9 rounded-lg text-sm font-medium text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high flex items-center justify-center transition-colors">
            12
          </button>
          <button className="flex items-center justify-center h-9 px-3 rounded-lg text-sm font-medium text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors">
            <span className="hidden md:inline mr-1">Next</span>
            <span className="material-symbols-outlined text-base">
              chevron_right
            </span>
          </button>
        </div>
      </footer> */}
    </div>
  );
}

export default TransactionPageClient;
