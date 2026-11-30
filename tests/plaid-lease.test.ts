import { expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { unlockLease } from "@/features/plaid/server/unlockRelase";
import { aquireSyncLease } from "@/features/plaid/server/syncLease";

function database(data: unknown = null, error: unknown = null) {
  const chain = {
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    neq: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data, error }),
    then: (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data, error }).then(resolve),
  };

  const from = vi.fn().mockReturnValue(chain);

  return { chain, from, supabase: { from } as unknown as SupabaseClient };
}

const identity = { plaidItemUuid: "item", userId: "user" };

it("scopes release to the original token as well as user and Item", async () => {
  const db = database();

  await unlockLease({ ...identity, token: "old-token", supabase: db.supabase });

  expect(db.from).toHaveBeenCalledWith("plaid_items");

  expect(db.chain.update).toHaveBeenCalledWith({
    sync_lock_token: null,
    sync_lock_expires_at: null,
  });

  expect(db.chain.eq.mock.calls).toEqual([
    ["id", "item"],
    ["user_id", "user"],
    ["sync_lock_token", "old-token"],
  ]);
});

it("propagates release errors", async () => {
  const error = { code: "23514" };

  await expect(
    unlockLease({
      ...identity,
      token: "old-token",
      supabase: database(null, error).supabase,
    }),
  ).rejects.toMatchObject({ cause: error });
});

it.each([
  { data: null, loginRequired: false },
  { data: { transactions_cursor: null, status: "active", last_sync_error: null, plaid_item_id: "provider-item" }, loginRequired: false },
  { data: { transactions_cursor: "cursor-X", status: "active", last_sync_error: "SYNC_FAILED", plaid_item_id: "provider-item" }, loginRequired: false },
  { data: { transactions_cursor: "cursor-X", status: "error", last_sync_error: "ITEM_LOGIN_REQUIRED", plaid_item_id: "provider-item" }, loginRequired: true },
  { data: { transactions_cursor: "cursor-X", status: "error", last_sync_error: "SYNC_FAILED", plaid_item_id: "provider-item" }, loginRequired: false },
  { data: { transactions_cursor: "cursor-X", status: "active", last_sync_error: "ITEM_LOGIN_REQUIRED", plaid_item_id: "provider-item" }, loginRequired: false },
])("returns the cursor and recovery state from the acquired row: %j", async ({ data, loginRequired }) => {
  const db = database(data);

  const result = await aquireSyncLease({ ...identity, supabase: db.supabase });

  expect(db.chain.eq.mock.calls).toEqual([
    ["id", "item"],
    ["user_id", "user"],
  ]);

  expect(db.chain.neq).toHaveBeenCalledExactlyOnceWith("status", "revoked");

  expect(db.chain.or).toHaveBeenCalledWith(
    expect.stringContaining(
      "sync_lock_expires_at.is.null,sync_lock_expires_at.lt.",
    ),
  );

  expect(db.chain.select).toHaveBeenCalledExactlyOnceWith(
    "transactions_cursor, status, last_sync_error, plaid_item_id",
  );

  expect(db.chain.maybeSingle).toHaveBeenCalledTimes(1);

  if (data) {
    expect(result).toEqual({
      acquired: true,
      token: db.chain.update.mock.calls[0][0].sync_lock_token,
      cursor: data.transactions_cursor,
      providerItemId: data.plaid_item_id,
      loginRequired,
    });
  } else {
    expect(result).toEqual({ acquired: false });
  }
});

it("propagates acquisition errors instead of reporting a busy or acquired lease", async () => {
  const error = { code: "42501" };
  const db = database(null, error);
  await expect(aquireSyncLease({ ...identity, supabase: db.supabase }))
    .rejects.toMatchObject({ message: "Failed to acquire Plaid sync lease", cause: error });
  expect(db.chain.maybeSingle).toHaveBeenCalledOnce();
});
