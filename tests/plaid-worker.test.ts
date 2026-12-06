import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PlaidApi } from "plaid";
import { sensitiveError, sentinels } from "./fixtures";
import {
  AccountFencingRejectedError,
  AccountCommitUnconfirmedError,
} from "@/features/plaid/server/rpcCommitOutcome";

const mocks = vi.hoisted(() => ({
  acquire: vi.fn(),
  itemGet: vi.fn(),
  sync: vi.fn(),
  fetch: vi.fn(),
  accounts: vi.fn(),
  commit: vi.fn(),
  record: vi.fn(),
  release: vi.fn(),
}));
vi.mock("@/features/plaid/server/syncLease", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  aquireSyncLease: mocks.acquire,
}));
vi.mock("@/features/plaid/server/sync", () => ({
  syncTransactions: mocks.sync,
}));
vi.mock("@/features/plaid/server/accounts", () => ({
  fetchPlaidAccounts: mocks.fetch,
}));
vi.mock("@/features/plaid/server/persitstPlaidAccounts", () => ({
  persistPlaidAccounts: mocks.accounts,
}));
vi.mock("@/features/plaid/server/db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  persistSyncResult: mocks.commit,
}));
vi.mock("@/features/plaid/server/recordSyncFailure", () => ({
  recordSyncFailure: mocks.record,
}));
vi.mock("@/features/plaid/server/unlockRelase", () => ({
  unlockLease: mocks.release,
}));
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";
import { SyncFailureError } from "@/features/plaid/server/syncFailureError";
import { SyncCommitUnconfirmedError } from "@/features/plaid/server/db";

const args = {
  supabase: {} as SupabaseClient,
  plaidClient: { itemGet: mocks.itemGet } as unknown as PlaidApi,
  userId: "user",
  plaidItemUuid: "item",
  accessToken: sentinels[0],
  refreshAccount: true,
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.acquire.mockResolvedValue({
    acquired: true,
    token: "original-token",
    cursor: "original-cursor",
    providerItemId: "provider-item",
    loginRequired: false,
  });
  mocks.sync.mockResolvedValue({
    added: [],
    modified: [],
    removed: [],
    cursor: "next-cursor",
  });
  mocks.fetch.mockResolvedValue([]);
  mocks.record.mockResolvedValue(true);
});
afterEach(() => vi.restoreAllMocks());

