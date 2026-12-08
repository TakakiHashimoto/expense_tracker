import type { CategorySpending } from "@/features/reporting/financialReport";
import type { ReportingCurrency } from "@/lib/money/currency";
import { formatMoney } from "@/lib/money/format";

type Props = { item: CategorySpending; currency: ReportingCurrency };

function CategoryBreakdownItem({ item, currency }: Props) {
  const name =
    item.bucket === "uncategorized" ? "Uncategorized" : (item.categoryName ?? "Unknown");
  const share = item.shareOfGrossPercent ?? 0;
  // Presentation bound only; the stored figures are not changed.
  const barWidth = Math.min(Math.max(share, 0), 100);

  return (
    <div>
      <div className="flex justify-between items-center mb-2 gap-2">
        <span className="text-sm font-semibold text-slate-300">{name}</span>
        <span className="text-xs text-on-surface-variant text-right">
          {formatMoney(item.netSpending, currency)}
          {item.shareOfGrossPercent !== null && ` (${item.shareOfGrossPercent}%)`}
          {item.refunds > 0 &&
            ` · gross ${formatMoney(item.grossExpense, currency)} − refunds ${formatMoney(item.refunds, currency)}`}
        </span>
      </div>
      <div className="w-full h-2 bg-surface-container-high rounded-full overflow-hidden">
        <div
          className="h-full bg-secondary rounded-full"
          style={{ width: `${barWidth}%` }}
        ></div>
      </div>
    </div>
  );
}

export default CategoryBreakdownItem;
