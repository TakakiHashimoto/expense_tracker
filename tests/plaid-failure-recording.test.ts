import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { recordSyncFailure } from "@/features/plaid/server/recordSyncFailure";
import { recordItemError } from "@/features/plaid/server/recordItemError";
import { SyncFailureError } from "@/features/plaid/server/syncFailureError";
import { sensitiveError } from "./fixtures";

const identity = { userId: "user", plaidItemUuid: "item" };
const failure = {
  ...identity,
  leaseToken: "original-token",
  expectedCursor: "original-cursor",
  errorCode: "ITEM_LOGIN_REQUIRED",
  requiresUpdate: true,
};
const client = (value: unknown) => value as SupabaseClient;
afterEach(() => vi.restoreAllMocks());

it.each([true, false])(
  "forwards the acquired fence and returns %s",
  async (data) => {
    const rpc = vi.fn().mockReturnValue({ retry: vi.fn().mockResolvedValue({ data, error: null, status: 200 }) });
    expect(
      await recordSyncFailure({ ...failure, supabase: client({ rpc }) }),
    ).toBe(data);
    expect(rpc).toHaveBeenCalledExactlyOnceWith("record_plaid_sync_failure", {
      p_user_id: "user",
      p_item_id: "item",
      p_lease_token: "original-token",
      p_expected_cursor: "original-cursor",
      p_error_code: "ITEM_LOGIN_REQUIRED",
      p_requires_update: true,
    });
  },
);
it("preserves a null cursor", async () => {
  const rpc = vi.fn().mockReturnValue({ retry: vi.fn().mockResolvedValue({ data: true, error: null, status: 200 }) });
  await recordSyncFailure({
    ...failure,
    expectedCursor: null,
    supabase: client({ rpc }),
  });
  expect(rpc.mock.calls[0][1].p_expected_cursor).toBeNull();
});
it.each([
  ...[null, undefined, "true", 1, {}, []].map((data) => ({ data, status: 200 })),
  // M4: a boolean is only an acknowledgement on HTTP 200.
  { data: true, status: 204 }, { data: false, status: 201 }, { data: true, status: 0 }, { data: false, status: undefined },
])(
  "rejects an unexpected RPC response: %j",
  async ({ data, status }) => {
    const rpc = vi.fn().mockReturnValue({ retry: vi.fn().mockResolvedValue({ data, error: null, status }) });
    await expect(
      recordSyncFailure({ ...failure, supabase: client({ rpc }) }),
    ).rejects.toThrow("Invalid sync failure RPC response");
  },
);
it("preserves database errors and leaves logging to the worker without raw output", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const error = sensitiveError();
  const rpc = vi.fn().mockReturnValue({ retry: vi.fn().mockResolvedValue({ data: null, error }) });
  await expect(
    recordSyncFailure({ ...failure, supabase: client({ rpc }) }),
  ).rejects.toMatchObject({ cause: error });
  expect(log).not.toHaveBeenCalled();
});
it.each(["recorded", "skipped", "failed"] as const)(
  "preserves the original error and %s outcome",
  (status) => {
    const originalError = sensitiveError();
    const error = new SyncFailureError(originalError, status);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(SyncFailureError);
    expect(error.originalError).toBe(originalError);
    expect(error.cause).toBe(originalError);
    expect(error.recordingStatus).toBe(status);
  },
);

// PostgREST array representation of the conditional UPDATE ... RETURNING id.
function itemClient(data: unknown, error: unknown = null, status = 200) {
  const chain = {
    retry: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    neq: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn(),
    then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data, error, status }).then(resolve),
  };
  const from = vi.fn().mockReturnValue(chain);
  return { chain, from, supabase: client({ from }) };
}
it.each([{ data: [{ id: "item" }] }, { data: [] }])(
  "records only scoped, non-revoked Item errors: %j",
  async ({ data }) => {
    const db = itemClient(data);
    expect(await recordItemError({ ...identity, supabase: db.supabase })).toBe(
      data.length === 1,
    );
    expect(db.chain.maybeSingle).not.toHaveBeenCalled();
    expect(db.from).toHaveBeenCalledWith("plaid_items");
    expect(db.chain.eq.mock.calls).toEqual([
      ["user_id", "user"],
      ["id", "item"],
    ]);
    expect(db.chain.neq).toHaveBeenCalledWith("status", "revoked");
    expect(db.chain.update).toHaveBeenCalledWith({
      last_sync_status: "failed",
      last_sync_error: "ITEM_LOGIN_REQUIRED",
      status: "error",
      updated_at: expect.any(String),
      sync_lock_token: null,
      sync_lock_expires_at: null,
    });
  },
);
it.each([
  { data: null, status: 200 }, { data: null, status: 204 }, { data: { id: "item" }, status: 200 },
  { data: [{ id: "other" }], status: 200 }, { data: [{ id: "item" }, { id: "item" }], status: 200 },
  { data: [{ id: "item" }], status: 201 },
])("M4 a malformed Item error acknowledgement is unconfirmed, never 'not recorded': %j", async ({ data, status }) => {
  await expect(recordItemError({ ...identity, supabase: itemClient(data, null, status).supabase }))
    .rejects.toMatchObject({ name: "DatabaseOutcomeUnconfirmedError" });
});
it("propagates Item write errors for sanitized webhook logging", async () => {
  const error = sensitiveError();
  const db = itemClient(null, error);
  await expect(
    recordItemError({ ...identity, supabase: db.supabase }),
  ).rejects.toMatchObject({ cause: error });
});

// Source-only migration review: this does not execute SQL or establish runtime
// privileges/concurrency. Preserve every existing fence and ACL statement.
it("replaces the failure RPC with only the sticky login-required state change", () => {
  const previous = readFileSync("supabase/migrations/20261125180944_fence_plaid_sync_failure.sql", "utf8");
  const migration = readFileSync("supabase/migrations/20261128201742_preserve_plaid_login_required_state.sql", "utf8");
  const expected = previous
    .replace("CREATE FUNCTION public.record_plaid_sync_failure(", "CREATE OR REPLACE FUNCTION public.record_plaid_sync_failure(")
    .replace("last_sync_error = p_error_code,", `last_sync_error = CASE
      WHEN i.status = 'error'
      AND i.last_sync_error = 'ITEM_LOGIN_REQUIRED'
      THEN i.last_sync_error
      ELSE p_error_code
    END,`);
  expect(migration.trim()).toBe(expected.trim());
});
