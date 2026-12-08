import Link from "next/link";
import type { FinancialReport } from "../financialReport";
import { formatMoney } from "@/lib/money/format";

type Props = {
  report: FinancialReport;
  timeZone: string;
  /** Transactions page for the same month and currency, filtered to unclassified rows. */
  reviewHref: string;
};

function pluralize(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/**
 * Everything a total does NOT include, or includes provisionally. Shown next to
 * the totals so that no material movement is silently hidden.
 */
function FinancialDisclosures({ report, timeZone, reviewHref }: Props) {
  const { summary, currency, outOfScope } = report;
  const items: React.ReactNode[] = [];

  if (summary.unclassifiedCount > 0) {
    items.push(
      <>
        <strong>{pluralize(summary.unclassifiedCount, "unclassified transaction")}</strong>{" "}
        excluded from income and spending (in {formatMoney(summary.unclassifiedInflow, currency)}, out{" "}
        {formatMoney(summary.unclassifiedOutflow, currency)}).{" "}
        <Link className="text-primary underline" href={reviewHref}>
          Review
        </Link>
        {summary.conflictCount > 0 &&
          ` ${pluralize(summary.conflictCount, "classification")} conflict with the amount direction.`}
      </>,
    );
  }

  if (summary.transferCount > 0) {
    items.push(
      <>
        {pluralize(summary.transferCount, "transfer")} excluded from income and spending (in{" "}
        {formatMoney(summary.transferInflow, currency)}, out{" "}
        {formatMoney(summary.transferOutflow, currency)})
        {summary.inferredTransferCount > 0 && (
          <>
            ; {summary.inferredTransferCount} of them are credit-card payments inferred
            automatically (out {formatMoney(summary.inferredTransferOutflow, currency)}, in{" "}
            {formatMoney(summary.inferredTransferInflow, currency)}). If the paid card is not
            linked, its purchases are missing: reclassify the payment as an expense.
          </>
        )}
      </>,
    );
  }

  if (summary.pendingCount > 0) {
    items.push(
      <>Includes {pluralize(summary.pendingCount, "pending transaction")}; amounts may change when they post.</>,
    );
  }

  if (summary.inferredCurrencyCount > 0) {
    items.push(<>Currency inferred from account records for {pluralize(summary.inferredCurrencyCount, "transaction")}. Older accounts may have defaulted to CAD.</>);
  }

  const otherCurrencies = outOfScope.filter((entry) => entry.count > 0);
  if (otherCurrencies.length > 0) {
    items.push(
      <>
        Not included (other currencies, never converted):{" "}
        {otherCurrencies
          .map((entry) => `${entry.unofficial ? "unofficial " : ""}${entry.currency ?? "unknown currency"} ${entry.count}`)
          .join(", ")}
        .
      </>,
    );
  }

  return (
    <section className="rounded-2xl bg-surface-container-low p-4 text-sm text-on-surface-variant space-y-1">
      <p>
        Totals in <strong className="text-on-surface">{currency}</strong> · dates by posted date in{" "}
        {timeZone}
      </p>
      {items.length > 0 && (
        <ul className="list-disc pl-5 space-y-1">
          {items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default FinancialDisclosures;
