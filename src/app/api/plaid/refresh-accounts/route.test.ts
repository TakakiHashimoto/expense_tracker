/**
 * F2.4.4: Refresh Accounts route integration (account-first synchronization).
 *
 * Real: the exported POST handler, the outer error boundary, the route and item
 * deadlines, requireApiUser, the request-body reader, getSyncProgress,
 * classifySyncFailure, errorResponse, the sync worker (syncPlaidItem with
 * refreshAccountsFirst), the Plaid page/account fetchers and every error class.
 * Mocked: the Supabase clients, the Plaid client and the worker's data-access
 * leaves (lease, both commit wrappers, failure recording, lease release). The
 * worker builds every SyncFailureError itself, except in the explicitly marked
 * defensive and context-free cases. Mocked leaves do not prove database
 * atomicity or fencing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthApiError, AuthRetryableFetchError, AuthSessionMissingError } from "@supabase/supabase-js";
import { DynamicServerError } from "next/dist/client/components/hooks-server-context";
import { NextRequest, NextResponse } from "next/server";
import { CommitAdmissionError, DeadlineError, LIMITS } from "@/features/plaid/server/deadline";
import { SyncCommitUnconfirmedError } from "@/features/plaid/server/db";
import { AccountCommitUnconfirmedError, AccountFencingRejectedError } from "@/features/plaid/server/rpcCommitOutcome";
import { LeaseAcquisitionRejectedError, LeaseAcquisitionUnconfirmedError } from "@/features/plaid/server/syncLease";
import { SyncFailureError } from "@/features/plaid/server/syncFailureError";
import { sentinels, sensitiveError } from "../lib/testFixtures";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  serverClient: vi.fn(), getUser: vi.fn(), userFrom: vi.fn(),
  serverRole: vi.fn(), adminFrom: vi.fn(),
  plaidClient: vi.fn(), transactionsSync: vi.fn(), accountsGet: vi.fn(), itemGet: vi.fn(),
  acquire: vi.fn(), persistAccounts: vi.fn(), persistSync: vi.fn(), record: vi.fn(), unlock: vi.fn(),
  syncPlaidItem: vi.fn(),
  realSync: undefined as unknown,
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.serverClient }));
vi.mock("@/lib/supabase/server-role", () => ({ createServerRoleClient: mocks.serverRole }));
vi.mock("../lib/plaid.helper", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/plaid.helper")>()), createPlaidClient: mocks.plaidClient,
}));
vi.mock("@/features/plaid/server/syncLease", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/plaid/server/syncLease")>()), aquireSyncLease: mocks.acquire,
}));
vi.mock("@/features/plaid/server/persitstPlaidAccounts", () => ({ persistPlaidAccounts: mocks.persistAccounts }));
vi.mock("@/features/plaid/server/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/plaid/server/db")>()), persistSyncResult: mocks.persistSync,
}));
vi.mock("@/features/plaid/server/recordSyncFailure", () => ({ recordSyncFailure: mocks.record }));
vi.mock("@/features/plaid/server/unlockRelase", () => ({ unlockLease: mocks.unlock }));
// A spy around the REAL worker; only the context-free, control-flow and
// defensive cases replace it.
vi.mock("@/features/plaid/server/syncPlaidItem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/plaid/server/syncPlaidItem")>();
  mocks.realSync = actual.syncPlaidItem;
  return { syncPlaidItem: mocks.syncPlaidItem };
});

const USER = "00000000-0000-4000-8000-0000000000c1";
const ITEM = "00000000-0000-4000-8000-0000000000a1";
const PROVIDER_ITEM = "provider-item-synthetic";
const ACCESS = "SYNTHETIC_ACCESS_TOKEN_CANARY";
const ERR = {
  accounts: "Failed to refresh accounts",
  transactions: "Failed to sync transactions",
  accountUnknown: "Account refresh outcome is unconfirmed",
  txUnknown: "TRANSACTION_SYNC_OUTCOME_UNCONFIRMED",
};
const MSG = {
  internal: "An unexpected error occurred.",
  signIn: "Please sign in to continue.",
  unavailable: "Authentication is temporarily unavailable.",
  unverified: "Authentication could not be verified. If your session has expired, sign in again.",
  timeout: "The bank data request timed out.",
  unconfirmed: "The sync outcome could not be confirmed. Some changes may already have been saved.",
  busy: "This bank connection is already being synced.",
  superseded: "This sync attempt is no longer valid.",
  login: "Your bank connection needs to be updated.",
};
const SUCCESS = {
  success: true, accountRefreshSucceeded: true, accountRefreshStatus: "succeeded", transactionSyncStatus: "synced",
  addedCount: 2, modifiedCount: 1, removedCount: 0,
};
// Reusable expected failure bodies (legacy fields + common contract fields).
const accountsNotCompleted = { accountRefreshSucceeded: false, accountRefreshStatus: "not_completed" };
const accountsSucceeded = { accountRefreshSucceeded: true, accountRefreshStatus: "succeeded" };

type Lookup = { select: ReturnType<typeof vi.fn>; eq: ReturnType<typeof vi.fn>; retry: ReturnType<typeof vi.fn>; single: ReturnType<typeof vi.fn> };
function lookup(result: () => Promise<unknown>): Lookup {
  const chain: Lookup = { select: vi.fn(() => chain), eq: vi.fn(() => chain), retry: vi.fn(() => chain), single: vi.fn(result) };
  return chain;
}
let owned: Lookup;
let secret: Lookup;
const userClient = { auth: { getUser: mocks.getUser }, from: mocks.userFrom };
const adminClient = { from: mocks.adminFrom };
const plaid = { transactionsSync: mocks.transactionsSync, accountsGet: mocks.accountsGet, itemGet: mocks.itemGet };

const request = (body: unknown = { plaidItemUuid: ITEM }, headers: Record<string, string> = {}) =>
  new NextRequest("https://bankos.example/api/plaid/refresh-accounts", {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });
const plaidError = (code: string) =>
  Object.assign(new Error("Synthetic provider failure"), { response: { status: 400, data: { error_code: code } } });
const confirmedRejection = () => new Error("Atomic Plaid sync commit failed", { cause: { code: "P0001" } });

/** Exact body, no disclosure, and no contradictory compatibility fields. */
async function expectJson(response: Response, status: number, body: Record<string, unknown>) {
  expect(response).toBeInstanceOf(NextResponse);
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")?.split(";")[0]).toBe("application/json");
  const text = await response.text();
  for (const value of [...sentinels, ACCESS]) expect(text).not.toContain(value);
  const parsed = JSON.parse(text) as Record<string, unknown>;
  expect(parsed).toStrictEqual(body);
  if ("accountRefreshSucceeded" in parsed && "accountRefreshStatus" in parsed) {
    expect(parsed.accountRefreshSucceeded).toBe(parsed.accountRefreshStatus === "succeeded");
  }
  if (parsed.transactionSyncStatus === "unconfirmed") expect(parsed.transactionOutcome).toBe("unknown");
  return text;
}
function expectNoPrivilegedWork() {
  expect(mocks.serverRole).not.toHaveBeenCalled();
  expect(mocks.adminFrom).not.toHaveBeenCalled();
  expect(mocks.plaidClient).not.toHaveBeenCalled();
  expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
}
const logs = () => vi.mocked(console.error).mock.calls;
async function advanceFake(ms: number) {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  for (const [name, mock] of Object.entries(mocks)) if (name !== "realSync") (mock as ReturnType<typeof vi.fn>).mockReset();
  mocks.syncPlaidItem.mockImplementation(mocks.realSync as never);
  mocks.getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null });
  mocks.serverClient.mockResolvedValue(userClient);
  owned = lookup(async () => ({ data: { id: ITEM, transactions_cursor: "cursor-0" }, error: null, status: 200 }));
  secret = lookup(async () => ({ data: { access_token: ACCESS }, error: null, status: 200 }));
  mocks.userFrom.mockImplementation(() => owned);
  mocks.adminFrom.mockImplementation(() => secret);
  mocks.serverRole.mockReturnValue(adminClient);
  mocks.plaidClient.mockReturnValue(plaid);
  mocks.acquire.mockImplementation(async ({ token }: { token: string }) => ({
    acquired: true, token, cursor: "cursor-0", providerItemId: PROVIDER_ITEM, loginRequired: false,
  }));
  mocks.accountsGet.mockResolvedValue({ data: { accounts: [{ account_id: "acct-1" }] } });
  mocks.transactionsSync.mockResolvedValue({ data: {
    added: [{ transaction_id: "tx-1" }, { transaction_id: "tx-2" }], modified: [{ transaction_id: "tx-3" }], removed: [],
    next_cursor: "cursor-1", has_more: false,
  } });
  mocks.persistAccounts.mockResolvedValue(undefined);
  mocks.persistSync.mockResolvedValue({ success: true });
  mocks.record.mockResolvedValue(true);
  mocks.unlock.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.mocked(console.error).mockRestore();
  vi.useRealTimers();
});

