import { type DashboardData } from "../type";
import DashboardStats from "../components/DashboardStats";
import { formatMoney } from "@/lib/money/format";
import Link from "next/link";
import RecentTransactions from "../components/RecentTransactions";
import SpendingByCategory from "../components/SpendingByCategory";
import ConnectedAccounts from "../components/ConnectedAccounts";
import DashboardHeader from "../components/DashboarHeader";
import ReportingCurrencySwitcher from "@/features/reporting/components/ReportingCurrencySwitcher";
import FinancialDisclosures from "@/features/reporting/components/FinancialDisclosures";

type Props = { initialValue: DashboardData };

export default function DashboardClient({ initialValue }: Props) {
  if (!initialValue.ok) {
    return (
      <div className="space-y-5 flex flex-col items-center">
        <p className="text-tertiary text-3xl">
          Error Occurred while fetching your data
        </p>
        <Link href="/dashboard" className="">
          Try again
        </Link>
      </div>
    );
  }

  if (!initialValue.hasPlaidItems) {
    return (
      <div className="flex flex-col items-center justify-center mt-10 gap-3">
        <p className="text-2xl">You don&apos;t have your bank connected</p>
        <Link
          href="/connect-bank"
          className="w-fit bg-linear-to-r from-primary to-primary-container text-on-primary px-10 py-5 rounded-xl font-bold text-lg active:scale-95 transition-transform shadow-[0_0_20px_rgba(78,222,163,0.15)] flex items-center gap-3"
        >
          Connect your bank here
        </Link>
      </div>
    );
  }

  const institutionNames: Record<string, string> = {};
  for (const account of initialValue.accounts) {
    if (account.plaidItemId && account.institutionName) {
      institutionNames[account.plaidItemId] = account.institutionName;
    }
  }

  const { currency, monthReport, todayReport } = initialValue;
  const month = monthReport.summary;
  const today = todayReport.summary;
  const reviewHref = `/transactions?month=${initialValue.month}&type=unclassified&currency=${currency}`;

  return (
    <div className="flex gap-2">
      <div className="flex w-full min-w-0 flex-col pt-20 px-4 pb-6 max-w-7xl mx-auto space-y-10 lg:pt-15 lg:pl-80 lg:pr-10">
        <DashboardHeader institutionNames={institutionNames} />
        <ReportingCurrencySwitcher currency={currency} />
        <section className="grid grid-cols-1 md:grid-cols-4 gap-6">
          <DashboardStats
            title="THIS MONTH NET SPENDING"
            value={formatMoney(month.netSpending, currency)}
            type="monthly-spending"
            note={month.netSpending < 0 ? "Refunds exceed spending" : null}
          />
          <DashboardStats
            title="TODAY NET SPENDING"
            value={formatMoney(today.netSpending, currency)}
            type="today-total"
            note={today.netSpending < 0 ? "Refunds exceed spending" : null}
          />
          <DashboardStats
            title="MONTHLY INCOME"
            value={formatMoney(month.income, currency)}
            type="monthly-income"
          />
          <DashboardStats
            title="INCOME − SPENDING"
            value={formatMoney(month.incomeMinusSpending, currency, { signDisplay: "exceptZero" })}
            type="income-minus-spending"
          />
        </section>
        <FinancialDisclosures
          report={monthReport}
          timeZone={initialValue.timeZone}
          reviewHref={reviewHref}
        />

        <section className="mb-4">
          <ConnectedAccounts accounts={initialValue.accounts} />
        </section>

        {/* Recent transactions */}
        <section className="grid grid-cols-1 xl:grid-cols-3 gap-6">
          <div className="xl:col-span-2">
            <RecentTransactions
              transactions={initialValue.recentTransactions}
            />
          </div>

          <SpendingByCategory
            categories={monthReport.categories}
            currency={currency}
          />
        </section>
      </div>
    </div>
  );
}