it("commits with the acquired fence, never records failure on success, and releases", async () => {
  expect(await syncPlaidItem(args)).toEqual({
    status: "synced",
    addedCount: 0,
    modifiedCount: 0,
    removedCount: 0,
  });
  expect(mocks.commit).toHaveBeenCalledWith(
    expect.objectContaining({
      leaseToken: "original-token",
      expectedCursor: "original-cursor",
    }),
  );
  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.release).toHaveBeenCalledExactlyOnceWith({
    supabase: args.supabase,
    userId: "user",
    plaidItemUuid: "item",
    token: "original-token",
  });
});
it("does nothing after a busy lease", async () => {
  mocks.acquire.mockResolvedValue({ acquired: false });
  expect(await syncPlaidItem(args)).toEqual({ status: "busy" });
  for (const fn of [mocks.sync, mocks.record, mocks.release])
    expect(fn).not.toHaveBeenCalled();
});
it("preserves an ambiguous acquisition failure and conditionally releases only its attempted token", async () => {
  const error = sensitiveError();
  mocks.acquire.mockRejectedValue(error);
  await expect(syncPlaidItem(args)).rejects.toBe(error);
  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.release).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    token: mocks.acquire.mock.calls[0][0].token, userId: "user", plaidItemUuid: "item",
  }));
});
it("M4 a confirmed PostgREST acquisition rejection wrote nothing and needs no conditional release", async () => {
  const { LeaseAcquisitionRejectedError } = await import("@/features/plaid/server/syncLease");
  const error = new LeaseAcquisitionRejectedError({ code: "42501" });
  mocks.acquire.mockRejectedValue(error);
  await expect(syncPlaidItem(args)).rejects.toBe(error);
  expect(mocks.release).not.toHaveBeenCalled();
  expect(mocks.record).not.toHaveBeenCalled();
});
it.each([true, false, "error"])(
  "propagates recording outcome %s and original error",
  async (outcome) => {
    const original = sensitiveError("ITEM_LOGIN_REQUIRED");
    mocks.sync.mockRejectedValue(original);
    if (outcome === "error")
      mocks.record.mockRejectedValue(
        new Error("record failure", {
          cause: { code: "23514", details: sentinels },
        }),
      );
    else mocks.record.mockResolvedValue(outcome);
    const error = await syncPlaidItem(args).catch((e) => e);
    expect(error).toBeInstanceOf(SyncFailureError);
    expect(error.originalError).toBe(original);
    expect(error.cause).toBe(original);
    expect(error.recordingStatus).toBe(
      outcome === true ? "recorded" : outcome === false ? "skipped" : "failed",
    );
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith({
      supabase: args.supabase,
      userId: "user",
      plaidItemUuid: "item",
      leaseToken: "original-token",
      expectedCursor: "original-cursor",
      errorCode: "ITEM_LOGIN_REQUIRED",
      requiresUpdate: true,
    });
    expect(mocks.record.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.release.mock.invocationCallOrder[0],
    );
    if (outcome === "error") {
      const recordingLogs = vi
        .mocked(console.error)
        .mock.calls.filter(
          ([entry]) => entry.operation === "record_sync_failure",
        );
      expect(recordingLogs).toHaveLength(1);
      expect(recordingLogs[0][0].code).toBe("23514");
    }
    for (const secret of sentinels)
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
        secret,
      );
  },
);
it.each(["sync", "fetch", "accounts", "commit"] as const)(
  "records generic failure at %s",
  async (stage) => {
    mocks[stage].mockRejectedValue(new Error("fixture"));
    await expect(syncPlaidItem(args)).rejects.toMatchObject({
      recordingStatus: "recorded",
    });
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({
        errorCode: "SYNC_FAILED",
        requiresUpdate: false,
      }),
    );
    expect(mocks.release).toHaveBeenCalledOnce();
  },
);
it("waits for failure recording before releasing the lease", async () => {
  let finish!: (value: boolean) => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  mocks.sync.mockRejectedValue(new Error("fixture"));
  mocks.record.mockImplementation(() => {
    entered();
    return new Promise<boolean>((resolve) => {
      finish = resolve;
    });
  });
  const pending = syncPlaidItem(args).catch((error) => error);
  await started;
  expect(mocks.release).not.toHaveBeenCalled();
  finish(false);
  expect((await pending).recordingStatus).toBe("skipped");
  expect(mocks.release).toHaveBeenCalledOnce();
});
it("forwards a null lease cursor and can skip account refresh", async () => {
  mocks.acquire.mockResolvedValue({
    acquired: true,
    token: "original-token",
    cursor: null,
    providerItemId: "provider-item",
    loginRequired: false,
  });
  mocks.commit.mockRejectedValue(new Error("fixture"));
  await expect(
    syncPlaidItem({ ...args, refreshAccount: false }),
  ).rejects.toMatchObject({ recordingStatus: "recorded" });
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.record).toHaveBeenCalledWith(
    expect.objectContaining({ expectedCursor: null }),
  );
});
it("does not overwrite a possibly committed sync when its RPC response is lost", async () => {
  const error = new SyncCommitUnconfirmedError(sensitiveError());
  mocks.commit.mockRejectedValue(error);
  await expect(syncPlaidItem(args)).rejects.toMatchObject({
    originalError: error,
    recordingStatus: "failed",
  });
  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.release).toHaveBeenCalledOnce();
});
it.each([true, false])(
  "release/logging failure cannot mask sync success=%s",
  async (success) => {
    const original = sensitiveError();
    if (!success) mocks.sync.mockRejectedValue(original);
    mocks.release.mockRejectedValue(sensitiveError());
    vi.mocked(console.error).mockImplementation(() => {
      throw new Error("logging sink failed");
    });
    if (success) {
      await expect(syncPlaidItem(args)).resolves.toMatchObject({
        status: "synced",
      });
      expect(mocks.record).not.toHaveBeenCalled();
    } else {
      await expect(syncPlaidItem(args)).rejects.toMatchObject({
        originalError: original,
      });
    }
  },
);

