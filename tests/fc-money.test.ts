// FC: currency policy and safe money presentation (FC1-B01, FC1-B07, R4).
import { describe, expect, it } from "vitest";
import {
  hasValidMinorUnits,
  isReportingCurrency,
  parseReportingCurrency,
  requireReportingCurrency,
} from "@/lib/money/currency";
import {
  formatMoney,
  formatMoneyMagnitude,
  normalizeCurrencyCode,
} from "@/lib/money/format";
import { formatCurrency } from "@/features/accounts/lib/formatCurrency";
import { validateBudgetAmount } from "@/features/budgets/domain/budgetInput";

describe("reporting currency parsing", () => {
  it.each(["CAD", "USD", "JPY"])("accepts %s", (code) => {
    expect(isReportingCurrency(code)).toBe(true);
    expect(parseReportingCurrency(code)).toBe(code);
    expect(requireReportingCurrency(code)).toBe(code);
  });

  it("normalizes case and whitespace at the boundary", () => {
    expect(parseReportingCurrency(" usd ")).toBe("USD");
    expect(requireReportingCurrency("jpy")).toBe("JPY");
  });

  it("uses the first value of a repeated URL parameter", () => {
    expect(parseReportingCurrency(["USD", "JPY"])).toBe("USD");
  });

  it.each([undefined, null, "", "EUR", "KWD", "DOGE", "CA D", 42, {}, ["EUR"]])(
    "falls back to CAD for unsupported %j in read paths",
    (value) => {
      expect(parseReportingCurrency(value)).toBe("CAD");
    },
  );

  it.each([undefined, null, "", "EUR", "DOGE", 1, ["CAD"]])(
    "rejects unsupported %j at write boundaries",
    (value) => {
      expect(requireReportingCurrency(value)).toBeNull();
    },
  );

  it("does not treat prototype keys as currencies", () => {
    expect(isReportingCurrency("constructor")).toBe(false);
    expect(isReportingCurrency("__proto__")).toBe(false);
  });
});

describe("minor units", () => {
  it.each([
    [12.34, "CAD", true],
    [12.345, "CAD", false],
    [0.1 + 0.2, "USD", false],
    [9_999_999_990.03, "CAD", true],
    [-9_999_999_990.03, "USD", true],
    [9_999_999_990.031, "USD", false],
    [1.0000000001, "CAD", false],
    [1e-12, "JPY", false],
    // 4.35 * 100 = 434.99999999999994 and 8.2 * 100 = 819.9999999999999 in binary.
    [4.35, "CAD", true],
    [8.2, "CAD", true],
    [0.301, "USD", false],
    [0.3, "USD", true],
    [1500, "JPY", true],
    [1500.5, "JPY", false],
    [NaN, "CAD", false],
    [Infinity, "USD", false],
  ] as const)("%s %s -> %s", (amount, currency, expected) => {
    expect(hasValidMinorUnits(amount, currency)).toBe(expected);
  });
});

describe("budget amount validation (FC1-B04)", () => {
  it("accepts exact decimal input unchanged", () => {
    expect(validateBudgetAmount(4.76, "CAD")).toEqual({ ok: true, amount: 4.76 });
    expect(validateBudgetAmount(9_999_999_999.99, "USD")).toEqual({
      ok: true,
      amount: 9_999_999_999.99,
    });
    expect(validateBudgetAmount(50000, "JPY")).toEqual({ ok: true, amount: 50000 });
  });

  it.each([
    [0, "CAD"],
    [-5, "CAD"],
    [NaN, "CAD"],
    [Infinity, "CAD"],
    ["100", "CAD"],
    [null, "CAD"],
    [10_000_000_000, "CAD"],
    [10.005, "CAD"],
    [1500.5, "JPY"],
  ] as const)("rejects %j %s", (amount, currency) => {
    expect(validateBudgetAmount(amount, currency).ok).toBe(false);
  });

  it("explains the JPY minor-unit rule", () => {
    expect(validateBudgetAmount(1.5, "JPY")).toEqual({
      ok: false,
      error: "JPY amounts cannot have decimals",
    });
  });
});

describe("formatMoney", () => {
  it("formats each reporting currency with its own minor units", () => {
    expect(formatMoney(1234.5, "CAD")).toBe("$1,234.50");
    expect(formatMoney(1234.5, "USD")).toBe("US$1,234.50");
    expect(formatMoney(0.25, "JPY")).toBe("JP¥0.25");
    expect(formatMoney(1500, "JPY")).toBe("JP¥1,500"); // en-CA symbol, no decimals
  });

  it("never labels a non-CAD amount as CAD", () => {
    expect(formatMoney(10, "USD")).not.toBe(formatMoney(10, "CAD"));
    expect(formatMoney(10, "EUR")).toBe("€10.00");
  });

  it.each([null, undefined, NaN, Infinity])(
    "shows unavailable instead of $0.00 for %s (FC1-B07)",
    (amount) => {
      expect(formatMoney(amount, "CAD")).toBe("Unavailable");
      expect(formatMoney(amount, "CAD", { unavailable: "—" })).toBe("—");
    },
  );

  it("formats unofficial codes without throwing (R4)", () => {
    expect(formatMoney(12.5, "CAD", { unofficial: true })).toBe("12.5 CAD");
    expect(formatMoney(12.5, "DOGE")).toBe("12.5 DOGE");
    expect(formatMoney(12.5, "xyz")).toBe("12.5 XYZ");
  });

  it("states unknown currency explicitly instead of assuming CAD", () => {
    expect(formatMoney(12.5, null)).toBe("12.5 (currency unknown)");
    expect(formatMoney(12.5, "")).toBe("12.5 (currency unknown)");
    expect(formatMoney(12.5, "$$$")).toBe("12.5 (currency unknown)");
  });

  it("supports explicit sign display and magnitude-only output", () => {
    expect(formatMoney(5, "CAD", { signDisplay: "always" })).toBe("+$5.00");
    expect(formatMoney(-5, "CAD")).toBe("-$5.00");
    expect(formatMoneyMagnitude(-5, "CAD")).toBe("$5.00");
  });

  it("normalizes currency codes", () => {
    expect(normalizeCurrencyCode(" cad ")).toBe("CAD");
    expect(normalizeCurrencyCode("a")).toBeNull();
    expect(normalizeCurrencyCode(undefined)).toBeNull();
  });
});

describe("account balance formatting (FC1-B07)", () => {
  it("shows a NULL balance as unavailable, not $0", () => {
    expect(formatCurrency("CAD", null)).toBe("Unavailable");
  });

  it("shows a zero balance as zero", () => {
    expect(formatCurrency("CAD", 0)).toBe("$0.00");
  });

  it("does not throw for an unofficial account currency", () => {
    expect(formatCurrency("BTC", 0.5)).toBe("0.5 BTC");
  });
});
