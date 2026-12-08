// FC presentation: spending sign (FC1-B05), direction from amount (FC1-B06),
// budget display bounds (FC1-B04 UI), disclosures. Rendered to static HTML.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams("currency=CAD"),
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
}));
// The header owns the Plaid sync workflow (out of FC scope); not rendered here.
vi.mock("@/features/dashboard/components/DashboarHeader", () => ({ default: () => null }));

import DashboardClient from "@/features/dashboard/pages/DashboardClient";
import TransactionAmount from "@/features/transactions/components/TransactionAmount";
import RecentTransactionItem from "@/features/dashboard/components/RecentTransactionItem";
import BudgetCard from "@/features/budgets/components/BudgetCard";
import { parseFinancialReport, type BudgetUsage } from "@/features/reporting/financialReport";
import type { DashboardData, RecentTransaction } from "@/features/dashboard/type";

const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => text(renderToStaticMarkup(el));

describe("TransactionAmount: direction from the amount sign (FC1-B06)", () => {
  it.each([
    [12.5, "CAD", "+$12.50"],
    [-12.5, "CAD", "−$12.50"],
    [0, "CAD", "$0.00"],
    [-9.99, "USD", "−US$9.99"],
    [-1500, "JPY", "−JP¥1,500"],
    [-3, "DOGE", "−3 DOGE"],
    [-4, null, "−4 (currency unknown)"],
  ])("%d %s renders %s", (amount, currency, expected) => {
    expect(render(createElement(TransactionAmount, { amount, currency }))).toBe(expected);
  });

  it("colours by direction, zero is neutral", () => {
    const html = (amount: number) => renderToStaticMarkup(createElement(TransactionAmount, { amount, currency: "CAD" }));
    expect(html(1)).toContain("text-primary");
    expect(html(-1)).toContain("text-tertiary");
    expect(html(0)).toContain("text-on-surface-variant");
  });
});

function recent(overrides: Partial<RecentTransaction>): RecentTransaction {
  return {
    id: "t1", name: "Synthetic Store", amount: -20, postedDate: "2026-12-05", categoryName: "Food",
    currency: "CAD", currencySource: "provider_iso", autoKind: "expense", kindOverride: null,
    kind: "expense", kindConflict: false, pending: false, ...overrides,
  };
}

describe("Recent transaction row (FC1-B06)", () => {
  it("a refund in an expense category shows as an inflow with a refund label", () => {
    const out = render(createElement(RecentTransactionItem, {
      transaction: recent({ amount: 20, autoKind: "unknown", kindOverride: "refund", kind: "refund" }),
    }));
    expect(out).toContain("+$20.00");
    expect(out).toContain("Refund");
  });

  it("an inferred card payment is labelled as an inferred transfer", () => {
    const out = render(createElement(RecentTransactionItem, {
      transaction: recent({ amount: -500, autoKind: "transfer", kind: "transfer", categoryName: "Bills" }),
    }));
    expect(out).toContain("−$500.00");
    expect(out).toMatch(/Transfer \(inferred\)/);
  });

  it("a conflicting decision is flagged for review", () => {
    const out = render(createElement(RecentTransactionItem, {
      transaction: recent({ amount: 15, kindOverride: "expense", kind: "unknown", kindConflict: true }),
    }));
    expect(out).toContain("Needs review");
  });
});

function report(summaryOverrides: Record<string, unknown> = {}) {
  return parseFinancialReport({
    currency: "CAD", start_date: "2026-12-01", end_date: "2027-01-01",
    summary: {
      income: 1000, gross_expense: 220.25, refunds: 31, net_spending: 189.25, income_minus_spending: 810.75,
      income_count: 1, expense_count: 4, refund_count: 3, pending_count: 1, transfer_count: 3,
      transfer_inflow: 500, transfer_outflow: 575, inferred_transfer_count: 2, inferred_transfer_inflow: 500,
      inferred_transfer_outflow: 500, unclassified_count: 2, unclassified_inflow: 15, unclassified_outflow: 200,
      conflict_count: 1, net_cash_flow: 550.75, inferred_currency_count: 1, transaction_count: 14, ...summaryOverrides,
    },
    out_of_scope: [{ currency: "USD", count: 2 }, { currency: null, count: 1 }],
    categories: [{ category_id: "c1", category_name: "Food", bucket: "category", gross_expense: 190.25,
      refunds: 20, net_spending: 170.25, expense_count: 3, refund_count: 1, share_of_gross_percent: 86.4 }],
  });
}