it("passes the original lease to account persistence", async () => {
  await syncPlaidItem(args);

  expect(mocks.accounts).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      leaseToken: "original-token",
      expectedCursor: "original-cursor",
    }),
  );
});

it("refreshes accounts first when requested", async () => {
  await syncPlaidItem({ ...args, refreshAccountsFirst: true });

  expect(mocks.accounts.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.sync.mock.invocationCallOrder[0],
  );

  expect(mocks.acquire).toHaveBeenCalledOnce();
  expect(mocks.release).toHaveBeenCalledOnce();
});

it("preserves normal sync ordering by default", async () => {
  await syncPlaidItem(args);

  expect(mocks.sync.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.accounts.mock.invocationCallOrder[0],
  );
});

it("does not fetch or persist accounts when lease is busy", async () => {
  mocks.acquire.mockResolvedValue({ acquired: false });

  await expect(
    syncPlaidItem({ ...args, refreshAccountsFirst: true }),
  ).resolves.toEqual({ status: "busy" });

  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.accounts).not.toHaveBeenCalled();
  expect(mocks.sync).not.toHaveBeenCalled();
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.release).not.toHaveBeenCalled();
});

it("stops after account fencing rejection", async () => {
  const original = new AccountFencingRejectedError();

  mocks.accounts.mockRejectedValue(original);

  await expect(
    syncPlaidItem({ ...args, refreshAccountsFirst: true }),
  ).rejects.toMatchObject({
    originalError: original,
    recordingStatus: "skipped",
    accountRefreshStatus: "not_completed",
  });

  expect(mocks.sync).not.toHaveBeenCalled();
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.release).toHaveBeenCalledOnce();
});

it("stops after an unconfirmed account commit", async () => {
  const original = new AccountCommitUnconfirmedError(
    new Error("Connection lost"),
  );

  mocks.accounts.mockRejectedValue(original);

  await expect(
    syncPlaidItem({ ...args, refreshAccountsFirst: true }),
  ).rejects.toMatchObject({
    originalError: original,
    recordingStatus: "failed",
    accountRefreshStatus: "unconfirmed",
  });

  expect(mocks.sync).not.toHaveBeenCalled();
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.release).toHaveBeenCalledOnce();
});

it("preserves account success when transaction fetch fails", async () => {
  mocks.sync.mockRejectedValue(new Error("Transaction fetch failed"));

  await expect(
    syncPlaidItem({ ...args, refreshAccountsFirst: true }),
  ).rejects.toMatchObject({
    accountRefreshStatus: "succeeded",
    recordingStatus: "recorded",
  });

  expect(mocks.accounts).toHaveBeenCalledOnce();
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.record).toHaveBeenCalledOnce();
  expect(mocks.release).toHaveBeenCalledOnce();
});

it("preserves account success when transaction commit is unconfirmed", async () => {
  const original = new SyncCommitUnconfirmedError(new Error("Connection lost"));

  mocks.commit.mockRejectedValue(original);

  await expect(syncPlaidItem(args)).rejects.toMatchObject({
    originalError: original,
    accountRefreshStatus: "succeeded",
    recordingStatus: "failed",
  });

  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.release).toHaveBeenCalledOnce();
});

