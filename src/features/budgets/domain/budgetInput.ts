// Pure validation for budget writes (Server Action boundary).
import {
  type ReportingCurrency,
  CURRENCY_MINOR_UNITS,
  MAX_NUMERIC_12_2,
  hasValidMinorUnits,
} from "@/lib/money/currency";

export type BudgetAmountResult =
  | { ok: true; amount: number }
  | { ok: false; error: string };

/**
 * A budget amount must be a finite number > 0 that fits NUMERIC(12,2) and has
 * no more decimals than its currency's minor units. The number received by the action
 * must survive rounding to this scale unchanged.
 */
export function validateBudgetAmount(
  amount: unknown,
  currency: ReportingCurrency,
): BudgetAmountResult {
  if (typeof amount !== "number" || !Number.isFinite(amount)) {
    return { ok: false, error: "Amount must be a valid number" };
  }
  if (amount <= 0) {
    return { ok: false, error: "Amount needs to be a positive number" };
  }
  if (amount > MAX_NUMERIC_12_2) {
    return { ok: false, error: "Amount is too large" };
  }
  if (!hasValidMinorUnits(amount, currency)) {
    const digits = CURRENCY_MINOR_UNITS[currency];
    return {
      ok: false,
      error:
        digits === 0
          ? `${currency} amounts cannot have decimals`
          : `${currency} amounts can have at most ${digits} decimal places`,
    };
  }
  return { ok: true, amount };
}
