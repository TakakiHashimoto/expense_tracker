import type { CategorySpending } from "@/features/reporting/financialReport";
import type { ReportingCurrency } from "@/lib/money/currency";
import { formatMoney } from "@/lib/money/format";
import CategoryBreakdownItem from "./CategoryBreakdownItem";

type Props = { categories: CategorySpending[]; currency: ReportingCurrency };

function SpendingByCategory({ categories, currency }: Props) {
  const spending = categories.filter((c) => c.bucket !== "unallocated_refund");
  const unallocated = categories.find((c) => c.bucket === "unallocated_refund");

  return (
    <div className="bg-surface-container-low rounded-3xl p-8">
      <h3 className="text-xl font-bold text-slate-100 mb-2">Category Breakdown</h3>
      <p className="text-xs text-on-surface-variant mb-6">
        Net spending per category in {currency}. Bars show each category&apos;s share
        of gross spending (before refunds).
      </p>
      {spending.length === 0 ? (
        <p className="text-sm text-on-surface-variant">
          No category spending found for this month.
        </p>
      ) : (
        <div className="space-y-6">
          {spending.map((item) => (
            <CategoryBreakdownItem
              key={item.categoryId ?? item.bucket}
              item={item}
              currency={currency}
            />
          ))}
        </div>
      )}
      {unallocated && unallocated.refunds > 0 && (
        <p className="mt-6 text-xs text-on-surface-variant">
          {unallocated.refundCount} refund{unallocated.refundCount === 1 ? "" : "s"} without an
          expense category reduce total spending by {formatMoney(unallocated.refunds, currency)}
          {" "}but no category. Assign a category on the transaction to allocate it.
        </p>
      )}
    </div>
  );
}

export default SpendingByCategory;