describe("success and account-first order", () => {
  it("01/06 refreshes the owned Item account-first and returns the exact legacy success body", async () => {
    await expectJson(await POST(request()), 200, SUCCESS);

    expect(owned.select).toHaveBeenCalledWith("id, transactions_cursor");
    expect(owned.eq.mock.calls).toStrictEqual([["user_id", USER], ["id", ITEM]]);
    expect(secret.eq.mock.calls).toStrictEqual([["plaid_item_id", ITEM]]);
    expect(mocks.getUser).toHaveBeenCalledBefore(mocks.userFrom);
    expect(owned.single).toHaveBeenCalledBefore(mocks.serverRole);
    expect(secret.single).toHaveBeenCalledBefore(mocks.plaidClient);
    expect(mocks.syncPlaidItem).toHaveBeenCalledExactlyOnceWith({
      supabase: adminClient, userId: USER, plaidClient: plaid, plaidItemUuid: ITEM, accessToken: ACCESS,
      refreshAccount: true, refreshAccountsFirst: true,
    });

    // refreshAccountsFirst: account fetch -> account commit -> transaction fetch -> transaction commit -> release.
    expect(mocks.accountsGet).toHaveBeenCalledBefore(mocks.persistAccounts);
    expect(mocks.persistAccounts).toHaveBeenCalledBefore(mocks.transactionsSync);
    expect(mocks.transactionsSync).toHaveBeenCalledBefore(mocks.persistSync);
    expect(mocks.persistSync).toHaveBeenCalledBefore(mocks.unlock);
    const [{ token }] = mocks.acquire.mock.calls[0] as [{ token: string }];
    expect(mocks.persistAccounts).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      userId: USER, plaidItemUuid: ITEM, leaseToken: token, expectedCursor: "cursor-0",
    }));
    expect(mocks.persistSync).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      userId: USER, itemUuid: ITEM, leaseToken: token, expectedCursor: "cursor-0", cursor: "cursor-1",
    }));
    expect(logs()).toStrictEqual([]);
  });

  it("20 a confirmed commit is not erased by a failed lease release", async () => {
    mocks.unlock.mockRejectedValueOnce(new Error("Synthetic release failure"));
    await expectJson(await POST(request()), 200, SUCCESS);
    expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation: "release_lease", code: "UNKNOWN_ERROR" }]]);
  });
});

