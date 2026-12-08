import { getDashboardData } from "@/features/dashboard/actions";
import DashboardClient from "@/features/dashboard/pages/DashboardClient";
import { DashboardData } from "@/features/dashboard/type";
import { parseReportingCurrency } from "@/lib/money/currency";

type Props = { searchParams: Promise<{ currency?: string | string[] }> };

export default async function Dashboard({ searchParams }: Props) {
  const params = await searchParams;
  const data: DashboardData = await getDashboardData(
    parseReportingCurrency(params.currency),
  );

  return <DashboardClient initialValue={data} />;
}