function dashboard(monthOverrides: Record<string, unknown> = {}): DashboardData {
  return {
    ok: true, hasPlaidItems: true, currency: "CAD", timeZone: "America/Vancouver", month: "2026-12",
    todayDate: "2026-12-31", monthReport: report(monthOverrides),
    todayReport: report({ net_spending: 50.25, gross_expense: 50.25, refunds: 0 }),
    recentTransactions: [], accounts: [],
  };
}

describe("Dashboard figures (FC1-B05, disclosures)", () => {
  it("shows net spending as a positive magnitude with the reporting scope", () => {
    const out = render(createElement(DashboardClient, { initialValue: dashboard() }));
    expect(out).toContain("THIS MONTH NET SPENDING $189.25");
    expect(out).not.toContain("-$189.25");
    expect(out).toContain("MONTHLY INCOME $1,000.00");
    expect(out).toContain("INCOME − SPENDING +$810.75");
    expect(out).toContain("Totals in CAD · dates by posted date in America/Vancouver");
  });

  it("keeps a legitimately negative net spending and explains it", () => {
    const out = render(createElement(DashboardClient, { initialValue: dashboard({ net_spending: -31, income_minus_spending: 1031 }) }));
    expect(out).toContain("THIS MONTH NET SPENDING -$31.00 Refunds exceed spending");
  });

  it("discloses unclassified, transfers, pending and other currencies", () => {
    const out = render(createElement(DashboardClient, { initialValue: dashboard() }));
    expect(out).toContain("Currency inferred from account records for 1 transaction");
    expect(out).toContain("2 unclassified transactions excluded from income and spending (in $15.00, out $200.00)");
    expect(out).toContain("1 classification conflict with the amount direction");
    expect(out).toContain("3 transfers excluded from income and spending");
    expect(out).toContain("2 of them are credit-card payments inferred automatically");
    expect(out).toContain("Includes 1 pending transaction");
    expect(out).toContain("Not included (other currencies, never converted): USD 2, unknown currency 1");
    expect(renderToStaticMarkup(createElement(DashboardClient, { initialValue: dashboard() })))
      .toContain('href="/transactions?month=2026-12&amp;type=unclassified&amp;currency=CAD"');
  });
});

function budget(overrides: Partial<BudgetUsage>): BudgetUsage {
  return {
    id: "b1", month: "2026-12-01", currency: "CAD", amount: 4.76, categoryId: "c1", categoryName: "Food",
    categoryKind: "expense", spent: 4.76, grossExpense: 4.76, refunds: 0, remaining: 0, percentUsed: 100,
    isOverBudget: false, pendingCount: 0, unclassifiedCount: 0, unclassifiedOutflow: 0, ...overrides,
  };
}
const card = (b: BudgetUsage) => renderToStaticMarkup(createElement(BudgetCard, { budget: b, onEditClick: () => {}, onDeleteClick: () => {} }));

describe("Budget card uses the SQL decision and bounds only the bar", () => {
  it("exactly spent is not over budget", () => {
    const html = card(budget({}));
    expect(text(html)).not.toContain("Over Spending");
    expect(html).toContain("width:100%");
  });

  it("one cent over is over budget; the bar is clamped, the amount is not", () => {
    const html = card(budget({ spent: 4.77, grossExpense: 4.77, remaining: -0.01, isOverBudget: true }));
    expect(text(html)).toContain("Over Spending");
    expect(text(html)).toContain("$4.77 / $4.76");
    expect(html).toContain("width:100%");
  });

  it("negative usage (refunds exceed spending) shows the real amount and an empty bar", () => {
    const html = card(budget({ amount: 20, spent: -5, grossExpense: 5, refunds: 10, remaining: 25, percentUsed: -25 }));
    expect(text(html)).toContain("-$5.00 / $20.00");
    expect(text(html)).toContain("$5.00 spent − $10.00 refunds");
    expect(html).toContain("width:0%");
  });

  it("formats in the budget's own currency", () => {
    expect(text(card(budget({ currency: "JPY", amount: 5000, spent: 1234, grossExpense: 1234, remaining: 3766, percentUsed: 24 }))))
      .toContain("JP¥1,234 / JP¥5,000");
  });
});
