import { expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { unlockLease } from "@/features/plaid/server/unlockRelase";
import { aquireSyncLease } from "@/features/plaid/server/syncLease";

// PostgREST array representation: the awaited builder resolves the SDK envelope.
function database(data: unknown = [], error: unknown = null, status = 200) {
  const chain = {
    retry: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    neq: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn(),
    then: (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data, error, status }).then(resolve),
  };

  const from = vi.fn().mockReturnValue(chain);

  return { chain, from, supabase: { from } as unknown as SupabaseClient };
}

const identity = { plaidItemUuid: "item", userId: "user" };
const rejection = { code: "42501", message: "permission denied", details: null, hint: null };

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
  expect(db.chain.retry).toHaveBeenCalledExactlyOnceWith(false);
  expect(db.chain.maybeSingle).not.toHaveBeenCalled();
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

const row = (fields: Record<string, unknown>, token: string) => ({
  id: "item", user_id: "user", sync_lock_token: token, ...fields,
});
it.each([
  { fields: null, loginRequired: false },
  { fields: { transactions_cursor: null, status: "active", last_sync_error: null, plaid_item_id: "provider-item" }, loginRequired: false },
  { fields: { transactions_cursor: "cursor-X", status: "active", last_sync_error: "SYNC_FAILED", plaid_item_id: "provider-item" }, loginRequired: false },
  { fields: { transactions_cursor: "cursor-X", status: "error", last_sync_error: "ITEM_LOGIN_REQUIRED", plaid_item_id: "provider-item" }, loginRequired: true },
  { fields: { transactions_cursor: "cursor-X", status: "error", last_sync_error: "SYNC_FAILED", plaid_item_id: "provider-item" }, loginRequired: false },
  { fields: { transactions_cursor: "cursor-X", status: "active", last_sync_error: "ITEM_LOGIN_REQUIRED", plaid_item_id: "provider-item" }, loginRequired: false },
])("returns the cursor and recovery state from the acquired row: %j", async ({ fields, loginRequired }) => {
  const token = "attempted-token";
  const db = database(fields ? [row(fields, token)] : []);

  const result = await aquireSyncLease({ ...identity, token, supabase: db.supabase });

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
    "id, user_id, sync_lock_token, transactions_cursor, status, last_sync_error, plaid_item_id",
  );
  expect(db.chain.update.mock.calls[0][0].sync_lock_token).toBe(token);
  expect(db.chain.retry).toHaveBeenCalledExactlyOnceWith(false);
  expect(db.chain.maybeSingle).not.toHaveBeenCalled();

  if (fields) {
    expect(result).toEqual({
      acquired: true,
      token,
      cursor: fields.transactions_cursor,
      providerItemId: fields.plaid_item_id,
      loginRequired,
    });
  } else {
    expect(result).toEqual({ acquired: false });
  }
});

it("propagates a confirmed acquisition rejection instead of reporting a busy or acquired lease", async () => {
  const db = database(null, rejection, 403);
  await expect(aquireSyncLease({ ...identity, supabase: db.supabase }))
    .rejects.toMatchObject({ name: "LeaseAcquisitionRejectedError", message: "Failed to acquire Plaid sync lease", cause: rejection });
});

const validFields = { transactions_cursor: "c", status: "active", last_sync_error: null, plaid_item_id: "provider-item" };
it.each([
  { name: "empty 2xx body (data=null)", data: null, status: 200 },
  { name: "204 without representation", data: null, status: 204 },
  { name: "201 status", data: [row(validFields, "t")], status: 201 },
  { name: "single object instead of array", data: row(validFields, "t"), status: 200 },
  { name: "two rows", data: [row(validFields, "t"), row(validFields, "t")], status: 200 },
  { name: "non-object row", data: ["item"], status: 200 },
  { name: "wrong Item id", data: [{ ...row(validFields, "t"), id: "other" }], status: 200 },
  { name: "wrong user", data: [{ ...row(validFields, "t"), user_id: "other" }], status: 200 },
  { name: "other token", data: [row(validFields, "other-token")], status: 200 },
  { name: "cursor type", data: [row({ ...validFields, transactions_cursor: 7 }, "t")], status: 200 },
  { name: "revoked status", data: [row({ ...validFields, status: "revoked" }, "t")], status: 200 },
  { name: "unknown status", data: [row({ ...validFields, status: "paused" }, "t")], status: 200 },
  { name: "missing provider Item", data: [row({ ...validFields, plaid_item_id: "" }, "t")], status: 200 },
  { name: "missing nullable field", data: [row({ transactions_cursor: "c", status: "active", plaid_item_id: "p" }, "t")], status: 200 },
  { name: "transport error", data: null, status: 0, error: { message: "FetchError", details: "", hint: "", code: "" } },
  { name: "gateway error", data: null, status: 502, error: { message: "bad gateway" } },
])("M4 an unverifiable acquisition representation is unconfirmed, never busy: $name", async ({ data, status, error }) => {
  const db = database(data, error ?? null, status);
  await expect(aquireSyncLease({ ...identity, token: "t", supabase: db.supabase }))
    .rejects.toMatchObject({ name: "LeaseAcquisitionUnconfirmedError" });
});

it.each([
  { data: [{}], status: 200 }, { data: [{ id: "other-item" }], status: 200 },
  { data: undefined, status: 200 }, { data: null, status: 200 }, { data: [], status: 204 },
  { data: [{ id: "item" }], status: 0 }, { data: { id: "item" }, status: 200 },
  { data: [{ id: "item" }, { id: "item" }], status: 200 },
])("does not confirm an ambiguous unlock representation %j", async ({ data, status }) => {
  const db = database([], null, status);
  // Pass data (including undefined) through verbatim; the helper defaults it.
  db.chain.then = (resolve: (value: unknown) => unknown) => Promise.resolve({ data, error: null, status }).then(resolve);
  await expect(unlockLease({ ...identity, token: "attempt", supabase: db.supabase }))
    .rejects.toThrow("Plaid lease release outcome is unconfirmed");
});
it.each([true, false])("confirms conditional unlock only from a valid representation: %s", async (released) => {
  const db = database(released ? [{ id: "item" }] : []);
  await expect(unlockLease({ ...identity, token: "attempt", supabase: db.supabase })).resolves.toBe(released);
});