describe("authentication, request and lookups", () => {
  it.each([
    { name: "missing session", error: new AuthSessionMissingError(), status: 401, code: "UNAUTHENTICATED", action: "sign_in", message: MSG.signIn },
    { name: "invalid JWT", error: new AuthApiError("Synthetic invalid JWT", 403, "bad_jwt"), status: 401, code: "UNAUTHENTICATED", action: "sign_in", message: MSG.signIn },
    { name: "auth outage", error: new AuthRetryableFetchError("SYNTHETIC_PRIVATE_AUTH_DETAIL", 503), status: 503, code: "AUTH_UNAVAILABLE", action: "retry", message: MSG.unavailable },
    { name: "ambiguous code-less 401", error: new AuthApiError("Synthetic ambiguous rejection", 401, undefined), status: 500, code: "AUTH_UNVERIFIED", action: "none", message: MSG.unverified },
  ])("02 $name returns $code with no lookup, privileged access or sync", async ({ error, status, code, action, message }) => {
    mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error });
    const text = await expectJson(await POST(request()), status, { error: ERR.accounts, code, message, action, outcome: "not_applied" });
    expect(text).not.toContain("SYNTHETIC_PRIVATE_AUTH_DETAIL");
    expect(mocks.userFrom).not.toHaveBeenCalled();
    expectNoPrivilegedWork();
    expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation: "authenticate", code: "UNKNOWN_ERROR" }]]);
  });

  it.each([{ id: "user-uuid" }, null])("02 a malformed authenticated user (%j) is INTERNAL_ERROR before any lookup", async (user) => {
    mocks.getUser.mockResolvedValueOnce({ data: { user }, error: null });
    await expectJson(await POST(request()), 500, { error: ERR.accounts, code: "INTERNAL_ERROR", message: MSG.internal, action: "none", outcome: "not_applied" });
    expect(mocks.userFrom).not.toHaveBeenCalled();
    expectNoPrivilegedWork();
  });

  it("03 an authentication timeout is AUTH_UNAVAILABLE and a late success starts nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    let complete!: (value: unknown) => void;
    mocks.getUser.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    const response = POST(request());
    await advanceFake(LIMITS.preparation);
    await expectJson(await response, 503, { error: ERR.accounts, code: "AUTH_UNAVAILABLE", message: MSG.unavailable, action: "retry", outcome: "not_applied" });
    complete({ data: { user: { id: USER } }, error: null });
    await vi.advanceTimersByTimeAsync(LIMITS.route);
    expect(mocks.userFrom).not.toHaveBeenCalled();
    expectNoPrivilegedWork();
  });

  it.each([
    { name: "invalid JSON", body: "{", headers: {}, status: 400, error: "Invalid request body" },
    { name: "declared oversized body", body: "{}", headers: { "content-length": String(8 * 1024) }, status: 413, error: "Request body too large" },
    { name: "received oversized body", body: { plaidItemUuid: ITEM, padding: "x".repeat(8 * 1024) }, headers: {}, status: 413, error: "Request body too large" },
    { name: "missing plaidItemUuid", body: {}, headers: {}, status: 400, error: "plaid item uuid is missing" },
    { name: "non-string plaidItemUuid", body: { plaidItemUuid: 7 }, headers: {}, status: 400, error: "plaid item uuid is missing" },
  ])("04 $name keeps the existing $status response (body is validated before authentication, as before)", async ({ body, headers, status, error }) => {
    await expectJson(await POST(request(body, headers as Record<string, string>)), status, { error });
    expect(mocks.serverClient).not.toHaveBeenCalled();
    expectNoPrivilegedWork();
  });

  it.each([
    { name: "not owned or missing", result: { data: null, error: { code: "PGRST116", message: "SYNTHETIC_PRIVATE_DB_DETAIL" }, status: 406 } },
    { name: "lookup error", result: { data: null, error: { code: "57014", message: "SYNTHETIC_PRIVATE_DB_DETAIL" }, status: 500 } },
  ])("05 $name keeps the legacy 400 with no privileged lookup or sync", async ({ result }) => {
    owned = lookup(async () => result);
    const text = await expectJson(await POST(request()), 400, { error: "Failed to fetch plaid items" });
    expect(text).not.toContain("SYNTHETIC_PRIVATE_DB_DETAIL");
    expect(owned.eq.mock.calls).toStrictEqual([["user_id", USER], ["id", ITEM]]);
    expectNoPrivilegedWork();
  });

  it("07 a secret lookup failure keeps the legacy 500 and starts no Plaid work", async () => {
    secret = lookup(async () => ({ data: null, error: { code: "PGRST116", message: "SYNTHETIC_PRIVATE_DB_DETAIL" }, status: 406 }));
    await expectJson(await POST(request()), 500, { error: "Failed to fetch access token" });
    expect(mocks.plaidClient).not.toHaveBeenCalled();
    expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
  });
});

