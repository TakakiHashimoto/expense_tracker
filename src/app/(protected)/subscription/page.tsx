import { notFound } from "next/navigation";
import { SubscriptionDashboard } from "@/features/subscriptions/components/SubscriptionDashboard";
import { getDetectedSubscriptions } from "@/features/subscriptions/server/getDetectedSubscriptions";
import {
  addMonths,
  getReportingToday,
  monthStartDate,
} from "@/lib/reportingCalendar";

export default async function SubscriptionsPage() {
  if (process.env.NODE_ENV !== "development") {
    notFound();
  }

  // First day of the month six months before the current reporting month.
  const fromDate = monthStartDate(
    addMonths(getReportingToday().currentMonth, -6),
  );

  const candidates = await getDetectedSubscriptions(fromDate);

  return <SubscriptionDashboard candidates={candidates} />;
}
