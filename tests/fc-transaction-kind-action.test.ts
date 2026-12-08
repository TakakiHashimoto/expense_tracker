// FC: user kind override Server Action and sync payload currency (FC1-B02, R2).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Transaction } from "plaid";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), client: vi.fn(), roleClient: vi.fn(), revalidate: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.client }));
vi.mock("@/lib/supabase/server-role", () => ({ createServerRoleClient: mocks.roleClient }));
vi.mock("@/lib/getUser", () => ({ grabUser: async () => ({ id: "user" }) }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));

import { updateTransactionKind } from "@/features/transactions/server-actions";
import { persistSyncResult } from "@/features/plaid/server/db";

function fixtureClient() {
  return createClient("https://supabase.invalid", "fixture", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: mocks.fetch },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.client.mockReturnValue(fixtureClient());
  mocks.roleClient.mockReturnValue(fixtureClient());
});
afterEach(() => vi.restoreAllMocks());

describe("updateTransactionKind", () => {
  it.each(["transfer", "expense", "refund", "income", "unknown"])(
    "writes only the override column (%s), scoped to owner and active row",
    async (kind) => {
      mocks.fetch.mockResolvedValue(Response.json([{ id: "tx" }]));
      await expect(updateTransactionKind({ transactionId: "tx", kind })).resolves.toEqual({ ok: true });
      const [url, init] = mocks.fetch.mock.calls[0];
      expect(init.method).toBe("PATCH");
      expect(url).toContain("/transactions?");
      expect(url).toContain("user_id=eq.user");
      expect(url).toContain("id=eq.tx");
      expect(url).toContain("is_removed=eq.false");
      expect(url).toContain("select=id");
      expect(JSON.parse(init.body)).toEqual({ transaction_kind_override: kind });
      expect(mocks.revalidate.mock.calls.map(([path]) => path)).toEqual([
        "/transactions/tx", "/transactions", "/dashboard", "/budgets",
      ]);
    },
  );

  it("resets to automatic with null", async () => {
    mocks.fetch.mockResolvedValue(Response.json([{ id: "tx" }]));
    await expect(updateTransactionKind({ transactionId: "tx", kind: null })).resolves.toEqual({ ok: true });
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toEqual({ transaction_kind_override: null });
  });

  it.each(["INCOME", "spending", "", undefined, 1, { kind: "income" }, "__proto__"])(
    "rejects invalid kind %j without a database call",
    async (kind) => {
      await expect(updateTransactionKind({ transactionId: "tx", kind })).resolves.toMatchObject({
        ok: false, code: "INVALID_KIND",
      });
      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(mocks.revalidate).not.toHaveBeenCalled();
    },
  );

  it.each(["", "   ", null, 5])("rejects invalid transaction id %j without a database call", async (transactionId) => {
    await expect(updateTransactionKind({ transactionId, kind: "expense" })).resolves.toMatchObject({ ok: false });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each(["removed", "nonexistent", "cross-user"])("reports zero affected rows (%s) as unavailable", async () => {
    mocks.fetch.mockResolvedValue(Response.json([]));
    await expect(updateTransactionKind({ transactionId: "tx", kind: "expense" })).resolves.toMatchObject({
      ok: false, code: "UNAVAILABLE",
    });
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });

  it("maps the database sign guard (23514) to a conflict", async () => {
    mocks.fetch.mockResolvedValue(Response.json({ code: "23514", message: "kind does not match" }, { status: 400 }));
    await expect(updateTransactionKind({ transactionId: "tx", kind: "income" })).resolves.toMatchObject({
      ok: false, code: "SIGN_CONFLICT",
    });
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });

  it("maps the removed-row guard (55000) to unavailable", async () => {
    mocks.fetch.mockResolvedValue(Response.json({ code: "55000", message: "removed" }, { status: 400 }));
    await expect(updateTransactionKind({ transactionId: "tx", kind: "expense" })).resolves.toMatchObject({
      ok: false, code: "UNAVAILABLE",
    });
  });

  it("throws a generic error for other database failures without leaking details", async () => {
    mocks.fetch.mockResolvedValue(Response.json({ code: "42501", message: "permission denied for column amount" }, { status: 403 }));
    await expect(updateTransactionKind({ transactionId: "tx", kind: "expense" })).rejects.toThrow(
      /^Failed to update transaction kind$/,
    );
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });
});

describe("sync payload transaction currency (R2)", () => {
  const args = { userId: "user", itemUuid: "item", leaseToken: "token", expectedCursor: "old",
    cursor: "new", added: [], modified: [], removed: [] };
  function tx(extra: Partial<Transaction>): Transaction {
    return { transaction_id: "t", account_id: "a", amount: 12.5, pending: false,
      pending_transaction_id: null, date: "2026-12-01", name: "Synthetic", ...extra } as Transaction;
  }

  beforeEach(() => mocks.fetch.mockResolvedValue(new Response(null, { status: 204 })));

  it("forwards the provider ISO and unofficial codes per transaction", async () => {
    await persistSyncResult({ ...args,
      added: [tx({ iso_currency_code: "USD", unofficial_currency_code: null })],
      modified: [tx({ transaction_id: "u", iso_currency_code: null, unofficial_currency_code: "DOGE" })],
    });
    const body = JSON.parse(mocks.fetch.mock.calls[0][1].body);
    expect(body.p_added[0]).toMatchObject({ iso_currency_code: "USD", unofficial_currency_code: null, amount: -12.5 });
    expect(body.p_modified[0]).toMatchObject({ iso_currency_code: null, unofficial_currency_code: "DOGE" });
  });

  it("sends explicit nulls (unknown currency), never a CAD default", async () => {
    await persistSyncResult({ ...args, added: [tx({})] });
    const added = JSON.parse(mocks.fetch.mock.calls[0][1].body).p_added[0];
    expect(added).toHaveProperty("iso_currency_code", null);
    expect(added).toHaveProperty("unofficial_currency_code", null);
  });

  it("forwards raw PFC for SQL classification and does not send a kind", async () => {
    const pfc = { primary: "LOAN_PAYMENTS", detailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", confidence_level: "VERY_HIGH" };
    await persistSyncResult({ ...args, added: [tx({ personal_finance_category: pfc } as Partial<Transaction>)] });
    const added = JSON.parse(mocks.fetch.mock.calls[0][1].body).p_added[0];
    expect(added.raw_category).toEqual(pfc);
    expect(added).not.toHaveProperty("auto_transaction_kind");
    expect(added).not.toHaveProperty("transaction_kind_override");
  });
});