describe("domain results", () => {
  it("08 busy keeps the legacy fields and adds SYNC_ALREADY_IN_PROGRESS without any provider or financial work", async () => {
    mocks.acquire.mockResolvedValueOnce({ acquired: false });
    await expectJson(await POST(request()), 409, {
      success: false, error: "SYNC_BUSY", ...accountsNotCompleted, transactionSyncStatus: "busy",
      code: "SYNC_ALREADY_IN_PROGRESS", message: MSG.busy, action: "check_status", outcome: "not_applied",
    });
    expect(mocks.accountsGet).not.toHaveBeenCalled();
    expect(mocks.persistAccounts).not.toHaveBeenCalled();
    expect(mocks.unlock).not.toHaveBeenCalled();
  });

  it("09 a recorded recovery check that still requires login is 409 reconnect with plaidItemId", async () => {
    mocks.acquire.mockImplementationOnce(async ({ token }: { token: string }) => ({
      acquired: true, token, cursor: "cursor-0", providerItemId: PROVIDER_ITEM, loginRequired: true,
    }));
    mocks.itemGet.mockResolvedValueOnce({ data: { item: { item_id: PROVIDER_ITEM, error: { error_code: "ITEM_LOGIN_REQUIRED" } } } });
    await expectJson(await POST(request()), 409, {
      error: "ITEM_LOGIN_REQUIRED", plaidItemId: ITEM, ...accountsNotCompleted,
      code: "ITEM_LOGIN_REQUIRED", message: MSG.login, action: "reconnect", outcome: "not_applied",
    });
    expect(mocks.accountsGet).not.toHaveBeenCalled();
    expect(mocks.persistAccounts).not.toHaveBeenCalled();
  });
});

