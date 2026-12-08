// Safe money PRESENTATION. Values arrive as JavaScript numbers that were exact
// PostgreSQL NUMERIC values; formatting only rounds for display.
//
// Rules:
//   * null / undefined / non-finite amount -> an explicit "unavailable" text,
//     never $0.00 (a NULL balance is unknown, not zero).
//   * A known ISO 4217 code -> Intl.NumberFormat with that currency's own
//     minor units (JPY shows no decimals).
//   * An unofficial or unrecognized code -> plain number + raw code
//     (Intl.NumberFormat would throw RangeError for e.g. "DOGE").
//   * Missing currency -> plain number + "(currency unknown)". Never CAD.

const LOCALE = "en-CA";

export type SignDisplay = "auto" | "never" | "always" | "exceptZero";

export type FormatMoneyOptions = {
  signDisplay?: SignDisplay;
  unofficial?: boolean;
  /** Text for a missing amount. */
  unavailable?: string;
};

let knownIsoCodes: Set<string> | null = null;

function isKnownIsoCurrency(code: string): boolean {
  if (!/^[A-Z]{3}$/.test(code)) return false;
  if (knownIsoCodes === null) {
    const supported =
      typeof Intl.supportedValuesOf === "function"
        ? Intl.supportedValuesOf("currency")
        : [];
    knownIsoCodes = new Set(supported);
  }
  // Runtimes without supportedValuesOf: accept any well-formed code and rely
  // on the try/catch below.
  return knownIsoCodes.size === 0 || knownIsoCodes.has(code);
}

export function normalizeCurrencyCode(
  currency: string | null | undefined,
): string | null {
  if (typeof currency !== "string") return null;
  const code = currency.trim().toUpperCase();
  return /^[A-Z0-9]{2,12}$/.test(code) ? code : null;
}

function formatPlainNumber(amount: number, signDisplay: SignDisplay) {
  return new Intl.NumberFormat(LOCALE, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
    signDisplay,
  }).format(amount);
}

export function formatMoney(
  amount: number | null | undefined,
  currency: string | null | undefined,
  { signDisplay = "auto", unavailable = "Unavailable", unofficial = false }: FormatMoneyOptions = {},
): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return unavailable;
  }

  const code = normalizeCurrencyCode(currency);

  if (!unofficial && code !== null && isKnownIsoCurrency(code)) {
    try {
      return new Intl.NumberFormat(LOCALE, {
        style: "currency",
        currency: code,
        ...(code === "JPY" && !Number.isInteger(amount) ? { maximumFractionDigits: 2 } : {}),
        signDisplay,
      }).format(amount);
    } catch {
      // Fall through to the plain representation.
    }
  }

  const number = formatPlainNumber(amount, signDisplay);
  return code === null ? `${number} (currency unknown)` : `${number} ${code}`;
}

/** Magnitude only, for places where the sign is shown separately. */
export function formatMoneyMagnitude(
  amount: number,
  currency: string | null | undefined,
  unofficial = false,
): string {
  return formatMoney(Math.abs(amount), currency, { unofficial });
}
