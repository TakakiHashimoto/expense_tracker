import { type TransactionItem } from "../types";
import ReportingCurrencyLink from "@/features/reporting/components/ReportingCurrencyLink";
import { categIconMap } from "@/lib/categIconMap";
import { ReceiptText } from "lucide-react";
import TransactionAmount from "./TransactionAmount";
import TransactionKindBadge from "./TransactionKindBadge";

type Props = { transaction: TransactionItem };

function TransactionItemRow({ transaction }: Props) {
  const CategoryIcon =
    categIconMap[transaction.categoryName ?? "Uncategorized"] ?? ReceiptText;

  return (
    <ReportingCurrencyLink
      href={`/transactions/${transaction.id}`}
      className="group flex w-full flex-col sm:flex-row sm:items-center items-start justify-between p-4 hover:bg-white/5 rounded-2xl transition-all cursor-pointer"
    >
      <div className="flex min-w-0 flex-1 items-center gap-6">
        <div className="h-12 w-12 rounded-xl bg-surface-container-high flex items-center justify-center shrink-0">
          <CategoryIcon className="h-5 w-5 text-secondary" />
        </div>
        <div className="min-w-0">
          <p className="font-bold text-slate-100 wrap-anywhere">
            {transaction.name}
          </p>
          <p className="text-sm text-on-surface-variant">
            {transaction.categoryName ?? "Uncategorized"}
          </p>
          <TransactionKindBadge semantics={transaction} />

          <p className="mt-1 font-display text-xl font-bold sm:hidden">
            <TransactionAmount
              amount={transaction.amount}
              currency={transaction.currency}
              unofficial={transaction.currencySource === "provider_unofficial"}
            />
          </p>
        </div>
      </div>
      <div className="hidden md:block text-left">
        <p className="text-sm font-medium">
          {transaction.institutionName ?? "Unknown institution"}
        </p>
        <p className="text-xs text-on-surface-variant">
          {transaction.accountName ?? "Unknown account"}
        </p>
      </div>
      <div className="hidden sm:block shrink-0 text-right md:ml-6">
        <p className="text-xl font-display font-bold">
          <TransactionAmount
            amount={transaction.amount}
            currency={transaction.currency}
            unofficial={transaction.currencySource === "provider_unofficial"}
          />
        </p>
      </div>
    </ReportingCurrencyLink>
  );
}

export default TransactionItemRow;
