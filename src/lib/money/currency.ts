// Currency policy for financial REPORTING (totals, budgets, charts).
//
// BankOS stores every amount as PostgreSQL NUMERIC(12,2) in the currency of the
// transaction (transactions.currency). Reports never add two currencies; they
// are scoped to one reporting currency at a time. No exchange rates exist.
//
// Supported reporting currencies and their minor units (ISO 4217):
//   CAD 2, USD 2, JPY 0.
// NUMERIC(12,2) stores all three exactly. Currencies with 3 minor units
// (e.g. KWD) or crypto/unofficial codes are displayed but cannot be reported.

export const REPORTING_CURRENCIES = ["CAD", "USD", "JPY"] as const;

export type ReportingCurrency = (typeof REPORTING_CURRENCIES)[number];

/** The pre-FC product showed every total in CAD; CAD stays the default scope. */
export const DEFAULT_REPORTING_CURRENCY: ReportingCurrency = "CAD";

export const CURRENCY_MINOR_UNITS: Record<ReportingCurrency, number> = {
  CAD: 2,
  USD: 2,
  JPY: 0,
};

/** Largest magnitude NUMERIC(12,2) can hold. */
export const MAX_NUMERIC_12_2 = 9_999_999_999.99;

export function isReportingCurrency(value: unknown): value is ReportingCurrency {
  return (
    typeof value === "string" &&
    (REPORTING_CURRENCIES as readonly string[]).includes(value)
  );
}

/**
 * Validates a reporting currency from an untrusted source (URL parameter, form,
 * Server Action argument). Anything unsupported falls back to the default.
 */
export function parseReportingCurrency(value: unknown): ReportingCurrency {
  const candidate = Array.isArray(value) ? value[0] : value;
  if (typeof candidate !== "string") return DEFAULT_REPORTING_CURRENCY;

  const normalized = candidate.trim().toUpperCase();
  return isReportingCurrency(normalized)
    ? normalized
    : DEFAULT_REPORTING_CURRENCY;
}

/** Strict variant for write boundaries: unsupported input is rejected. */
export function requireReportingCurrency(value: unknown): ReportingCurrency | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();
  return isReportingCurrency(normalized) ? normalized : null;
}

/**
 * True when `amount` has no more fractional digits than the currency allows
 * (e.g. 12.34 CAD ok, 12.345 CAD rejected, 1500 JPY ok, 1500.5 JPY rejected).
 * Validate the number's round-trip decimal representation. Digits already lost
 * when form input became a number cannot be recovered.
 */
export function hasValidMinorUnits(
  amount: number,
  currency: ReportingCurrency,
): boolean {
  if (!Number.isFinite(amount)) return false;
  return Number(amount.toFixed(CURRENCY_MINOR_UNITS[currency])) === amount;
}
