import { formatMoneyMagnitude } from "@/lib/money/format";
import { amountDirection } from "../domain/transactionKind";

type Props = {
  amount: number;
  currency: string | null;
  unofficial?: boolean;
  className?: string;
};

const directionClass = {
  inflow: "text-primary",
  outflow: "text-tertiary",
  zero: "text-on-surface-variant",
} as const;

const directionSign = { inflow: "+", outflow: "−", zero: "" } as const;

/**
 * A transaction amount in its OWN currency. The sign and colour come from the
 * stored amount (positive = inflow), never from the category or kind.
 */
function TransactionAmount({ amount, currency, unofficial, className = "" }: Props) {
  const direction = amountDirection(amount);
  return (
    <span className={`${directionClass[direction]} ${className}`}>
      {directionSign[direction]}
      {formatMoneyMagnitude(amount, currency, unofficial)}
    </span>
  );
}

export default TransactionAmount;
