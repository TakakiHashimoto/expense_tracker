import { type DashboardData } from "../type";
import DashboardStats from "../components/DashboardStats";
import { formatValue } from "@/lib/formatValue";
import Link from "next/link";
import RecentTransactions from "../components/RecentTransactions";
import SpendingByCategory from "../components/SpendingByCategory";
import ConnectedAccounts from "../components/ConnectedAccounts";
import DashboardHeader from "../components/DashboarHeader";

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

  return (
    <div className="flex gap-2">
      <div className="flex w-full min-w-0 flex-col pt-20 px-4 pb-6 max-w-7xl mx-auto space-y-10 lg:pt-15 lg:pl-80 lg:pr-10">
        <DashboardHeader institutionNames={institutionNames} />
        <section className="grid grid-cols-1 md:grid-cols-4 gap-6 mb-10">
          <DashboardStats
            title="THIS MONTH SPENDING"
            value={formatValue(initialValue.stats.monthlySpending, "money")}
            type="monthly-spending"
          />
          <DashboardStats
            title="TODAY"
            value={formatValue(initialValue.stats.todayTotal, "money")}
            type="today-total"
          />
          <DashboardStats
            title="MONTHLY INCOME"
            value={formatValue(initialValue.stats.monthlyIncome, "money")}
            type="monthly-income"
          />
          <DashboardStats
            title="RECENT ACTIVITIES"
            value={formatValue(initialValue.stats.recentActivities, "count")}
            type="recent-activities"
          />
        </section>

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
            spendingByCategory={initialValue.spendingByCategory}
          />
        </section>
      </div>
    </div>
  );
}
