"use client";

import { Pencil } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import EditTransactionKind from "./EditTransactionKind";
import { updateTransactionKind } from "../server-actions";
import {
  TRANSACTION_KIND_LABELS,
  type TransactionKind,
} from "../domain/transactionKind";
import type { TransactionDetail } from "../types";

type Props = { transaction: TransactionDetail };

/**
 * "Counted As" card: shows how the transaction is counted in reports
 * (effective kind), where that came from (automatic vs. user override),
 * and lets the user override or reset it.
 *
 * The server action revalidates the transaction, list, dashboard and budget
 * routes, so the page re-renders with database-derived values after a save.
 */
function TransactionKindCard({ transaction }: Props) {
  const [isEditorOpen, setIsEditorOpen] = useState<boolean>(false);
  const [isUpdating, setIsUpdating] = useState<boolean>(false);

  async function handleChangeKind(kind: TransactionKind | null) {
    try {
      setIsUpdating(true);
      const result = await updateTransactionKind({
        transactionId: transaction.id,
        kind,
      });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      setIsEditorOpen(false);
      toast.success(
        kind === null
          ? "Classification reset to automatic"
          : `Classified as ${TRANSACTION_KIND_LABELS[kind]}`,
      );
    } catch (e) {
      console.error("Failed to update transaction kind", e);
      toast.error(
        "Could not update the classification. Refresh and try again.",
      );
    } finally {
      setIsUpdating(false);
    }
  }

  return (
    <div className="bg-surface-container-lowest p-8 rounded-2xl flex flex-col justify-center">
      <div className="flex justify-between items-center w-full">
        <p className="text-on-surface-variant text-xs font-medium uppercase tracking-widest mb-2">
          Counted As
        </p>
        <button
          aria-label="Edit classification"
          onClick={() => setIsEditorOpen((prev) => !prev)}
        >
          <Pencil className="flex items-center text-primary hover:text-primary-container font-medium cursor-pointer hover:scale-105 transition-all" />
        </button>
      </div>
      <p className="text-lg font-medium text-on-surface">
        {TRANSACTION_KIND_LABELS[transaction.kind]}
      </p>
      <p className="text-xs text-on-surface-variant mt-1">
        {transaction.kindOverride === null
          ? `Automatic (${TRANSACTION_KIND_LABELS[transaction.autoKind]})`
          : `Set by you · automatic would be ${TRANSACTION_KIND_LABELS[transaction.autoKind]}`}
      </p>
      {transaction.kindConflict && (
        <p className="text-xs text-tertiary mt-1">
          Your classification (
          {TRANSACTION_KIND_LABELS[transaction.kindOverride ?? transaction.autoKind]}
          ) no longer matches the amount direction, so this transaction is
          excluded from totals until you choose again.
        </p>
      )}
      {transaction.kind === "transfer" && transaction.kindOverride === null && (
        <p className="text-xs text-on-surface-variant mt-1">
          Inferred credit-card payment: excluded from spending because the
          card&apos;s purchases are counted instead. If the card is not linked
          to BankOS, classify it as an expense.
        </p>
      )}
      {transaction.kind === "refund" &&
        transaction.category?.kind !== "expense" && (
          <p className="text-xs text-on-surface-variant mt-1">
            Refund without an expense category: it reduces total spending but
            no category or budget. Pick the original purchase&apos;s category
            to allocate it.
          </p>
        )}
      {isEditorOpen && (
        <EditTransactionKind
          amount={transaction.amount}
          autoKind={transaction.autoKind}
          kindOverride={transaction.kindOverride}
          isUpdating={isUpdating}
          onSave={handleChangeKind}
        />
      )}
    </div>
  );
}

export default TransactionKindCard;