it("forwards a null cursor to account persistence", async () => {
  mocks.acquire.mockResolvedValue({
    acquired: true,
    token: "original-token",
    cursor: null,
    providerItemId: "provider-item",
    loginRequired: false,
  });

  await syncPlaidItem(args);

  expect(mocks.accounts).toHaveBeenCalledWith(
    expect.objectContaining({
      leaseToken: "original-token",
      expectedCursor: null,
    }),
  );
});

// These tests exercise the real worker and error classification. Provider and
// database transports are mocked; they do not prove PostgreSQL lock behavior.
describe("Item state recovery", () => {
  const healthy = { data: { item: { item_id: "provider-item", error: null } } };
  const stillRequired = {
    data: { item: { item_id: "provider-item", error: { error_code: "ITEM_LOGIN_REQUIRED", error_message: sentinels.join(" ") } } },
  };
  beforeEach(() => {
    mocks.acquire.mockResolvedValue({
      acquired: true, token: "original-token", cursor: "original-cursor",
      providerItemId: "provider-item", loginRequired: true,
    });
    mocks.itemGet.mockResolvedValue(healthy);
  });
  afterEach(() => {
    // W14/W15: every acquired recovery exit uses the ORIGINAL fence, and logs
    // never include provider responses, credentials, or financial payloads.
    expect(mocks.release).toHaveBeenCalledExactlyOnceWith({
      supabase: args.supabase, userId: "user", plaidItemUuid: "item", token: "original-token",
    });
    for (const secret of sentinels) {
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(secret);
    }
  });
  function noFinancialWork() {
    for (const fn of [mocks.sync, mocks.fetch, mocks.accounts, mocks.commit]) {
      expect(fn).not.toHaveBeenCalled();
    }
  }
  function recorded(errorCode = "SYNC_FAILED", requiresUpdate = false) {
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith({
      supabase: args.supabase, userId: "user", plaidItemUuid: "item",
      leaseToken: "original-token", expectedCursor: "original-cursor", errorCode, requiresUpdate,
    });
    expect(mocks.record.mock.invocationCallOrder[0]).toBeLessThan(mocks.release.mock.invocationCallOrder[0]);
  }

  it.each([false, true])("W01 active Item skips itemGet, accounts-first=%s", async (refreshAccountsFirst) => {
    mocks.acquire.mockResolvedValue({
      acquired: true, token: "original-token", cursor: "original-cursor",
      providerItemId: "provider-item", loginRequired: false,
    });
    await expect(syncPlaidItem({ ...args, refreshAccountsFirst })).resolves.toEqual({
      status: "synced", addedCount: 0, modifiedCount: 0, removedCount: 0,
    });
    expect(mocks.itemGet).not.toHaveBeenCalled();
    expect(mocks.sync).toHaveBeenCalledOnce();
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.commit).toHaveBeenCalledOnce();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it.each([false, true])("W02/W03 waits for confirmed recovery before financial work, accounts-first=%s", async (refreshAccountsFirst) => {
    let resolveItem!: (response: typeof healthy) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    mocks.itemGet.mockImplementation(() => {
      entered();
      return new Promise<typeof healthy>((resolve) => { resolveItem = resolve; });
    });
    const pending = syncPlaidItem({ ...args, refreshAccountsFirst });
    await started;
    noFinancialWork();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
    resolveItem(healthy);
    await expect(pending).resolves.toEqual({ status: "synced", addedCount: 0, modifiedCount: 0, removedCount: 0 });
    expect(mocks.itemGet).toHaveBeenCalledExactlyOnceWith({ access_token: args.accessToken }, { signal: expect.any(AbortSignal), timeout: expect.any(Number) });
    for (const fn of [mocks.fetch, mocks.sync]) {
      expect(mocks.itemGet.mock.invocationCallOrder[0]).toBeLessThan(fn.mock.invocationCallOrder[0]);
    }
    const first = refreshAccountsFirst ? mocks.accounts : mocks.sync;
    const second = refreshAccountsFirst ? mocks.sync : mocks.accounts;
    expect(first.mock.invocationCallOrder[0]).toBeLessThan(second.mock.invocationCallOrder[0]);
    expect(mocks.commit).toHaveBeenCalledExactlyOnceWith({
      userId: "user", itemUuid: "item", leaseToken: "original-token", expectedCursor: "original-cursor",
      cursor: "next-cursor", added: [], modified: [], removed: [],
    });
    expect(second.mock.invocationCallOrder[0]).toBeLessThan(mocks.commit.mock.invocationCallOrder[0]);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("W04 does not return login_required before fenced recording succeeds", async () => {
    mocks.itemGet.mockResolvedValue(stillRequired);
    let finish!: (value: boolean) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    mocks.record.mockImplementation(() => {
      entered();
      return new Promise<boolean>((resolve) => { finish = resolve; });
    });
    let settled = false;
    const pending = syncPlaidItem(args).finally(() => { settled = true; });
    await started;
    expect(settled).toBe(false);
    expect(mocks.release).not.toHaveBeenCalled();
    noFinancialWork();
    finish(true);
    await expect(pending).resolves.toEqual({ status: "login_required" });
    recorded("ITEM_LOGIN_REQUIRED", true);
  });

  it.each([false, "error"] as const)("W05/W06 never reports login_required when recording=%s", async (outcome) => {
    mocks.itemGet.mockResolvedValue(stillRequired);
    if (outcome === false) mocks.record.mockResolvedValue(false);
    else mocks.record.mockRejectedValue(sensitiveError());
    await expect(syncPlaidItem(args)).rejects.toMatchObject({
      name: "SyncFailureError", recordingStatus: outcome === false ? "skipped" : "failed",
      accountRefreshStatus: "not_completed", originalError: { name: "ItemStillRequiresLoginError" },
    });
    noFinancialWork();
    recorded("ITEM_LOGIN_REQUIRED", true);
  });

  it("W07 rejects a healthy response for a different provider Item", async () => {
    mocks.itemGet.mockResolvedValue({ data: { item: { item_id: "different-item", error: null } } });
    await expect(syncPlaidItem(args)).rejects.toMatchObject({
      recordingStatus: "recorded", originalError: { message: "Plaid Item recovery response is invalid" },
    });
    noFinancialWork(); recorded();
  });

  it.each([
    { name: "null item", response: { data: { item: null } } },
    { name: "undefined item", response: { data: { item: undefined } } },
    { name: "missing item_id", response: { data: { item: { error: null } } } },
    { name: "numeric item_id", response: { data: { item: { item_id: 42, error: null } } } },
    { name: "null item_id", response: { data: { item: { item_id: null, error: null } } } },
    { name: "undefined error", response: { data: { item: { item_id: "provider-item", error: undefined } } } },
    { name: "missing error", response: { data: { item: { item_id: "provider-item" } } } },
    { name: "empty error", response: { data: { item: { item_id: "provider-item", error: {} } } } },
    { name: "false error", response: { data: { item: { item_id: "provider-item", error: false } } } },
    { name: "null response", response: null },
    { name: "undefined response", response: undefined },
    { name: "missing data", response: {} },
    { name: "malformed structure", response: { item: { item_id: "provider-item", error: null } } },
  ])("W08 fails closed for $name", async ({ response }) => {
    mocks.itemGet.mockResolvedValue(response);
    await expect(syncPlaidItem(args)).rejects.toMatchObject({
      name: "SyncFailureError", recordingStatus: "recorded", accountRefreshStatus: "not_completed",
    });
    noFinancialWork(); recorded();
  });

  it("W09 rejects embedded INSTITUTION_DOWN without treating recovery as confirmed", async () => {
    mocks.itemGet.mockResolvedValue({ data: { item: {
      item_id: "provider-item", error: { error_code: "INSTITUTION_DOWN", error_message: sentinels.join(" ") },
    } } });
    await expect(syncPlaidItem(args)).rejects.toMatchObject({
      recordingStatus: "recorded", originalError: { message: "Plaid Item recovery could not be confirmed" },
    });
    // An unconfirmed recovery response is conservatively SYNC_FAILED. The new
    // SQL preserves the existing login-required marker (source review only).
    noFinancialWork(); recorded();
  });

  it("W10 timeout records with the original fence and requiresUpdate=false", async () => {
    const error = Object.assign(new Error(sentinels.join(" ")), { code: "ETIMEDOUT" });
    mocks.itemGet.mockRejectedValue(error);
    await expect(syncPlaidItem(args)).rejects.toMatchObject({ originalError: error, recordingStatus: "recorded" });
    noFinancialWork(); recorded();
    expect(console.error).toHaveBeenCalledWith({ event: "plaid_operation_failed", operation: "check_item_status", code: "ETIMEDOUT" });
  });

  it.each([true, false, "error"] as const)("W11 preserves HTTP login error classification with recording=%s", async (outcome) => {
    const original = sensitiveError("ITEM_LOGIN_REQUIRED");
    mocks.itemGet.mockRejectedValue(original);
    if (outcome === "error") mocks.record.mockRejectedValue(sensitiveError());
    else mocks.record.mockResolvedValue(outcome);
    await expect(syncPlaidItem(args)).rejects.toMatchObject({
      originalError: original, recordingStatus: outcome === true ? "recorded" : outcome === false ? "skipped" : "failed",
    });
    noFinancialWork(); recorded("ITEM_LOGIN_REQUIRED", true);
    expect(console.error).toHaveBeenCalledWith({ event: "plaid_operation_failed", operation: "check_item_status", code: "ITEM_LOGIN_REQUIRED", httpStatus: 503 });
  });

  it.each([
    { stage: "sync", first: false, accountStatus: "not_completed" },
    { stage: "sync", first: true, accountStatus: "succeeded" },
    { stage: "fetch", first: false, accountStatus: "not_completed" },
    { stage: "fetch", first: true, accountStatus: "not_completed" },
  ] as const)("W12 recovery succeeds then $stage fails, accounts-first=$first", async ({ stage, first, accountStatus }) => {
    const original = sensitiveError("INSTITUTION_DOWN");
    mocks[stage].mockRejectedValue(original);
    await expect(syncPlaidItem({ ...args, refreshAccountsFirst: first })).rejects.toMatchObject({
      originalError: original, recordingStatus: "recorded", accountRefreshStatus: accountStatus,
    });
    expect(mocks.itemGet).toHaveBeenCalledOnce();
    expect(mocks.commit).not.toHaveBeenCalled();
    recorded("INSTITUTION_DOWN", false);
  });

  it("W13 recovery does not change unknown transaction commit outcome handling", async () => {
    const original = new SyncCommitUnconfirmedError(sensitiveError());
    mocks.commit.mockRejectedValue(original);
    await expect(syncPlaidItem(args)).rejects.toMatchObject({
      originalError: original, recordingStatus: "failed", accountRefreshStatus: "succeeded",
    });
    expect(mocks.itemGet).toHaveBeenCalledOnce();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it.each(["fenced", "unconfirmed"] as const)("W14 account persistence %s after recovery still releases", async (kind) => {
    const original = kind === "fenced" ? new AccountFencingRejectedError() : new AccountCommitUnconfirmedError(sensitiveError());
    mocks.accounts.mockRejectedValue(original);
    await expect(syncPlaidItem({ ...args, refreshAccountsFirst: true })).rejects.toMatchObject({
      originalError: original, recordingStatus: kind === "fenced" ? "skipped" : "failed",
      accountRefreshStatus: kind === "fenced" ? "not_completed" : "unconfirmed",
    });
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });
});