describe("outcome preservation through the real account-first worker", () => {
  it("10 a provider timeout while fetching accounts is 504 not_applied; nothing is committed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    mocks.accountsGet.mockReturnValueOnce(new Promise(() => {}));
    const response = POST(request());
    await advanceFake(LIMITS.request);
    await expectJson(await response, 504, {
      error: ERR.accounts, ...accountsNotCompleted,
      code: "PROVIDER_TIMEOUT", message: MSG.timeout, action: "retry", outcome: "not_applied", transactionOutcome: "not_applied",
    });
    expect(mocks.accountsGet).toHaveBeenCalledOnce();
    expect(mocks.persistAccounts).not.toHaveBeenCalled();
    expect(mocks.transactionsSync).not.toHaveBeenCalled();
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errorCode: "PROVIDER_TIMEOUT" }));
  });

  it("11 a transaction provider timeout after the confirmed account commit is 504 partial", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    mocks.transactionsSync.mockReturnValueOnce(new Promise(() => {}));
    const response = POST(request());
    await advanceFake(LIMITS.request);
    await expectJson(await response, 504, {
      error: ERR.transactions, ...accountsSucceeded,
      code: "PROVIDER_TIMEOUT", message: MSG.timeout, action: "retry", outcome: "partial", transactionOutcome: "not_applied",
    });
    expect(mocks.persistAccounts).toHaveBeenCalledBefore(mocks.transactionsSync);
    expect(mocks.transactionsSync).toHaveBeenCalledOnce();
    expect(mocks.persistSync).not.toHaveBeenCalled();
  });

  it("12 an ambiguous account commit is 503 unknown and stops before transaction fetching", async () => {
    mocks.persistAccounts.mockRejectedValueOnce(new AccountCommitUnconfirmedError(sensitiveError()));
    await expectJson(await POST(request()), 503, {
      error: ERR.accountUnknown, accountRefreshSucceeded: false, accountRefreshStatus: "unconfirmed",
      code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed, action: "retry", outcome: "unknown", transactionOutcome: "not_applied",
    });
    expect(mocks.transactionsSync).not.toHaveBeenCalled();
    expect(mocks.persistSync).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("13 an ambiguous transaction commit after account success is the exact 503 partial response", async () => {
    mocks.persistSync.mockRejectedValueOnce(new SyncCommitUnconfirmedError(sensitiveError()));
    await expectJson(await POST(request()), 503, {
      error: "TRANSACTION_SYNC_OUTCOME_UNCONFIRMED", code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed,
      action: "retry", outcome: "partial", accountRefreshSucceeded: true, accountRefreshStatus: "succeeded",
      transactionSyncStatus: "unconfirmed", transactionOutcome: "unknown",
    });
    expect(mocks.persistSync).toHaveBeenCalledOnce();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("14 an account fencing rejection is 409 superseded/not_applied before transaction fetching", async () => {
    mocks.persistAccounts.mockRejectedValueOnce(new AccountFencingRejectedError());
    await expectJson(await POST(request()), 409, {
      error: "SYNC_SUPERSEDED", ...accountsNotCompleted,
      code: "SYNC_SUPERSEDED", message: MSG.superseded, action: "check_status", outcome: "not_applied", transactionOutcome: "not_applied",
    });
    expect(mocks.transactionsSync).not.toHaveBeenCalled();
  });

  it.each([
    { name: "confirmed transaction commit rejection", arrange: () => mocks.persistSync.mockRejectedValueOnce(confirmedRejection()) },
    { name: "unadmitted transaction commit", arrange: () => mocks.persistSync.mockRejectedValueOnce(new CommitAdmissionError()) },
    { name: "transaction provider failure", arrange: () => mocks.transactionsSync.mockRejectedValueOnce(plaidError("INSTITUTION_DOWN")) },
  ])("15 a $name after account success with a fenced failure record is 409 partial", async ({ arrange }) => {
    arrange();
    mocks.record.mockResolvedValueOnce(false);
    await expectJson(await POST(request()), 409, {
      error: "SYNC_SUPERSEDED", ...accountsSucceeded,
      code: "SYNC_SUPERSEDED", message: MSG.superseded, action: "check_status", outcome: "partial", transactionOutcome: "not_applied",
    });
  });

  it.each([
    { stage: "after account success", arrange: () => mocks.transactionsSync.mockRejectedValueOnce(plaidError("ITEM_LOGIN_REQUIRED")),
      accounts: accountsSucceeded, outcome: "partial" },
    { stage: "before account persistence", arrange: () => mocks.accountsGet.mockRejectedValueOnce(plaidError("ITEM_LOGIN_REQUIRED")),
      accounts: accountsNotCompleted, outcome: "not_applied" },
  ])("16 a recorded ITEM_LOGIN_REQUIRED $stage is 409 reconnect with plaidItemId", async ({ arrange, accounts, outcome }) => {
    arrange();
    await expectJson(await POST(request()), 409, {
      error: "ITEM_LOGIN_REQUIRED", plaidItemId: ITEM, ...accounts,
      code: "ITEM_LOGIN_REQUIRED", message: MSG.login, action: "reconnect", outcome, transactionOutcome: "not_applied",
    });
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errorCode: "ITEM_LOGIN_REQUIRED", requiresUpdate: true }));
    expect(mocks.persistSync).not.toHaveBeenCalled();
  });

  it.each([
    { name: "confirmed transaction commit rejection", arrange: () => mocks.persistSync.mockRejectedValueOnce(confirmedRejection()) },
    { name: "unadmitted transaction commit", arrange: () => mocks.persistSync.mockRejectedValueOnce(new CommitAdmissionError()) },
    { name: "transaction provider failure", arrange: () => mocks.transactionsSync.mockRejectedValueOnce(plaidError("INSTITUTION_DOWN")) },
  ])("17 a recorded $name after account success is 500 partial without a transaction outcome", async ({ arrange }) => {
    arrange();
    await expectJson(await POST(request()), 500, {
      error: ERR.transactions, ...accountsSucceeded, code: "INTERNAL_ERROR", message: MSG.internal, action: "none", outcome: "partial",
    });
  });

  it("17 a recorded provider failure before account persistence is 500 with no invented outcome", async () => {
    mocks.accountsGet.mockRejectedValueOnce(plaidError("INSTITUTION_DOWN"));
    await expectJson(await POST(request()), 500, {
      error: ERR.accounts, ...accountsNotCompleted, code: "INTERNAL_ERROR", message: MSG.internal, action: "none",
    });
  });

  it("18 an unavailable failure recorder does not hide a provider timeout after account success", async () => {
    mocks.transactionsSync.mockRejectedValueOnce(new DeadlineError("PROVIDER_TIMEOUT"));
    mocks.record.mockRejectedValueOnce(sensitiveError());
    await expectJson(await POST(request()), 504, {
      error: ERR.transactions, ...accountsSucceeded,
      code: "PROVIDER_TIMEOUT", message: MSG.timeout, action: "retry", outcome: "partial", transactionOutcome: "not_applied",
    });
  });

  it("18 an unavailable failure recorder never produces a reconnect claim", async () => {
    mocks.transactionsSync.mockRejectedValueOnce(plaidError("ITEM_LOGIN_REQUIRED"));
    mocks.record.mockRejectedValueOnce(new Error("Synthetic recording outage"));
    await expectJson(await POST(request()), 500, {
      error: ERR.transactions, ...accountsSucceeded, code: "INTERNAL_ERROR", message: MSG.internal, action: "none", outcome: "partial",
    });
  });
});

