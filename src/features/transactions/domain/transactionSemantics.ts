import {
  type CurrencySource,
  type TransactionKind,
  isCurrencySource,
  isTransactionKind,
} from "./transactionKind";

/** Columns every financial transaction view selects (PostgREST select list). */
export const TRANSACTION_SEMANTIC_COLUMNS =
  "currency, currency_source, auto_transaction_kind, transaction_kind_override, transaction_kind, transaction_kind_conflict, pending";

export type TransactionSemantics = {
  /** Currency of the amount; null when unknown. */
  currency: string | null;
  currencySource: CurrencySource;
  /** Automatic kind computed in SQL from the stored provider data. */
  autoKind: TransactionKind;
  /** The user's decision; null means "use automatic". */
  kindOverride: TransactionKind | null;
  /** Reporting kind (conflicting overrides are reported as unknown). */
  kind: TransactionKind;
  /** The effective kind contradicts the amount direction. */
  kindConflict: boolean;
  pending: boolean;
};

type SemanticRow = {
  currency?: unknown;
  currency_source?: unknown;
  auto_transaction_kind?: unknown;
  transaction_kind_override?: unknown;
  transaction_kind?: unknown;
  transaction_kind_conflict?: unknown;
  pending?: unknown;
};

/**
 * Runtime validation of the semantic columns. A value outside the database
 * CHECK domain means the schema and the application disagree; fail loudly
 * rather than mislabel money.
 */
export function parseTransactionSemantics(
  row: SemanticRow,
  id: string,
): TransactionSemantics {
  const {
    currency,
    currency_source,
    auto_transaction_kind,
    transaction_kind_override,
    transaction_kind,
    transaction_kind_conflict,
    pending,
  } = row;

  if (
    (currency !== null && typeof currency !== "string") ||
    !isCurrencySource(currency_source) ||
    !isTransactionKind(auto_transaction_kind) ||
    (transaction_kind_override !== null &&
      !isTransactionKind(transaction_kind_override)) ||
    !isTransactionKind(transaction_kind) ||
    typeof transaction_kind_conflict !== "boolean" ||
    typeof pending !== "boolean"
  ) {
    throw new Error(`Transaction ${id} has invalid financial semantics`);
  }

  return {
    currency,
    currencySource: currency_source,
    autoKind: auto_transaction_kind,
    kindOverride: transaction_kind_override,
    kind: transaction_kind,
    kindConflict: transaction_kind_conflict,
    pending,
  };
}
