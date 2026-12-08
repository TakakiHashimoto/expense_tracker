// One recent transaction row, e.g. "Starbucks  −$4.75".
import formatTransactionDate from "@/lib/formatTransactionDate";
import ReportingCurrencyLink from "@/features/reporting/components/ReportingCurrencyLink";
import type { RecentTransaction } from "../type";
import { amountDirection } from "@/features/transactions/domain/transactionKind";
import TransactionAmount from "@/features/transactions/components/TransactionAmount";
import TransactionKindBadge from "@/features/transactions/components/TransactionKindBadge";

type RecentTransactionItemProp = { transaction: RecentTransaction };

const categoryIcons: Record<string, string> = {
  Bills: "receipt_long",
  Entertainment: "movie",
  Food: "local_cafe",
  Groceries: "local_grocery_store",
  Refund: "undo",
  Salary: "payments",
  Shopping: "shopping_bag",
  Transport: "directions_car",
};

function RecentTransactionItem({ transaction }: RecentTransactionItemProp) {
  // Direction comes from the amount sign only (FC1-B06).
  const isInflow = amountDirection(transaction.amount) === "inflow";
  const icon = transaction.categoryName
    ? categoryIcons[transaction.categoryName]
    : null;

  return (
    <ReportingCurrencyLink
      href={`/transactions/${transaction.id}`}
      className="flex items-center justify-between group cursor-pointer hover:bg-white/5 p-2 -mx-2 rounded-xl transition-colors"
    >
      <div className="flex items-center gap-4 min-w-0">
        <div
          className={`w-12 h-12 rounded-2xl flex shrink-0 items-center justify-center transition-all ${
            isInflow
              ? "bg-primary-container/20 group-hover:bg-primary-container/30"
              : "bg-surface-container-highest group-hover:bg-surface-container-high"
          }`}
        >
          <span
            className={`material-symbols-outlined ${
              isInflow ? "text-primary" : "text-on-surface-variant"
            }`}
          >
            {isInflow ? "payments" : (icon ?? "receipt_long")}
          </span>
        </div>
        <div className="min-w-0">
          <p className="font-bold text-slate-100 truncate">{transaction.name}</p>
          <p className="text-xs text-on-surface-variant truncate">
            {transaction.categoryName ?? "Uncategorized"} •{" "}
            {formatTransactionDate(transaction.postedDate)}
          </p>
          <TransactionKindBadge semantics={transaction} />
        </div>
      </div>
      <div className="text-right shrink-0 pl-4">
        <TransactionAmount
          amount={transaction.amount}
          currency={transaction.currency}
          unofficial={transaction.currencySource === "provider_unofficial"}
          className="font-bold"
        />
      </div>
    </ReportingCurrencyLink>
  );
}

export default RecentTransactionItem;
