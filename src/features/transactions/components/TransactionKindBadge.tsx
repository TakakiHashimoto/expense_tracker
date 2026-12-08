import type { TransactionSemantics } from "../domain/transactionSemantics";
import { TRANSACTION_KIND_LABELS } from "../domain/transactionKind";

type Props = {
  semantics: Pick<
    TransactionSemantics,
    "kind" | "kindOverride" | "kindConflict" | "pending" | "currency" | "currencySource"
  >;
};

const chip =
  "inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider";

/**
 * Compact labels for semantics that change how a transaction is counted.
 * Ordinary income/expense rows show nothing extra.
 */
function TransactionKindBadge({ semantics }: Props) {
  const badges: { label: string; className: string }[] = [];

  if (semantics.kindConflict) {
    badges.push({ label: "Needs review", className: "bg-tertiary/15 text-tertiary" });
  } else if (semantics.kind === "transfer") {
    badges.push({
      label: semantics.kindOverride === null ? "Transfer (inferred)" : "Transfer",
      className: "bg-secondary/15 text-secondary",
    });
  } else if (semantics.kind === "refund") {
    badges.push({ label: TRANSACTION_KIND_LABELS.refund, className: "bg-primary/15 text-primary" });
  } else if (semantics.kind === "unknown") {
    badges.push({ label: "Unclassified", className: "bg-yellow-500/15 text-yellow-400" });
  }

  if (semantics.pending) {
    badges.push({ label: "Pending", className: "bg-surface-container-highest text-on-surface-variant" });
  }

  if (semantics.currencySource === "provider_unofficial") {
    badges.push({ label: "Unofficial " + semantics.currency, className: "bg-surface-container-high text-on-surface-variant" });
  } else if (semantics.currencySource === "account_inferred") {
    badges.push({ label: "Currency inferred", className: "bg-surface-container-high text-on-surface-variant" });
  }

  if (semantics.currency === null) {
    badges.push({ label: "Currency unknown", className: "bg-tertiary/15 text-tertiary" });
  }

  if (badges.length === 0) return null;

  return (
    <span className="inline-flex flex-wrap gap-1">
      {badges.map((badge) => (
        <span key={badge.label} className={`${chip} ${badge.className}`}>
          {badge.label}
        </span>
      ))}
    </span>
  );
}

export default TransactionKindBadge;
