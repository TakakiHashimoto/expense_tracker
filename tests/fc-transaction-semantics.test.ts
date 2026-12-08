// FC: transaction semantics at the application boundary
// (FC1-B05, FC1-B06, R2, R7). The canonical classifier and every financial
// aggregate live in SQL and are tested in supabase/tests/fc_*.sql.
import { describe, expect, it } from "vitest";
import {
  TRANSACTION_KINDS,
  amountDirection,
  isTransactionKind,
  kindAllowedForAmount,
  parseTransactionKind,
} from "@/features/transactions/domain/transactionKind";
import { parseTransactionSemantics } from "@/features/transactions/domain/transactionSemantics";
import {
  TRANSACTION_TYPE_FILTERS,
  kindForFilter,
  parseTransactionTypeFilter,
} from "@/features/transactions/types";
import {
  ReportContractError,
  parseBudgetReport,
  parseFinancialReport,
} from "@/features/reporting/financialReport";
import { normalizeCategory } from "@/lib/transactions.helper";

describe("transaction kinds", () => {
  it("has exactly the five product kinds", () => {
    expect([...TRANSACTION_KINDS].sort()).toEqual(
      ["expense", "income", "refund", "transfer", "unknown"],
    );
  });

  it.each(["INCOME", " expense", "toString", "__proto__", null, 1])(
    "rejects %j",
    (value) => {
      expect(isTransactionKind(value)).toBe(false);
      expect(parseTransactionKind(value)).toBeNull();
    },
  );

  it("takes direction from the amount sign only (positive = inflow)", () => {
    expect(amountDirection(12.5)).toBe("inflow");
    expect(amountDirection(-12.5)).toBe("outflow");
    expect(amountDirection(0)).toBe("zero");
  });

  it.each([
    ["income", 10, true],
    ["income", -10, false],
    ["refund", 10, true],
    ["refund", -10, false],
    ["expense", -10, true],
    ["expense", 10, false],
    ["transfer", 10, true],
    ["transfer", -10, true],
    ["unknown", 0, true],
    ["income", 0, false],
    ["expense", 0, false],
  ] as const)("UI allows %s for amount %d: %s", (kind, amount, allowed) => {
    expect(kindAllowedForAmount(kind, amount)).toBe(allowed);
  });
});

describe("parseTransactionSemantics (R7 runtime contract)", () => {
  const row = {
    currency: "USD",
    currency_source: "provider_iso",
    auto_transaction_kind: "expense",
    transaction_kind_override: null,
    transaction_kind: "expense",
    transaction_kind_conflict: false,
    pending: true,
  };

  it("maps a valid row", () => {
    expect(parseTransactionSemantics(row, "t1")).toEqual({
      currency: "USD",
      currencySource: "provider_iso",
      autoKind: "expense",
      kindOverride: null,
      kind: "expense",
      kindConflict: false,
      pending: true,
    });
  });

  it("keeps an unknown currency as null", () => {
    expect(
      parseTransactionSemantics({ ...row, currency: null, currency_source: "unknown" }, "t1")
        .currency,
    ).toBeNull();
  });

  it.each([
    { currency_source: "guessed" },
    { auto_transaction_kind: "spending" },
    { transaction_kind_override: "loan" },
    { transaction_kind: null },
    { transaction_kind_conflict: null },
    { pending: "false" },
    { currency: 5 },
  ])("rejects malformed %j instead of guessing", (patch) => {
    expect(() =>
      parseTransactionSemantics({ ...row, ...patch } as typeof row, "t1"),
    ).toThrow("invalid financial semantics");
  });
});

describe("transaction list filters", () => {
  it("offers kind filters including refunds, transfers and unclassified", () => {
    expect(TRANSACTION_TYPE_FILTERS).toEqual(
      expect.arrayContaining(["all", "income", "expense", "refund", "transfer", "unclassified", "uncategorized"]),
    );
  });

  it("maps filters to the stored effective kind", () => {
    expect(kindForFilter("unclassified")).toBe("unknown");
    expect(kindForFilter("refund")).toBe("refund");
    expect(kindForFilter("all")).toBeNull();
    expect(kindForFilter("uncategorized")).toBeNull();
  });

  it("falls back to all for unknown filter input", () => {
    expect(parseTransactionTypeFilter("constructor")).toBe("all");
    expect(parseTransactionTypeFilter(undefined)).toBe("all");
  });
});

describe("income category naming (PFC v1 and v2)", () => {
  const base = { rawCategory: "INCOME", merchantName: "" };
  it.each([
    ["INCOME_WAGES", "Salary"], // v1
    ["INCOME_SALARY", "Salary"], // v2
    ["INCOME_INTEREST_EARNED", "Interest"],
    ["INCOME_DIVIDENDS", "Dividends"],
    ["INCOME_TAX_REFUND", "Other Income"],
    ["INCOME_OTHER_INCOME", "Other Income"],
  ])("%s -> %s", (detailed, name) => {
    expect(normalizeCategory({ ...base, amount: 100, rawDetail: detailed })).toEqual({
      kind: "income",
      name,
      rawCategory: "income",
    });
  });

  it("does not use prototype keys as category names", () => {
    expect(
      normalizeCategory({ ...base, amount: 100, rawDetail: "constructor" }).name,
    ).toBe("Other Income");
  });
});

