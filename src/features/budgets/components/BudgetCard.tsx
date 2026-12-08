import { HeartPulse, SquarePen, Trash } from "lucide-react";
import { BudgetAnalysis } from "../types";
import { formatMoney } from "@/lib/money/format";

type Props = {
  budget: BudgetAnalysis;
  onEditClick: (budget: BudgetAnalysis) => void;
  onDeleteClick: (budget: BudgetAnalysis) => void;
};

function BudgetCard({ budget, onEditClick, onDeleteClick }: Props) {
  // Decisions come from SQL NUMERIC (is_over_budget = spent > amount).
  const status = budget.isOverBudget
    ? "Over Spending"
    : budget.percentUsed > 80
      ? "Warning"
      : "On Track";

  const budgeColor =
    status === "On Track"
      ? "text-primary bg-primary/10"
      : status === "Warning"
        ? "text-yellow-500 bg-yellow-500/10"
        : "text-tertiary bg-tertiary/10";

  // Progress bar is bounded to [0, 100] for display only; the reported
  // percentage and amounts are shown unmodified.
  const displayPercent = Math.min(Math.max(budget.percentUsed, 0), 100);
  const usageBar = `${displayPercent}%`;
  const { currency } = budget;

  return (
    <div className="glass-panel p-5 rounded-3xl emerald-glow transition-all duration-300">
      <div className="flex justify-between items-start mb-8">
        <div className="w-12 h-12 bg-surface-container-high rounded-2xl flex items-center justify-center text-primary">
          <HeartPulse className="material-symbols-outlined" />
        </div>
        <div className="flex flex-row items-center justify-center gap-2">
          <span
            className={`text-label-bold font-label-bold  px-3 py-1 rounded-full ${budgeColor}`}
          >
            {status}
          </span>
          <button
            className="bg-primary rounded-full p-2 cursor-pointer hover:shadow-primary/30 transition-all"
            onClick={() => onEditClick(budget)}
            type="button"
            aria-label={`Edit ${budget.categoryName} budget`}
          >
            <SquarePen size={25} />
          </button>
          <button
            className="bg-tertiary rounded-full p-2 cursor-pointer hover:shadow-primary/30 transition-all"
            onClick={() => onDeleteClick(budget)}
            type="button"
            aria-label={`Delete ${budget.categoryName} budget`}
          >
            <Trash size={25} />
          </button>
        </div>
      </div>
      <h3 className="font-headline-md text-headline-md text-on-surface mb-1">
        {budget.categoryName ?? "Unknown"}
      </h3>

      <div className="flex items-baseline gap-1 mb-2">
        <span className="font-display-xl text-[2rem] text-on-surface">
          {formatMoney(budget.spent, currency)}
        </span>
        <span className="text-slate-muted font-body-md">
          / {formatMoney(budget.amount, currency)}
        </span>
      </div>
      {budget.refunds > 0 && (
        <p className="text-xs text-slate-muted mb-2">
          {formatMoney(budget.grossExpense, currency)} spent −{" "}
          {formatMoney(budget.refunds, currency)} refunds
        </p>
      )}
      <div className="w-full h-2 bg-surface-container-highest rounded-full overflow-hidden mb-4">
        <div
          className={`h-full bg-primary rounded-full shadow-[0_0_8px_rgba(78,222,163,0.4)]`}
          style={{ width: usageBar }}
        ></div>
      </div>
      <div className="flex justify-between text-label-bold font-label-bold">
        <span className="text-slate-muted">{budget.percentUsed}% Used</span>
        <span className="text-on-surface">
          {budget.remaining >= 0
            ? `${formatMoney(budget.remaining, currency)} Remaining`
            : `${formatMoney(-budget.remaining, currency)} Over`}
        </span>
      </div>
      {(budget.pendingCount > 0 || budget.unclassifiedCount > 0) && (
        <p className="mt-3 text-xs text-slate-muted">
          {budget.pendingCount > 0 && `Includes ${budget.pendingCount} pending. `}
          {budget.unclassifiedCount > 0 &&
            `${budget.unclassifiedCount} unclassified ${budget.categoryName} transaction${budget.unclassifiedCount === 1 ? "" : "s"} (${formatMoney(budget.unclassifiedOutflow, currency)} out) not counted.`}
        </p>
      )}
    </div>
  );
}

export default BudgetCard;
