"use client";

import { useState } from "react";
import {
  TRANSACTION_KINDS,
  TRANSACTION_KIND_LABELS,
  type TransactionKind,
  kindAllowedForAmount,
} from "../domain/transactionKind";

type Props = {
  amount: number;
  autoKind: TransactionKind;
  kindOverride: TransactionKind | null;
  isUpdating: boolean;
  onSave: (kind: TransactionKind | null) => void;
};

const AUTOMATIC = "__automatic__";

/**
 * Lets the user set, change or reset the transaction kind. Only kinds that
 * match the amount direction are offered; the database re-checks the choice
 * against the stored amount at write time.
 */
function EditTransactionKind({
  amount,
  autoKind,
  kindOverride,
  isUpdating,
  onSave,
}: Props) {
  const [selected, setSelected] = useState<string>(kindOverride ?? AUTOMATIC);
  const options = TRANSACTION_KINDS.filter(
    (kind) => kindAllowedForAmount(kind, amount) || kind === kindOverride,
  );

  return (
    <div className="pt-4 border-t border-surface-variant/30">
      <select
        aria-label="Transaction kind"
        className="w-full bg-surface-container-low text-on-surface border-none rounded-xl py-3 px-4 focus:ring-2 focus:ring-primary font-medium text-sm cursor-pointer"
        onChange={(e) => setSelected(e.target.value)}
        value={selected}
      >
        <option value={AUTOMATIC}>
          Automatic ({TRANSACTION_KIND_LABELS[autoKind]})
        </option>
        {options.map((kind) => (
          <option
            key={kind}
            value={kind}
            disabled={!kindAllowedForAmount(kind, amount)}
          >
            {TRANSACTION_KIND_LABELS[kind]}
          </option>
        ))}
      </select>
      <button
        className="mt-4 w-full py-2 px-4 rounded-xl bg-linear-to-r from-primary to-primary-container text-on-primary font-bold text-xs uppercase tracking-wider hover:opacity-90 transition-opacity shadow-lg"
        type="button"
        onClick={() =>
          onSave(selected === AUTOMATIC ? null : (selected as TransactionKind))
        }
        disabled={isUpdating}
      >
        Save Classification
      </button>
    </div>
  );
}

export default EditTransactionKind;