function summary(overrides: Record<string, unknown> = {}) {
  return {
    income: 1000, gross_expense: 300.5, refunds: 20.25, net_spending: 280.25,
    income_minus_spending: 719.75, income_count: 1, expense_count: 3,
    refund_count: 1, pending_count: 1, transfer_count: 2, transfer_inflow: 500,
    transfer_outflow: 500, inferred_transfer_count: 2, inferred_transfer_inflow: 500,
    inferred_transfer_outflow: 500, unclassified_count: 1, unclassified_inflow: 0,
    unclassified_outflow: 9.99, conflict_count: 0, net_cash_flow: 709.76,
    inferred_currency_count: 0, transaction_count: 8, ...overrides,
  };
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    currency: "CAD", start_date: "2026-12-01", end_date: "2027-01-01",
    summary: summary(), out_of_scope: [{ currency: "USD", count: 2 }, { currency: null, count: 1 }],
    categories: [
      { category_id: "c1", category_name: "Food", bucket: "category", gross_expense: 300.5,
        refunds: 0, net_spending: 300.5, expense_count: 3, refund_count: 0, share_of_gross_percent: 100 },
      { category_id: null, category_name: null, bucket: "unallocated_refund", gross_expense: 0,
        refunds: 20.25, net_spending: -20.25, expense_count: 0, refund_count: 1, share_of_gross_percent: null },
    ],
    ...overrides,
  };
}

describe("financial report contract", () => {
  it("parses the SQL report without recomputing money", () => {
    const parsed = parseFinancialReport(report());
    expect(parsed.summary.netSpending).toBe(280.25);
    expect(parsed.summary.incomeMinusSpending).toBe(719.75);
    expect(parsed.outOfScope).toEqual([{ currency: "USD", count: 2, unofficial: false }, { currency: null, count: 1, unofficial: false }]);
    expect(parsed.categories[1]).toMatchObject({ bucket: "unallocated_refund", netSpending: -20.25 });
  });

  it("allows negative net spending (refunds exceed spending)", () => {
    expect(
      parseFinancialReport(report({ summary: summary({ net_spending: -5 }) })).summary.netSpending,
    ).toBe(-5);
  });

  it.each([
    ["unsupported currency", { currency: "EUR" }],
    ["missing summary", { summary: undefined }],
    ["string money", { summary: summary({ income: "1000" }) }],
    ["null money", { summary: summary({ refunds: null }) }],
    ["negative count", { summary: summary({ pending_count: -1 }) }],
    ["fractional count", { summary: summary({ expense_count: 1.5 }) }],
    ["bad date", { start_date: "Dec 2026" }],
    ["bad bucket", { categories: [{ ...report().categories[0], bucket: "other" }] }],
    ["categories not array", { categories: {} }],
  ])("rejects %s", (_label, patch) => {
    expect(() => parseFinancialReport(report(patch))).toThrow(ReportContractError);
  });

  it("does not echo report values in the error", () => {
    try {
      parseFinancialReport(report({ summary: summary({ income: "secret-ish" }) }));
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toBe("Financial report contract violation at summary.income");
    }
  });
});

describe("budget report contract", () => {
  const budget = {
    id: "b1", month: "2026-12-01", currency: "CAD", amount: 100, category_id: "c1",
    category_name: "Food", category_kind: "expense", spent: 57.14, gross_expense: 60,
    refunds: 2.86, remaining: 42.86, percent_used: 57, is_over_budget: false,
    pending_count: 0, unclassified_count: 1, unclassified_outflow: 4.5,
  };
  const value = {
    month: "2026-12-01", currency: "CAD", budgets: [budget],
    other_currency_budgets: [{ currency: "USD", count: 1 }],
  };

  it("parses the SQL budget report", () => {
    const parsed = parseBudgetReport(value);
    expect(parsed.budgets[0]).toMatchObject({ spent: 57.14, remaining: 42.86, percentUsed: 57, isOverBudget: false });
    expect(parsed.otherCurrencyBudgets).toEqual([{ currency: "USD", count: 1 }]);
  });

  it("accepts negative percent and remaining (refund-heavy or over budget)", () => {
    const parsed = parseBudgetReport({
      ...value,
      budgets: [{ ...budget, spent: -10, remaining: 110, percent_used: -10 },
        { ...budget, id: "b2", spent: 150, remaining: -50, percent_used: 150, is_over_budget: true }],
    });
    expect(parsed.budgets.map((b) => b.percentUsed)).toEqual([-10, 150]);
  });

  it.each([
    { percent_used: 57.1 },
    { is_over_budget: "false" },
    { currency: "EUR" },
    { spent: Number.NaN },
  ])("rejects %j", (patch) => {
    expect(() =>
      parseBudgetReport({ ...value, budgets: [{ ...budget, ...patch }] }),
    ).toThrow(ReportContractError);
  });
});
