/**
 * F2.4.3: Sync Transactions route integration.
 *
 * Real: the exported POST handler, the outer error boundary, the route and item
 * deadlines, requireApiUser and its classifier, the request-body reader, the
 * sync classifier, the HTTP translator, the sync worker (syncPlaidItem), the
 * Plaid page/account fetchers (sync.ts, accounts.ts) and every error class.
 * Mocked: the Supabase clients, the Plaid client, and the worker's data-access
 * leaves (lease acquisition, the two commit RPC wrappers, failure recording
 * and lease release). The worker therefore builds every SyncFailureError
 * itself. Mocked leaves cannot prove database atomicity or fencing: those are
 * covered by the worker, commit-outcome and real-database suites.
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
vi.mock("../lib/plaid.helper", () => ({ createPlaidClient: mocks.plaidClient }));
vi.mock("@/features/plaid/server/syncLease", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/plaid/server/syncLease")>()), aquireSyncLease: mocks.acquire,
}));
vi.mock("@/features/plaid/server/persitstPlaidAccounts", () => ({ persistPlaidAccounts: mocks.persistAccounts }));
vi.mock("@/features/plaid/server/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/plaid/server/db")>()), persistSyncResult: mocks.persistSync,
}));
vi.mock("@/features/plaid/server/recordSyncFailure", () => ({ recordSyncFailure: mocks.record }));
vi.mock("@/features/plaid/server/unlockRelase", () => ({ unlockLease: mocks.unlock }));
// A spy around the REAL worker: call arguments are observable, and R19/R20 can
// replace it for errors the worker cannot produce from its leaves.
vi.mock("@/features/plaid/server/syncPlaidItem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/plaid/server/syncPlaidItem")>();
  mocks.realSync = actual.syncPlaidItem;
  return { syncPlaidItem: mocks.syncPlaidItem };
});

const USER = "00000000-0000-4000-8000-0000000000c1";
const ITEM = "00000000-0000-4000-8000-0000000000a1";
const PROVIDER_ITEM = "provider-item-synthetic";
const ACCESS = "SYNTHETIC_ACCESS_TOKEN_CANARY";
const LEGACY = "Failed to sync transactions";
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

const request = (body: unknown = { plaid_item_uuid: ITEM }, headers: Record<string, string> = {}) =>
  new NextRequest("https://bankos.example/api/plaid/sync-transactions", {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });
const plaidError = (code: string) =>
  Object.assign(new Error("Synthetic provider failure"), { response: { status: 400, data: { error_code: code } } });
const pending = <T>() => {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((r) => { resolve = r; }), resolve };
};

async function expectJson(response: Response, status: number, body: unknown) {
  expect(response).toBeInstanceOf(NextResponse);
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")?.split(";")[0]).toBe("application/json");
  const text = await response.text();
  for (const secretValue of [...sentinels, ACCESS]) expect(text).not.toContain(secretValue);
  expect(JSON.parse(text)).toStrictEqual(body);
  return text;
}
function expectNoPrivilegedWork() {
  expect(mocks.serverRole).not.toHaveBeenCalled();
  expect(mocks.adminFrom).not.toHaveBeenCalled();
  expect(mocks.plaidClient).not.toHaveBeenCalled();
  expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
}
function expectNoCommits() {
  expect(mocks.persistAccounts).not.toHaveBeenCalled();
  expect(mocks.persistSync).not.toHaveBeenCalled();
}
function logs() {
  return vi.mocked(console.error).mock.calls;
}

beforeEach(() => {
  for (const [name, mock] of Object.entries(mocks)) if (name !== "realSync") (mock as ReturnType<typeof vi.fn>).mockReset();
  mocks.syncPlaidItem.mockImplementation(mocks.realSync as never);
  mocks.getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null });
  mocks.serverClient.mockResolvedValue(userClient);
  owned = lookup(async () => ({ data: { id: ITEM }, error: null, status: 200 }));
  secret = lookup(async () => ({ data: { access_token: ACCESS }, error: null, status: 200 }));
  mocks.userFrom.mockImplementation(() => owned);
  mocks.adminFrom.mockImplementation(() => secret);
  mocks.serverRole.mockReturnValue(adminClient);
  mocks.plaidClient.mockReturnValue(plaid);
  mocks.acquire.mockImplementation(async ({ token }: { token: string }) => ({
    acquired: true, token, cursor: "cursor-0", providerItemId: PROVIDER_ITEM, loginRequired: false,
  }));
  mocks.transactionsSync.mockResolvedValue({ data: {
    added: [{ transaction_id: "tx-1" }, { transaction_id: "tx-2" }], modified: [{ transaction_id: "tx-3" }], removed: [],
    next_cursor: "cursor-1", has_more: false,
  } });
  mocks.accountsGet.mockResolvedValue({ data: { accounts: [{ account_id: "acct-1" }] } });
  mocks.persistAccounts.mockResolvedValue(undefined);
  mocks.persistSync.mockResolvedValue({ success: true });
  mocks.record.mockResolvedValue(true);
  mocks.unlock.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.mocked(console.error).mockRestore();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("R01 success", () => {
  it("R01 returns the existing success payload after the authenticated, owned Item is synced", async () => {
    await expectJson(await POST(request()), 200, { success: true, addedCount: 2, removedCount: 0, modifiedCount: 1 });

    expect(mocks.getUser).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.userFrom).toHaveBeenCalledExactlyOnceWith("plaid_items");
    expect(owned.select).toHaveBeenCalledWith("id");
    expect(owned.eq.mock.calls).toStrictEqual([["id", ITEM], ["user_id", USER]]);
    expect(mocks.adminFrom).toHaveBeenCalledExactlyOnceWith("plaid_item_secrets");
    expect(secret.eq.mock.calls).toStrictEqual([["plaid_item_id", ITEM]]);
    // Ownership is established before privileged access; Plaid is created only after both.
    expect(mocks.getUser).toHaveBeenCalledBefore(mocks.userFrom);
    expect(owned.single).toHaveBeenCalledBefore(mocks.serverRole);
    expect(secret.single).toHaveBeenCalledBefore(mocks.plaidClient);
    expect(mocks.plaidClient).toHaveBeenCalledBefore(mocks.syncPlaidItem);

    expect(mocks.syncPlaidItem).toHaveBeenCalledExactlyOnceWith({
      supabase: adminClient, userId: USER, plaidClient: plaid, plaidItemUuid: ITEM, accessToken: ACCESS, refreshAccount: true,
    });
    // Worker order for refreshAccount without refreshAccountsFirst.
    const [{ token }] = mocks.acquire.mock.calls[0] as [{ token: string }];
    expect(mocks.transactionsSync).toHaveBeenCalledBefore(mocks.accountsGet);
    expect(mocks.persistAccounts).toHaveBeenCalledBefore(mocks.persistSync);
    expect(mocks.persistSync).toHaveBeenCalledBefore(mocks.unlock);
    expect(mocks.persistSync).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      userId: USER, itemUuid: ITEM, leaseToken: token, expectedCursor: "cursor-0", cursor: "cursor-1",
    }));
    expect(mocks.unlock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ plaidItemUuid: ITEM, userId: USER, token }));
    expect(mocks.record).not.toHaveBeenCalled();
    expect(logs()).toStrictEqual([]);
  });

  it("R01/I8 a confirmed transaction commit is not erased by a failed lease release", async () => {
    mocks.unlock.mockRejectedValueOnce(new Error("Synthetic release failure"));
    await expectJson(await POST(request()), 200, { success: true, addedCount: 2, removedCount: 0, modifiedCount: 1 });
    expect(mocks.persistSync).toHaveBeenCalledOnce();
    expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation: "release_lease", code: "UNKNOWN_ERROR" }]]);
  });
});

describe("R02/R03 authentication", () => {
  it.each([
    { name: "missing session", error: new AuthSessionMissingError(), status: 401, code: "UNAUTHENTICATED", action: "sign_in", message: MSG.signIn },
    { name: "invalid JWT", error: new AuthApiError("Synthetic invalid JWT", 403, "bad_jwt"), status: 401, code: "UNAUTHENTICATED", action: "sign_in", message: MSG.signIn },
    { name: "refresh token reuse", error: new AuthApiError("Synthetic reuse", 400, "refresh_token_already_used"), status: 401, code: "UNAUTHENTICATED", action: "sign_in", message: MSG.signIn },
    { name: "auth outage", error: new AuthRetryableFetchError("SYNTHETIC_PRIVATE_AUTH_DETAIL", 503), status: 503, code: "AUTH_UNAVAILABLE", action: "retry", message: MSG.unavailable },
    { name: "ambiguous code-less 401", error: new AuthApiError("Synthetic ambiguous rejection", 401, undefined), status: 500, code: "AUTH_UNVERIFIED", action: "none", message: MSG.unverified },
  ])("R02 $name returns $code with no ownership lookup, privileged access or sync", async ({ error, status, code, action, message }) => {
    mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error });
    const text = await expectJson(await POST(request()), status, { error: LEGACY, code, message, action, outcome: "not_applied" });
    expect(text).not.toContain("SYNTHETIC_PRIVATE_AUTH_DETAIL");
    expect(mocks.userFrom).not.toHaveBeenCalled();
    expectNoPrivilegedWork();
    expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation: "authenticate", code: "UNKNOWN_ERROR" }]]);
  });

  it.each([
    { name: "a non-UUID user id", user: { id: "user-uuid" } },
    { name: "no user", user: null },
  ])("R02 $name is an INTERNAL_ERROR before any lookup", async ({ user }) => {
    mocks.getUser.mockResolvedValueOnce({ data: { user }, error: null });
    await expectJson(await POST(request()), 500, { error: LEGACY, code: "INTERNAL_ERROR", message: MSG.internal, action: "none", outcome: "not_applied" });
    expect(mocks.userFrom).not.toHaveBeenCalled();
    expectNoPrivilegedWork();
  });

  it("R03 an authentication timeout is AUTH_UNAVAILABLE and a late success starts nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const late = pending<unknown>();
    mocks.getUser.mockReturnValueOnce(late.promise);
    const response = POST(request());
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.getUser).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(LIMITS.preparation);
    await expectJson(await response, 503, { error: LEGACY, code: "AUTH_UNAVAILABLE", message: MSG.unavailable, action: "retry", outcome: "not_applied" });
    late.resolve({ data: { user: { id: USER } }, error: null });
    await vi.advanceTimersByTimeAsync(LIMITS.route);
    expect(mocks.userFrom).not.toHaveBeenCalled();
    expectNoPrivilegedWork();
  });
});

describe("R04-R07 preconditions", () => {
  it("R04 missing Plaid configuration is INTERNAL_ERROR/not_applied and is checked before authentication", async () => {
    vi.stubEnv("PLAID_SECRET", "");
    vi.resetModules();
    const { POST: unconfigured } = await import("./route");
    await expectJson(await unconfigured(request()), 500, {
      error: "Missing Plaid Credentials", code: "INTERNAL_ERROR", message: MSG.internal, action: "none", outcome: "not_applied",
    });
    expect(mocks.serverClient).not.toHaveBeenCalled();
    expect(mocks.getUser).not.toHaveBeenCalled();
    expect(mocks.userFrom).not.toHaveBeenCalled();
    expectNoPrivilegedWork();
  });

  it.each([
    { name: "invalid JSON", body: "{", headers: {}, status: 400, error: "Invalid request body" },
    { name: "JSON array", body: "[]", headers: {}, status: 400, error: "Invalid request body" },
    { name: "declared oversized body", body: "{}", headers: { "content-length": String(8 * 1024) }, status: 413, error: "Request body too large" },
    { name: "received oversized body", body: { plaid_item_uuid: ITEM, padding: "x".repeat(8 * 1024) }, headers: {}, status: 413, error: "Request body too large" },
    { name: "missing plaid_item_uuid", body: {}, headers: {}, status: 400, error: "Missing plaid item uuid" },
    { name: "non-string plaid_item_uuid", body: { plaid_item_uuid: 7 }, headers: {}, status: 400, error: "Missing plaid item uuid" },
  ])("R05 $name keeps the existing $status response after authentication", async ({ body, headers, status, error }) => {
    await expectJson(await POST(request(body, headers as Record<string, string>)), status, { error });
    expect(mocks.getUser).toHaveBeenCalledOnce();
    expect(mocks.userFrom).not.toHaveBeenCalled();
    expectNoPrivilegedWork();
  });

  it.each([
    { name: "not owned or missing", result: { data: null, error: { code: "PGRST116", message: "SYNTHETIC_PRIVATE_DB_DETAIL" }, status: 406 } },
    { name: "lookup error", result: { data: null, error: { code: "57014", message: "SYNTHETIC_PRIVATE_DB_DETAIL" }, status: 500 } },
  ])("R06 $name: no privileged lookup, Plaid client or sync", async ({ result }) => {
    owned = lookup(async () => result);
    const text = await expectJson(await POST(request()), 500, { error: LEGACY, code: "INTERNAL_ERROR", message: MSG.internal, action: "none" });
    expect(text).not.toContain("SYNTHETIC_PRIVATE_DB_DETAIL");
    expect(owned.eq.mock.calls).toStrictEqual([["id", ITEM], ["user_id", USER]]);
    expectNoPrivilegedWork();
  });

  it.each([
    { name: "secret lookup error", result: { data: null, error: { code: "PGRST116", message: "SYNTHETIC_PRIVATE_DB_DETAIL" }, status: 406 }, error: "Couldn't find " },
    { name: "empty access token", result: { data: { access_token: "" }, error: null, status: 200 }, error: "access_token not found" },
  ])("R07 $name keeps the legacy 404 and starts no Plaid work", async ({ result, error }) => {
    secret = lookup(async () => result);
    await expectJson(await POST(request()), 404, { error });
    expect(mocks.serverRole).toHaveBeenCalledOnce();
    expect(mocks.plaidClient).not.toHaveBeenCalled();
    expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
  });
});

describe("R08-R10 domain and recovery results", () => {
  it("R08 a lease that is not acquired is 409 SYNC_ALREADY_IN_PROGRESS before any provider or financial work", async () => {
    mocks.acquire.mockResolvedValueOnce({ acquired: false });
    await expectJson(await POST(request()), 409, {
      error: "SYNC_ALREADY_IN_PROGRESS", code: "SYNC_ALREADY_IN_PROGRESS", message: MSG.busy, action: "check_status", outcome: "not_applied",
    });
    expect(mocks.transactionsSync).not.toHaveBeenCalled();
    expect(mocks.accountsGet).not.toHaveBeenCalled();
    expectNoCommits();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.unlock).not.toHaveBeenCalled();
  });

  it("R09 a recorded recovery check that still requires login is 409 ITEM_LOGIN_REQUIRED with plaidItemId", async () => {
    mocks.acquire.mockImplementationOnce(async ({ token }: { token: string }) => ({
      acquired: true, token, cursor: "cursor-0", providerItemId: PROVIDER_ITEM, loginRequired: true,
    }));
    mocks.itemGet.mockResolvedValueOnce({ data: { item: { item_id: PROVIDER_ITEM, error: { error_code: "ITEM_LOGIN_REQUIRED" } } } });
    await expectJson(await POST(request()), 409, {
      error: "ITEM_LOGIN_REQUIRED", plaidItemId: ITEM, code: "ITEM_LOGIN_REQUIRED", message: MSG.login, action: "reconnect", outcome: "not_applied",
    });
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errorCode: "ITEM_LOGIN_REQUIRED", requiresUpdate: true }));
    expect(mocks.transactionsSync).not.toHaveBeenCalled();
    expectNoCommits();
  });

  it.each([
    { stage: "transactions", fail: () => mocks.transactionsSync.mockRejectedValueOnce(plaidError("ITEM_LOGIN_REQUIRED")) },
    { stage: "accounts", fail: () => mocks.accountsGet.mockRejectedValueOnce(plaidError("ITEM_LOGIN_REQUIRED")) },
  ])("R10 a recorded provider ITEM_LOGIN_REQUIRED during $stage is 409 reconnect with progress", async ({ fail }) => {
    fail();
    await expectJson(await POST(request()), 409, {
      error: "ITEM_LOGIN_REQUIRED", plaidItemId: ITEM, code: "ITEM_LOGIN_REQUIRED", message: MSG.login, action: "reconnect",
      outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied",
    });
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errorCode: "ITEM_LOGIN_REQUIRED", requiresUpdate: true }));
    expectNoCommits();
  });

  it.each(["skipped", "failed"] as const)("R10 a provider ITEM_LOGIN_REQUIRED whose recording is %s does not claim a reconnect requirement", async (recording) => {
    mocks.transactionsSync.mockRejectedValueOnce(plaidError("ITEM_LOGIN_REQUIRED"));
    if (recording === "skipped") mocks.record.mockResolvedValueOnce(false);
    else mocks.record.mockRejectedValueOnce(new Error("Synthetic recording outage"));
    const body = recording === "skipped"
      ? { error: "SYNC_SUPERSEDED", code: "SYNC_SUPERSEDED", message: MSG.superseded, action: "check_status",
        outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied" }
      : { error: LEGACY, code: "INTERNAL_ERROR", message: MSG.internal, action: "none", accountRefreshStatus: "not_completed" };
    await expectJson(await POST(request()), recording === "skipped" ? 409 : 500, body);
  });
});

describe("R11-R17 outcome preservation through the real worker", () => {
  it.each([
    { stage: "transactions", hang: () => mocks.transactionsSync.mockReturnValueOnce(new Promise(() => {})), accountsCalled: false },
    { stage: "accounts", hang: () => mocks.accountsGet.mockReturnValueOnce(new Promise(() => {})), accountsCalled: true },
  ])("R11 a provider deadline during $stage is 504 PROVIDER_TIMEOUT/not_applied, without replay", async ({ hang, accountsCalled }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    hang();
    const response = POST(request());
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.transactionsSync).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(LIMITS.request);
    await expectJson(await response, 504, {
      error: LEGACY, code: "PROVIDER_TIMEOUT", message: MSG.timeout, action: "retry",
      outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied",
    });
    expect(mocks.transactionsSync).toHaveBeenCalledOnce();
    expect(mocks.accountsGet).toHaveBeenCalledTimes(accountsCalled ? 1 : 0);
    expectNoCommits();
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errorCode: "PROVIDER_TIMEOUT", requiresUpdate: false }));
    expect(mocks.unlock).toHaveBeenCalledOnce();
  });

  it("R12 an unconfirmed account commit is 503 unknown, with the transaction commit never attempted", async () => {
    mocks.persistAccounts.mockRejectedValueOnce(new AccountCommitUnconfirmedError(sensitiveError()));
    await expectJson(await POST(request()), 503, {
      error: LEGACY, code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed, action: "retry",
      outcome: "unknown", accountRefreshStatus: "unconfirmed", transactionOutcome: "not_applied",
    });
    expect(mocks.persistSync).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.unlock).toHaveBeenCalledOnce();
  });

  it("R13 an unconfirmed transaction commit after confirmed account persistence is 503 partial/unknown", async () => {
    mocks.persistSync.mockRejectedValueOnce(new SyncCommitUnconfirmedError(sensitiveError()));
    await expectJson(await POST(request()), 503, {
      error: LEGACY, code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed, action: "retry",
      outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown",
    });
    expect(mocks.persistAccounts).toHaveBeenCalledBefore(mocks.persistSync);
    expect(mocks.persistSync).toHaveBeenCalledOnce();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("R14 an account fencing rejection is 409 SYNC_SUPERSEDED/not_applied", async () => {
    mocks.persistAccounts.mockRejectedValueOnce(new AccountFencingRejectedError());
    await expectJson(await POST(request()), 409, {
      error: "SYNC_SUPERSEDED", code: "SYNC_SUPERSEDED", message: MSG.superseded, action: "check_status",
      outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied",
    });
    expect(mocks.persistSync).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a confirmed transaction commit rejection", error: () => new Error("Atomic Plaid sync commit failed", { cause: { code: "P0001" } }) },
    { name: "a transaction commit that was never admitted", error: () => new CommitAdmissionError() },
  ])("R15 $name followed by a fenced failure record is 409 partial", async ({ error }) => {
    mocks.persistSync.mockRejectedValueOnce(error());
    mocks.record.mockResolvedValueOnce(false);
    await expectJson(await POST(request()), 409, {
      error: "SYNC_SUPERSEDED", code: "SYNC_SUPERSEDED", message: MSG.superseded, action: "check_status",
      outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "not_applied",
    });
  });

  it.each([
    { name: "a confirmed transaction commit rejection", error: () => new Error("Atomic Plaid sync commit failed", { cause: { code: "P0001" } }) },
    { name: "a transaction commit that was never admitted", error: () => new CommitAdmissionError() },
  ])("R16 $name after account success is 500 partial, without an invented transaction outcome", async ({ error }) => {
    mocks.persistSync.mockRejectedValueOnce(error());
    await expectJson(await POST(request()), 500, {
      error: LEGACY, code: "INTERNAL_ERROR", message: MSG.internal, action: "none", outcome: "partial", accountRefreshStatus: "succeeded",
    });
    expect(mocks.record).toHaveBeenCalledOnce();
  });

  it("R17 an unavailable failure recorder does not hide a provider timeout", async () => {
    mocks.transactionsSync.mockRejectedValueOnce(new DeadlineError("PROVIDER_TIMEOUT"));
    mocks.record.mockRejectedValueOnce(sensitiveError());
    await expectJson(await POST(request()), 504, {
      error: LEGACY, code: "PROVIDER_TIMEOUT", message: MSG.timeout, action: "retry",
      outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied",
    });
    expect(mocks.record).toHaveBeenCalledOnce();
    expect(mocks.unlock).toHaveBeenCalledOnce();
    expectNoCommits();
  });

  it("R17 an unavailable failure recorder keeps an ambiguous commit unknown", async () => {
    mocks.persistSync.mockRejectedValueOnce(new SyncCommitUnconfirmedError(new Error("Synthetic lost acknowledgement")));
    mocks.record.mockRejectedValue(new Error("Synthetic recording outage"));
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ outcome: "partial", transactionOutcome: "unknown" });
  });
});

describe("R18-R20 conservative fallbacks and control flow", () => {
  it.each([
    { name: "rejected", error: () => new LeaseAcquisitionRejectedError({ code: "42501" }), cleanup: false },
    { name: "unconfirmed", error: () => new LeaseAcquisitionUnconfirmedError("unexpected_row"), cleanup: true },
  ])("R18 a $name lease acquisition is a generic 500 with no outcome", async ({ error, cleanup }) => {
    mocks.acquire.mockRejectedValueOnce(error());
    await expectJson(await POST(request()), 500, { error: LEGACY, code: "INTERNAL_ERROR", message: MSG.internal, action: "none" });
    expect(mocks.transactionsSync).not.toHaveBeenCalled();
    expectNoCommits();
    expect(mocks.unlock).toHaveBeenCalledTimes(cleanup ? 1 : 0);
  });

  it("R18 a lease acquisition that outlives preparation is a generic 500; cleanup targets only the attempted token", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    mocks.acquire.mockReturnValueOnce(new Promise(() => {}));
    const response = POST(request());
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.acquire).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(LIMITS.preparation);
    await expectJson(await response, 500, { error: LEGACY, code: "INTERNAL_ERROR", message: MSG.internal, action: "none" });
    const [{ token }] = mocks.acquire.mock.calls[0] as [{ token: string }];
    expect(mocks.unlock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ token }));
    expect(mocks.transactionsSync).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a context-free provider deadline", error: () => new DeadlineError("PROVIDER_TIMEOUT"), progress: {} },
    { name: "a context-free root deadline", error: () => new DeadlineError("SYNC_DEADLINE_EXCEEDED"), progress: {} },
    { name: "an unexpected error", error: () => new Error("SYNTHETIC_PRIVATE_DIAGNOSTIC"), progress: {} },
    {
      name: "a wrapped item deadline before account persistence",
      error: () => new SyncFailureError(new DeadlineError("SYNC_DEADLINE_EXCEEDED"), "recorded", "not_completed"),
      progress: { accountRefreshStatus: "not_completed" },
    },
  ])("R19 $name does not invent an outcome", async ({ error, progress }) => {
    mocks.syncPlaidItem.mockRejectedValueOnce(error());
    await expectJson(await POST(request()), 500, { error: LEGACY, code: "INTERNAL_ERROR", message: MSG.internal, action: "none", ...progress });
  });

  // DEFENSIVE (F2.4.3 P2-1): these wrappers are NOT reachable with the current
  // worker, which always wraps unconfirmed commits with recordingStatus
  // "failed". They prove that recording metadata never turns an unknown commit
  // outcome into a confirmed not_applied.
  it.each([
    {
      name: "an unconfirmed transaction commit marked skipped",
      error: () => new SyncFailureError(new SyncCommitUnconfirmedError(new Error("Synthetic")), "skipped", "succeeded"),
      progress: { outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown" },
    },
    {
      name: "an unconfirmed account commit marked skipped",
      error: () => new SyncFailureError(new AccountCommitUnconfirmedError(new Error("Synthetic")), "skipped", "unconfirmed"),
      progress: { outcome: "unknown", accountRefreshStatus: "unconfirmed", transactionOutcome: "not_applied" },
    },
    {
      name: "an unconfirmed transaction commit carrying a recorded login requirement",
      error: () => new SyncFailureError(
        Object.assign(new SyncCommitUnconfirmedError(new Error("Synthetic")), { response: { status: 400, data: { error_code: "ITEM_LOGIN_REQUIRED" } } }),
        "recorded", "succeeded"),
      progress: { outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown" },
    },
  ])("defensive precedence: $name stays SYNC_OUTCOME_UNCONFIRMED", async ({ error, progress }) => {
    mocks.syncPlaidItem.mockRejectedValueOnce(error());
    await expectJson(await POST(request()), 503, {
      error: LEGACY, code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed, action: "retry", ...progress,
    });
  });

  it.each([
    { name: "authentication", arrange: (signal: Error) => mocks.serverClient.mockRejectedValueOnce(signal) },
    { name: "the ownership lookup", arrange: (signal: Error) => { owned = lookup(async () => { throw signal; }); } },
    { name: "the sync worker", arrange: (signal: Error) => mocks.syncPlaidItem.mockRejectedValueOnce(signal) },
    { name: "a SyncFailureError cause", arrange: (signal: Error) => mocks.syncPlaidItem.mockRejectedValueOnce(new SyncFailureError(signal, "failed")) },
  ])("R20 a Next.js control-flow exception from $name propagates unchanged", async ({ arrange }) => {
    const signal = new DynamicServerError("cookies");
    arrange(signal);
    await expect(POST(request())).rejects.toBe(signal);
    expect(logs()).toStrictEqual([]);
  });
});

describe("R21/R22 disclosure and serialization", () => {
  it("R21 provider, database and token details never reach the body or the logs", async () => {
    mocks.transactionsSync.mockRejectedValueOnce(sensitiveError("INSTITUTION_DOWN"));
    await expectJson(await POST(request()), 500, {
      error: LEGACY, code: "INTERNAL_ERROR", message: MSG.internal, action: "none", accountRefreshStatus: "not_completed",
    });
    const logged = JSON.stringify(logs());
    for (const value of [...sentinels, ACCESS]) expect(logged).not.toContain(value);
    for (const call of logs()) {
      expect(call).toHaveLength(1);
      expect(Object.keys(call[0]).sort()).toEqual(expect.arrayContaining(["code", "event", "operation"]));
      expect(call[0]).toMatchObject({ event: "plaid_operation_failed" });
    }
    expect(logs()).toContainEqual([{ event: "plaid_operation_failed", operation: "sync_transactions", code: "INSTITUTION_DOWN", httpStatus: 503 }]);
  });

  it("R22 serializes only the selected public fields and omits absent optional fields", async () => {
    mocks.acquire.mockResolvedValueOnce({ acquired: false, token: ACCESS, internal: sentinels[0] });
    const text = await expectJson(await POST(request()), 409, {
      error: "SYNC_ALREADY_IN_PROGRESS", code: "SYNC_ALREADY_IN_PROGRESS", message: MSG.busy, action: "check_status", outcome: "not_applied",
    });
    expect(Object.keys(JSON.parse(text)).sort()).toStrictEqual(["action", "code", "error", "message", "outcome"]);
    expect(text).not.toMatch(/undefined|null|success|plaidItemId|accountRefreshStatus|transactionOutcome/);
  });
});