describe("conservative fallbacks, precedence and control flow", () => {
  it.each([
    { name: "rejected lease acquisition", arrange: () => mocks.acquire.mockRejectedValueOnce(new LeaseAcquisitionRejectedError({ code: "42501" })) },
    { name: "unconfirmed lease acquisition", arrange: () => mocks.acquire.mockRejectedValueOnce(new LeaseAcquisitionUnconfirmedError("unexpected_row")) },
    { name: "context-free provider deadline", arrange: () => mocks.syncPlaidItem.mockRejectedValueOnce(new DeadlineError("PROVIDER_TIMEOUT")) },
    { name: "context-free root deadline", arrange: () => mocks.syncPlaidItem.mockRejectedValueOnce(new DeadlineError("SYNC_DEADLINE_EXCEEDED")) },
    { name: "unexpected error", arrange: () => mocks.syncPlaidItem.mockRejectedValueOnce(new Error("SYNTHETIC_PRIVATE_DIAGNOSTIC")) },
  ])("19 a $name keeps the legacy account fields and invents no outcome", async ({ arrange }) => {
    arrange();
    const text = await expectJson(await POST(request()), 500, {
      error: ERR.accounts, ...accountsNotCompleted, code: "INTERNAL_ERROR", message: MSG.internal, action: "none",
    });
    expect(text).not.toContain("SYNTHETIC_PRIVATE_DIAGNOSTIC");
    expect(mocks.persistAccounts).not.toHaveBeenCalled();
  });

  // DEFENSIVE: these wrappers are NOT reachable with the current worker, which
  // always wraps unconfirmed commits with recordingStatus "failed". They prove
  // that recording metadata can never turn an unknown outcome into not_applied.
  it.each([
    {
      name: "unconfirmed transaction commit marked skipped",
      error: () => new SyncFailureError(new SyncCommitUnconfirmedError(new Error("Synthetic")), "skipped", "succeeded"),
      body: {
        error: ERR.txUnknown, ...accountsSucceeded, transactionSyncStatus: "unconfirmed",
        code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed, action: "retry", outcome: "partial", transactionOutcome: "unknown",
      },
    },
    {
      name: "unconfirmed account commit marked skipped",
      error: () => new SyncFailureError(new AccountCommitUnconfirmedError(new Error("Synthetic")), "skipped", "unconfirmed"),
      body: {
        error: ERR.accountUnknown, accountRefreshSucceeded: false, accountRefreshStatus: "unconfirmed",
        code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed, action: "retry", outcome: "unknown", transactionOutcome: "not_applied",
      },
    },
    {
      name: "unconfirmed transaction commit carrying a login-required recording",
      error: () => new SyncFailureError(
        Object.assign(new SyncCommitUnconfirmedError(new Error("Synthetic")), { response: { status: 400, data: { error_code: "ITEM_LOGIN_REQUIRED" } } }),
        "recorded", "succeeded"),
      body: {
        error: ERR.txUnknown, ...accountsSucceeded, transactionSyncStatus: "unconfirmed",
        code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed, action: "retry", outcome: "partial", transactionOutcome: "unknown",
      },
    },
  ])("defensive precedence: $name stays unconfirmed", async ({ error, body }) => {
    mocks.syncPlaidItem.mockRejectedValueOnce(error());
    await expectJson(await POST(request()), 503, body);
  });

  it.each([
    { name: "authentication", arrange: (signal: Error) => mocks.serverClient.mockRejectedValueOnce(signal) },
    { name: "the ownership lookup", arrange: (signal: Error) => { owned = lookup(async () => { throw signal; }); } },
    { name: "the sync worker", arrange: (signal: Error) => mocks.syncPlaidItem.mockRejectedValueOnce(signal) },
    { name: "a SyncFailureError cause", arrange: (signal: Error) => mocks.syncPlaidItem.mockRejectedValueOnce(new SyncFailureError(signal, "failed")) },
  ])("21 a Next.js control-flow exception from $name propagates unchanged", async ({ arrange }) => {
    const signal = new DynamicServerError("cookies");
    arrange(signal);
    await expect(POST(request())).rejects.toBe(signal);
    expect(logs()).toStrictEqual([]);
  });

  it("22 provider, database and token details never reach the body or the logs", async () => {
    mocks.transactionsSync.mockRejectedValueOnce(sensitiveError("INSTITUTION_DOWN"));
    await expectJson(await POST(request()), 500, {
      error: ERR.transactions, ...accountsSucceeded, code: "INTERNAL_ERROR", message: MSG.internal, action: "none", outcome: "partial",
    });
    const logged = JSON.stringify(logs());
    for (const value of [...sentinels, ACCESS]) expect(logged).not.toContain(value);
    for (const call of logs()) {
      expect(call).toHaveLength(1);
      expect(call[0]).toMatchObject({ event: "plaid_operation_failed" });
    }
    expect(logs()).toContainEqual([{ event: "plaid_operation_failed", operation: "refresh_accounts", code: "INSTITUTION_DOWN", httpStatus: 503 }]);
  });

  it("23 serializes only allowlisted fields, keeps explicit false values and omits absent ones", async () => {
    mocks.acquire.mockResolvedValueOnce({ acquired: false, token: ACCESS, internal: sentinels[0] });
    const text = await expectJson(await POST(request()), 409, {
      success: false, error: "SYNC_BUSY", ...accountsNotCompleted, transactionSyncStatus: "busy",
      code: "SYNC_ALREADY_IN_PROGRESS", message: MSG.busy, action: "check_status", outcome: "not_applied",
    });
    expect(Object.keys(JSON.parse(text)).sort()).toStrictEqual([
      "accountRefreshStatus", "accountRefreshSucceeded", "action", "code", "error", "message", "outcome", "success", "transactionSyncStatus",
    ]);
    expect(text).not.toMatch(/undefined|null|plaidItemId|transactionOutcome/);
  });
});
