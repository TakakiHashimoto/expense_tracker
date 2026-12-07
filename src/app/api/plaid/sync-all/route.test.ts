/**
 * F2.4.5: Sync All route integration (sequential batch of owned Items).
 *
 * Real: the exported POST handler, the outer error boundary, the route and item
 * deadlines (including canStartItem admission), requireApiUser, the classifier,
 * getSyncProgress, the translator's public payload, and the sync worker
 * (syncPlaidItem, refreshAccount without refreshAccountsFirst) with its
 * page/account fetchers and every error class.
 * Mocked: the Supabase clients, the Plaid client and the worker's data-access
 * leaves, each keyed by Item so one batch can mix outcomes. The worker builds
 * every SyncFailureError itself, except in the explicitly marked defensive and
 * context-free cases. Mocked leaves do not prove database atomicity or fencing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthApiError, AuthRetryableFetchError, AuthSessionMissingError } from "@supabase/supabase-js";
import { DynamicServerError } from "next/dist/client/components/hooks-server-context";
import { NextResponse } from "next/server";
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
vi.mock("@/features/plaid/server/syncPlaidItem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/plaid/server/syncPlaidItem")>();
  mocks.realSync = actual.syncPlaidItem;
  return { syncPlaidItem: mocks.syncPlaidItem };
});

const USER = "00000000-0000-4000-8000-0000000000c1";
const [A, B, C, D, E] = ["a", "b", "c", "d", "e"].map((x) => `00000000-0000-4000-8000-00000000000${x}`);
const token = (id: string) => `SYNTHETIC_ACCESS_TOKEN_${id.slice(-1).toUpperCase()}`;
const itemOf = (accessToken: string) => [A, B, C, D, E].find((id) => token(id) === accessToken)!;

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
  batch: "Some bank connections could not be synchronized.",
};

// Public per-Item failures (what the route must serialize).
const F = {
  busy: { code: "SYNC_ALREADY_IN_PROGRESS", message: MSG.busy, action: "check_status", outcome: "not_applied" },
  timeout: { code: "PROVIDER_TIMEOUT", message: MSG.timeout, action: "retry", outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied" },
  accountUnknown: { code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed, action: "retry", outcome: "unknown", accountRefreshStatus: "unconfirmed", transactionOutcome: "not_applied" },
  txUnknown: { code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed, action: "retry", outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown" },
  supersededBefore: { code: "SYNC_SUPERSEDED", message: MSG.superseded, action: "check_status", outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied" },
  supersededAfter: { code: "SYNC_SUPERSEDED", message: MSG.superseded, action: "check_status", outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "not_applied" },
  loginDomain: { code: "ITEM_LOGIN_REQUIRED", message: MSG.login, action: "reconnect", outcome: "not_applied" },
  loginRecorded: { code: "ITEM_LOGIN_REQUIRED", message: MSG.login, action: "reconnect", outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied" },
  internalAfter: { code: "INTERNAL_ERROR", message: MSG.internal, action: "none", outcome: "partial", accountRefreshStatus: "succeeded" },
  internalBefore: { code: "INTERNAL_ERROR", message: MSG.internal, action: "none", accountRefreshStatus: "not_completed" },
  internalNoContext: { code: "INTERNAL_ERROR", message: MSG.internal, action: "none" },
  internalNotDispatched: { code: "INTERNAL_ERROR", message: MSG.internal, action: "none", outcome: "not_applied" },
};
const synced = (plaidItemId: string, addedCount = 1, modifiedCount = 0, removedCount = 0) =>
  ({ plaidItemId, status: "synced", addedCount, modifiedCount, removedCount });
const failed = (plaidItemId: string, failure: object) => ({ plaidItemId, status: "failed", failure });
const busy = (plaidItemId: string) => ({ plaidItemId, status: "busy", failure: F.busy });
const notAttempted = (plaidItemId: string) => ({ plaidItemId, status: "not_attempted", reason: "deadline_budget" });

// Per-Item leaf behaviour; anything unset synchronizes normally.
type Plan = {
  counts?: [number, number, number];
  secret?: unknown;
  busy?: boolean;
  recoveryLogin?: boolean;
  transactions?: () => Promise<unknown>;
  accounts?: () => Promise<unknown>;
  persistAccounts?: () => Promise<unknown>;
  persistSync?: () => Promise<unknown>;
  record?: () => Promise<unknown>;
  acquire?: () => Promise<unknown>;
};
let items: string[];
let plans: Record<string, Plan>;
let itemLookup: () => Promise<unknown>;
const ownedLookup = { select: vi.fn(), eq: vi.fn(), retry: vi.fn() };
const plaid = { transactionsSync: mocks.transactionsSync, accountsGet: mocks.accountsGet, itemGet: mocks.itemGet };
const adminClient = { from: mocks.adminFrom };
const userClient = { auth: { getUser: mocks.getUser }, from: mocks.userFrom };
const plaidError = (code: string) =>
  Object.assign(new Error("Synthetic provider failure"), { response: { status: 400, data: { error_code: code } } });
const confirmedRejection = () => new Error("Atomic Plaid sync commit failed", { cause: { code: "P0001" } });
const reject = (error: () => unknown) => () => Promise.reject(error());

beforeEach(() => {
  for (const [name, mock] of Object.entries(mocks)) if (name !== "realSync") (mock as ReturnType<typeof vi.fn>).mockReset();
  for (const mock of Object.values(ownedLookup)) mock.mockReset();
  items = [A];
  plans = {};
  itemLookup = async () => ({ data: items.map((id) => ({ id })), error: null, status: 200 });
  mocks.syncPlaidItem.mockImplementation(mocks.realSync as never);
  mocks.getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null });
  mocks.serverClient.mockResolvedValue(userClient);
  ownedLookup.select.mockImplementation(() => ownedLookup);
  ownedLookup.eq.mockImplementation(() => ownedLookup);
  ownedLookup.retry.mockImplementation(() => itemLookup());
  mocks.userFrom.mockImplementation(() => ownedLookup);
  mocks.serverRole.mockReturnValue(adminClient);
  mocks.adminFrom.mockImplementation(() => {
    let id = "";
    const chain = {
      select: vi.fn(() => chain), retry: vi.fn(() => chain),
      eq: vi.fn((_column: string, value: string) => { id = value; return chain; }),
      single: vi.fn(async () => plans[id]?.secret ?? { data: { access_token: token(id) }, error: null, status: 200 }),
    };
    return chain;
  });
  mocks.plaidClient.mockReturnValue(plaid);
  mocks.acquire.mockImplementation(async ({ plaidItemUuid, token: leaseToken }: { plaidItemUuid: string; token: string }) => {
    const plan = plans[plaidItemUuid] ?? {};
    if (plan.acquire) return plan.acquire();
    if (plan.busy) return { acquired: false };
    return { acquired: true, token: leaseToken, cursor: "cursor-0", providerItemId: `provider-${plaidItemUuid}`, loginRequired: plan.recoveryLogin === true };
  });
  mocks.itemGet.mockImplementation(async ({ access_token }: { access_token: string }) =>
    ({ data: { item: { item_id: `provider-${itemOf(access_token)}`, error: { error_code: "ITEM_LOGIN_REQUIRED" } } } }));
  mocks.transactionsSync.mockImplementation(async ({ access_token }: { access_token: string }) => {
    const plan = plans[itemOf(access_token)] ?? {};
    if (plan.transactions) return plan.transactions();
    const [added, modified, removed] = plan.counts ?? [1, 0, 0];
    const rows = (n: number, kind: string) => Array.from({ length: n }, (_, i) => ({ transaction_id: `${kind}-${i}` }));
    return { data: { added: rows(added, "a"), modified: rows(modified, "m"), removed: rows(removed, "r"), next_cursor: "cursor-1", has_more: false } };
  });
  mocks.accountsGet.mockImplementation(async ({ access_token }: { access_token: string }) =>
    plans[itemOf(access_token)]?.accounts?.() ?? { data: { accounts: [{ account_id: "acct-1" }] } });
  mocks.persistAccounts.mockImplementation(async ({ plaidItemUuid }: { plaidItemUuid: string }) => plans[plaidItemUuid]?.persistAccounts?.());
  mocks.persistSync.mockImplementation(async ({ itemUuid }: { itemUuid: string }) => plans[itemUuid]?.persistSync?.() ?? { success: true });
  mocks.record.mockImplementation(async ({ plaidItemUuid }: { plaidItemUuid: string }) => plans[plaidItemUuid]?.record?.() ?? true);
  mocks.unlock.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.mocked(console.error).mockRestore();
  vi.useRealTimers();
});

const logs = () => vi.mocked(console.error).mock.calls;
const syncedIds = () => mocks.syncPlaidItem.mock.calls.map(([args]) => (args as { plaidItemUuid: string }).plaidItemUuid);

/** Exact body, no disclosure, one terminal result per Item, and legacy fields consistent with itemResults. */
async function expectJson(response: Response, status: number, body: Record<string, unknown>) {
  expect(response).toBeInstanceOf(NextResponse);
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")?.split(";")[0]).toBe("application/json");
  const text = await response.text();
  for (const value of [...sentinels, ...[A, B, C, D, E].map(token)]) expect(text).not.toContain(value);
  const parsed = JSON.parse(text) as Record<string, unknown>;
  expect(parsed).toStrictEqual(body);
  if (Array.isArray(parsed.itemResults)) {
    const results = parsed.itemResults as Array<{ plaidItemId: string; status: string }>;
    expect(results.map((r) => r.plaidItemId)).toStrictEqual(items);
    expect(parsed.syncedItemCount).toBe(results.filter((r) => r.status === "synced").length);
    expect(parsed.busyItemCount).toBe(results.filter((r) => r.status === "busy").length);
    expect(parsed.notAttemptedItems).toStrictEqual(results.filter((r) => r.status === "not_attempted").map((r) => r.plaidItemId));
  }
  // No batch-wide account or transaction status is ever invented.
  expect(parsed).not.toHaveProperty("accountRefreshStatus");
  expect(parsed).not.toHaveProperty("transactionOutcome");
  return parsed;
}
const legacyEmpty = { notAttemptedItems: [], unconfirmedItems: [], skippedItems: [] };

describe("authentication and ownership", () => {
  it("looks up only the caller's Items and syncs each with refreshAccount (not account-first)", async () => {
    items = [A, B];
    await expectJson(await POST(), 200, {
      success: true, addedCount: 2, modifiedCount: 0, removedCount: 0, busyItemCount: 0, syncedItemCount: 2,
      ...legacyEmpty, itemResults: [synced(A), synced(B)],
    });
    expect(mocks.userFrom).toHaveBeenCalledExactlyOnceWith("plaid_items");
    expect(ownedLookup.select).toHaveBeenCalledWith("id");
    expect(ownedLookup.eq.mock.calls).toStrictEqual([["user_id", USER]]);
    expect(mocks.getUser).toHaveBeenCalledBefore(mocks.userFrom);
    expect(ownedLookup.retry).toHaveBeenCalledBefore(mocks.serverRole);
    // Each privileged secret lookup uses an Item from the owned result.
    expect(mocks.adminFrom.mock.results.map((r) => r.value.eq.mock.calls)).toStrictEqual([[["plaid_item_id", A]], [["plaid_item_id", B]]]);
    expect(mocks.syncPlaidItem.mock.calls.map(([args]) => args)).toStrictEqual([A, B].map((id) => ({
      supabase: adminClient, plaidItemUuid: id, plaidClient: plaid, userId: USER, accessToken: token(id), refreshAccount: true,
    })));
    // Real worker order for refreshAccount without refreshAccountsFirst.
    expect(mocks.transactionsSync).toHaveBeenCalledBefore(mocks.accountsGet);
    expect(mocks.persistAccounts).toHaveBeenCalledBefore(mocks.persistSync);
  });

  it.each([
    { name: "missing session", error: new AuthSessionMissingError(), status: 401, code: "UNAUTHENTICATED", action: "sign_in", message: MSG.signIn, legacy: "User is not authenticated" },
    { name: "invalid session", error: new AuthApiError("Synthetic invalid JWT", 403, "bad_jwt"), status: 401, code: "UNAUTHENTICATED", action: "sign_in", message: MSG.signIn, legacy: "User is not authenticated" },
    { name: "auth outage", error: new AuthRetryableFetchError("SYNTHETIC_PRIVATE_AUTH_DETAIL", 503), status: 503, code: "AUTH_UNAVAILABLE", action: "retry", message: MSG.unavailable, legacy: "Failed to fetch user" },
    { name: "ambiguous code-less 401", error: new AuthApiError("Synthetic ambiguous rejection", 401, undefined), status: 500, code: "AUTH_UNVERIFIED", action: "none", message: MSG.unverified, legacy: "Failed to fetch user" },
  ])("$name returns $status $code with no lookup, privileged or provider work", async ({ error, status, code, action, message, legacy }) => {
    mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error });
    await expectJson(await POST(), status, { error: legacy, code, message, action, outcome: "not_applied" });
    expect(mocks.userFrom).not.toHaveBeenCalled();
    expect(mocks.serverRole).not.toHaveBeenCalled();
    expect(mocks.plaidClient).not.toHaveBeenCalled();
    expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
    expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation: "authenticate", code: "UNKNOWN_ERROR" }]]);
  });

  it.each([{ id: "user-uuid" }, null])("an invalid authenticated user (%j) is INTERNAL_ERROR before any lookup", async (user) => {
    mocks.getUser.mockResolvedValueOnce({ data: { user }, error: null });
    await expectJson(await POST(), 500, { error: "Failed to fetch user", code: "INTERNAL_ERROR", message: MSG.internal, action: "none", outcome: "not_applied" });
    expect(mocks.userFrom).not.toHaveBeenCalled();
    expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
  });

  it("an authentication timeout is AUTH_UNAVAILABLE and a late success starts nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    let complete!: (value: unknown) => void;
    mocks.getUser.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    const response = POST();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(LIMITS.preparation);
    await expectJson(await response, 503, { error: "Failed to fetch user", code: "AUTH_UNAVAILABLE", message: MSG.unavailable, action: "retry", outcome: "not_applied" });
    complete({ data: { user: { id: USER } }, error: null });
    await vi.advanceTimersByTimeAsync(LIMITS.route);
    expect(mocks.userFrom).not.toHaveBeenCalled();
    expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
  });

  it.each([
    { name: "Item lookup failure", result: { data: null, error: { code: "57014", message: "SYNTHETIC_PRIVATE_DB_DETAIL" }, status: 500 }, status: 500, error: "Failed to fetch plaid items" },
    { name: "no connected Items", result: { data: [], error: null, status: 200 }, status: 404, error: "No connected bank found" },
  ])("$name keeps the legacy $status response with no privileged or provider work", async ({ result, status, error }) => {
    itemLookup = async () => result;
    await expectJson(await POST(), status, { error });
    expect(mocks.serverRole).not.toHaveBeenCalled();
    expect(mocks.plaidClient).not.toHaveBeenCalled();
    expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
  });
});

describe("batch execution", () => {
  it("counts a successful zero-change Item as synced", async () => {
    items = [A, B];
    plans[B] = { counts: [0, 0, 0] };
    await expectJson(await POST(), 200, {
      success: true, addedCount: 1, modifiedCount: 0, removedCount: 0, busyItemCount: 0, syncedItemCount: 2,
      ...legacyEmpty, itemResults: [synced(A), synced(B, 0)],
    });
  });

  it.each([
    { name: "all busy", busyIds: [A, B], expected: { addedCount: 0, syncedItemCount: 0, busyItemCount: 2 }, results: [busy(A), busy(B)] },
    { name: "success plus busy", busyIds: [B], expected: { addedCount: 1, syncedItemCount: 1, busyItemCount: 1 }, results: [synced(A), busy(B)] },
  ])("$name stays HTTP 200 (not proof that every Item synced)", async ({ busyIds, expected, results }) => {
    items = [A, B];
    for (const id of busyIds) plans[id] = { busy: true };
    await expectJson(await POST(), 200, {
      success: true, ...expected, modifiedCount: 0, removedCount: 0,
      notAttemptedItems: [], unconfirmedItems: [], skippedItems: busyIds, itemResults: results,
    });
    expect(mocks.persistSync).toHaveBeenCalledTimes(2 - busyIds.length);
  });

  it("isolates a failed Item: later Items still run, and a secret failure does not erase earlier success", async () => {
    items = [A, B, C];
    plans[B] = { secret: { data: null, error: { code: "PGRST116", message: "SYNTHETIC_PRIVATE_DB_DETAIL" }, status: 406 } };
    plans[C] = { counts: [3, 1, 1] };
    await expectJson(await POST(), 500, {
      success: false, error: "Failed to sync transactions",
      code: "SYNC_BATCH_INCOMPLETE", message: MSG.batch, action: "check_status", outcome: "partial",
      addedCount: 4, modifiedCount: 1, removedCount: 1, busyItemCount: 0, syncedItemCount: 2,
      failedItems: [{ plaidItemId: B, error: "SYNC_FAILED" }], ...legacyEmpty,
      itemResults: [synced(A), failed(B, F.internalNotDispatched), synced(C, 3, 1, 1)],
    });
    expect(syncedIds()).toStrictEqual([A, C]);
  });

  it("stops dispatching when the route budget no longer admits an Item; unattempted Items get explicit results", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    items = [A, B, C];
    mocks.syncPlaidItem.mockImplementationOnce(async (args: never) => {
      vi.advanceTimersByTime(42_000);
      return (mocks.realSync as (a: never) => Promise<unknown>)(args);
    });
    const response = POST();
    await vi.advanceTimersByTimeAsync(0);
    await expectJson(await response, 500, {
      success: false, error: "Failed to sync transactions",
      code: "SYNC_BATCH_INCOMPLETE", message: MSG.batch, action: "check_status", outcome: "partial",
      addedCount: 1, modifiedCount: 0, removedCount: 0, busyItemCount: 0, syncedItemCount: 1,
      failedItems: [], notAttemptedItems: [B, C], unconfirmedItems: [], skippedItems: [],
      itemResults: [synced(A), notAttempted(B), notAttempted(C)],
    });
    expect(syncedIds()).toStrictEqual([A]);
    expect(mocks.adminFrom).toHaveBeenCalledOnce();
  });

  it("all Items not attempted is an incomplete batch with nothing applied", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    items = [A, B];
    mocks.serverRole.mockImplementationOnce(() => { vi.advanceTimersByTime(42_000); return adminClient; });
    const response = POST();
    await vi.advanceTimersByTimeAsync(0);
    await expectJson(await response, 500, {
      success: false, error: "Failed to sync transactions",
      code: "SYNC_BATCH_INCOMPLETE", message: MSG.batch, action: "check_status", outcome: "not_applied",
      addedCount: 0, modifiedCount: 0, removedCount: 0, busyItemCount: 0, syncedItemCount: 0,
      failedItems: [], notAttemptedItems: [A, B], unconfirmedItems: [], skippedItems: [],
      itemResults: [notAttempted(A), notAttempted(B)],
    });
    expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
  });
});

describe("per-Item financial outcomes through the real worker (single-Item batches)", () => {
  it.each([
    { name: "provider timeout", plan: { transactions: reject(() => new DeadlineError("PROVIDER_TIMEOUT")) }, failure: F.timeout, legacy: "SYNC_FAILED", status: 504, code: "PROVIDER_TIMEOUT", action: "retry", outcome: "not_applied" },
    { name: "ambiguous account commit", plan: { persistAccounts: reject(() => new AccountCommitUnconfirmedError(sensitiveError())) }, failure: F.accountUnknown, legacy: "SYNC_FAILED", status: 503, code: "SYNC_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "unknown" },
    { name: "ambiguous transaction commit after account success", plan: { persistSync: reject(() => new SyncCommitUnconfirmedError(sensitiveError())) }, failure: F.txUnknown, legacy: "SYNC_FAILED", status: 503, code: "SYNC_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "partial" },
    { name: "account fencing rejection", plan: { persistAccounts: reject(() => new AccountFencingRejectedError()) }, failure: F.supersededBefore, legacy: "SYNC_SUPERSEDED", status: 409, code: "SYNC_SUPERSEDED", action: "check_status", outcome: "not_applied" },
    { name: "superseded after account success", plan: { persistSync: reject(confirmedRejection), record: async () => false }, failure: F.supersededAfter, legacy: "SYNC_SUPERSEDED", status: 409, code: "SYNC_SUPERSEDED", action: "check_status", outcome: "partial" },
    { name: "recorded provider login requirement", plan: { transactions: reject(() => plaidError("ITEM_LOGIN_REQUIRED")) }, failure: F.loginRecorded, legacy: "ITEM_LOGIN_REQUIRED", status: 409, code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "not_applied" },
    { name: "login-required recovery result", plan: { recoveryLogin: true }, failure: F.loginDomain, legacy: "ITEM_LOGIN_REQUIRED", status: 409, code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "not_applied" },
    { name: "generic failure after account success", plan: { persistSync: reject(confirmedRejection) }, failure: F.internalAfter, legacy: "SYNC_FAILED", status: 500, code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome: "partial" },
    { name: "unadmitted transaction commit after account success", plan: { persistSync: reject(() => new CommitAdmissionError()) }, failure: F.internalAfter, legacy: "SYNC_FAILED", status: 500, code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome: "partial" },
    { name: "rejected lease acquisition", plan: { acquire: reject(() => new LeaseAcquisitionRejectedError({ code: "42501" })) }, failure: F.internalNoContext, legacy: "SYNC_FAILED", status: 500, code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome: undefined },
    { name: "unconfirmed lease acquisition", plan: { acquire: reject(() => new LeaseAcquisitionUnconfirmedError("unexpected_row")) }, failure: F.internalNoContext, legacy: "SYNC_FAILED", status: 500, code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome: undefined },
  ])("$name", async ({ plan, failure, legacy, status, code, action, outcome }) => {
    plans[A] = plan as Plan;
    const message = { PROVIDER_TIMEOUT: MSG.timeout, SYNC_OUTCOME_UNCONFIRMED: MSG.unconfirmed, SYNC_SUPERSEDED: MSG.superseded, ITEM_LOGIN_REQUIRED: MSG.login, SYNC_BATCH_INCOMPLETE: MSG.batch }[code];
    const body = await expectJson(await POST(), status, {
      success: false,
      error: legacy === "SYNC_FAILED" ? "Failed to sync transactions" : legacy,
      ...(legacy === "ITEM_LOGIN_REQUIRED" ? { plaidItemId: A } : {}),
      code, message, action, ...(outcome ? { outcome } : {}),
      addedCount: 0, modifiedCount: 0, removedCount: 0, busyItemCount: 0, syncedItemCount: 0,
      failedItems: [{ plaidItemId: A, error: legacy }],
      notAttemptedItems: [],
      unconfirmedItems: failure.code === "SYNC_OUTCOME_UNCONFIRMED" ? [A] : [],
      skippedItems: legacy === "SYNC_SUPERSEDED" ? [A] : [],
      itemResults: [failed(A, failure)],
    });
    expect(body).toBeDefined();
  });

  it("an unavailable failure recorder does not hide a provider timeout, and never claims a reconnect", async () => {
    items = [A, B];
    plans[A] = { transactions: reject(() => new DeadlineError("PROVIDER_TIMEOUT")), record: reject(() => sensitiveError()) };
    plans[B] = { transactions: reject(() => plaidError("ITEM_LOGIN_REQUIRED")), record: reject(() => new Error("Synthetic recording outage")) };
    const body = await expectJson(await POST(), 500, {
      success: false, error: "Failed to sync transactions",
      code: "SYNC_BATCH_INCOMPLETE", message: MSG.batch, action: "check_status",
      addedCount: 0, modifiedCount: 0, removedCount: 0, busyItemCount: 0, syncedItemCount: 0,
      failedItems: [{ plaidItemId: A, error: "SYNC_FAILED" }, { plaidItemId: B, error: "SYNC_FAILED" }], ...legacyEmpty,
      itemResults: [failed(A, F.timeout), failed(B, F.internalBefore)],
    });
    // B's outcome is not established, so the batch outcome is omitted rather than invented.
    expect(body).not.toHaveProperty("outcome");
  });

  it("a confirmed commit followed by a lease release failure stays synced", async () => {
    mocks.unlock.mockRejectedValueOnce(new Error("Synthetic release failure"));
    await expectJson(await POST(), 200, {
      success: true, addedCount: 1, modifiedCount: 0, removedCount: 0, busyItemCount: 0, syncedItemCount: 1,
      ...legacyEmpty, itemResults: [synced(A)],
    });
  });
});

describe("aggregation", () => {
  it("the five-Item mixed batch keeps every Item's own outcome and an honest aggregate", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    items = [A, B, C, D, E];
    plans[A] = { counts: [2, 0, 0] };
    plans[B] = { persistSync: reject(() => new SyncCommitUnconfirmedError(new Error("Synthetic lost acknowledgement"))) };
    plans[C] = { transactions: reject(() => plaidError("ITEM_LOGIN_REQUIRED")) };
    plans[D] = { busy: true };
    // D consumes the route budget (outside any phase), so E is never admitted.
    mocks.syncPlaidItem.mockImplementation(async (args: { plaidItemUuid: string }) => {
      if (args.plaidItemUuid === D) vi.advanceTimersByTime(42_000);
      return (mocks.realSync as (a: unknown) => Promise<unknown>)(args);
    });
    const response = POST();
    await vi.advanceTimersByTimeAsync(0);
    await expectJson(await response, 503, {
      success: false, error: "Failed to sync transactions",
      code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed, action: "check_status", outcome: "partial",
      addedCount: 2, modifiedCount: 0, removedCount: 0, busyItemCount: 1, syncedItemCount: 1,
      failedItems: [{ plaidItemId: B, error: "SYNC_FAILED" }, { plaidItemId: C, error: "ITEM_LOGIN_REQUIRED" }],
      notAttemptedItems: [E], unconfirmedItems: [B], skippedItems: [D],
      itemResults: [synced(A, 2), failed(B, F.txUnknown), failed(C, F.loginRecorded), busy(D), notAttempted(E)],
    });
    expect(syncedIds()).toStrictEqual([A, B, C, D]);
  });

  it.each([
    {
      name: "success plus provider timeout", setup: () => { plans[B] = { transactions: reject(() => new DeadlineError("PROVIDER_TIMEOUT")) }; },
      status: 504, code: "PROVIDER_TIMEOUT", action: "retry", outcome: "partial", error: "Failed to sync transactions", results: [synced(A), failed(B, F.timeout)],
    },
    {
      name: "success plus unconfirmed commit", setup: () => { plans[B] = { persistAccounts: reject(() => new AccountCommitUnconfirmedError(new Error("Synthetic"))) }; },
      status: 503, code: "SYNC_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "partial", error: "Failed to sync transactions", results: [synced(A), failed(B, F.accountUnknown)],
    },
    {
      name: "success plus login-required failure", setup: () => { plans[B] = { recoveryLogin: true }; },
      status: 409, code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "partial", error: "ITEM_LOGIN_REQUIRED", results: [synced(A), failed(B, F.loginDomain)],
    },
    {
      name: "partial account success with no fully synced Item", setup: () => { plans[A] = { persistSync: reject(confirmedRejection) }; plans[B] = { transactions: reject(() => new DeadlineError("PROVIDER_TIMEOUT")) }; },
      status: 500, code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome: "partial", error: "Failed to sync transactions", results: [failed(A, F.internalAfter), failed(B, F.timeout)],
    },
    {
      name: "unknown commit with no confirmed success", setup: () => { plans[A] = { persistAccounts: reject(() => new AccountCommitUnconfirmedError(new Error("Synthetic"))) }; plans[B] = { busy: true }; },
      status: 503, code: "SYNC_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "unknown", error: "Failed to sync transactions", results: [failed(A, F.accountUnknown), busy(B)],
    },
    {
      name: "mixed login-required and generic failures", setup: () => { plans[A] = { recoveryLogin: true }; plans[B] = { accounts: reject(() => plaidError("INSTITUTION_DOWN")) }; },
      status: 500, code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome: undefined, error: "Failed to sync transactions", results: [failed(A, F.loginDomain), failed(B, F.internalBefore)],
    },
    {
      name: "all known non-applied outcomes", setup: () => { plans[A] = { transactions: reject(() => new DeadlineError("PROVIDER_TIMEOUT")) }; plans[B] = { busy: true }; },
      status: 504, code: "PROVIDER_TIMEOUT", action: "retry", outcome: "not_applied", error: "Failed to sync transactions", results: [failed(A, F.timeout), busy(B)],
    },
    {
      name: "insufficient evidence for an aggregate outcome", setup: () => { plans[A] = { acquire: reject(() => new LeaseAcquisitionUnconfirmedError("unexpected_row")) }; plans[B] = { busy: true }; },
      status: 500, code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome: undefined, error: "Failed to sync transactions", results: [failed(A, F.internalNoContext), busy(B)],
    },
    {
      name: "homogeneous superseded failures", setup: () => { plans[A] = { persistAccounts: reject(() => new AccountFencingRejectedError()) }; plans[B] = { persistSync: reject(confirmedRejection), record: async () => false }; },
      status: 409, code: "SYNC_SUPERSEDED", action: "check_status", outcome: "partial", error: "SYNC_SUPERSEDED", results: [failed(A, F.supersededBefore), failed(B, F.supersededAfter)],
    },
  ])("$name -> $status $code / outcome $outcome", async ({ setup, status, code, action, outcome, error, results }) => {
    items = [A, B];
    setup();
    const response = await POST();
    const body = await response.json();
    expect(response.status).toBe(status);
    expect(body).toMatchObject({ success: false, error, code, action, itemResults: results });
    expect(body.itemResults).toStrictEqual(results);
    if (outcome === undefined) expect(body).not.toHaveProperty("outcome");
    else expect(body.outcome).toBe(outcome);
    expect(body).not.toHaveProperty("accountRefreshStatus");
    expect(body).not.toHaveProperty("transactionOutcome");
    if (error === "ITEM_LOGIN_REQUIRED") expect(body.plaidItemId).toBe(B);
    else expect(body).not.toHaveProperty("plaidItemId");
  });
});

describe("safety and compatibility", () => {
  // DEFENSIVE: not reachable with the current worker (it always wraps
  // unconfirmed commits with recordingStatus "failed").
  it("explicit commit uncertainty wins over contradictory skipped metadata", async () => {
    items = [A, B];
    mocks.syncPlaidItem
      .mockRejectedValueOnce(new SyncFailureError(new SyncCommitUnconfirmedError(new Error("Synthetic")), "skipped", "succeeded"))
      .mockRejectedValueOnce(new SyncFailureError(new AccountCommitUnconfirmedError(new Error("Synthetic")), "skipped", "unconfirmed"));
    await expectJson(await POST(), 503, {
      success: false, error: "Failed to sync transactions",
      code: "SYNC_OUTCOME_UNCONFIRMED", message: MSG.unconfirmed, action: "check_status", outcome: "partial",
      addedCount: 0, modifiedCount: 0, removedCount: 0, busyItemCount: 0, syncedItemCount: 0,
      failedItems: [{ plaidItemId: A, error: "SYNC_FAILED" }, { plaidItemId: B, error: "SYNC_FAILED" }],
      notAttemptedItems: [], unconfirmedItems: [A, B], skippedItems: [],
      itemResults: [failed(A, F.txUnknown), failed(B, F.accountUnknown)],
    });
  });

  it.each([
    { name: "a context-free provider deadline", error: () => new DeadlineError("PROVIDER_TIMEOUT") },
    { name: "an unexpected unwrapped error", error: () => new Error("SYNTHETIC_PRIVATE_DIAGNOSTIC") },
  ])("$name gets no invented financial outcome", async ({ error }) => {
    mocks.syncPlaidItem.mockRejectedValueOnce(error());
    const body = await expectJson(await POST(), 500, {
      success: false, error: "Failed to sync transactions", code: "SYNC_BATCH_INCOMPLETE", message: MSG.batch, action: "check_status",
      addedCount: 0, modifiedCount: 0, removedCount: 0, busyItemCount: 0, syncedItemCount: 0,
      failedItems: [{ plaidItemId: A, error: "SYNC_FAILED" }], ...legacyEmpty, itemResults: [failed(A, F.internalNoContext)],
    });
    expect(JSON.stringify(body)).not.toContain("SYNTHETIC_PRIVATE_DIAGNOSTIC");
  });

  it.each([
    { name: "authentication", arrange: (signal: Error) => mocks.serverClient.mockRejectedValueOnce(signal) },
    { name: "the Item lookup", arrange: (signal: Error) => { itemLookup = () => Promise.reject(signal); } },
    { name: "a later Item's worker", arrange: (signal: Error) => { items = [A, B]; mocks.syncPlaidItem.mockImplementationOnce(mocks.realSync as never).mockRejectedValueOnce(signal); } },
    { name: "a SyncFailureError cause", arrange: (signal: Error) => mocks.syncPlaidItem.mockRejectedValueOnce(new SyncFailureError(signal, "failed")) },
  ])("a Next.js control-flow exception from $name propagates unchanged", async ({ arrange }) => {
    const signal = new DynamicServerError("cookies");
    arrange(signal);
    await expect(POST()).rejects.toBe(signal);
    expect(logs()).toStrictEqual([]);
  });

  it("provider, database and token details never reach the body or the logs", async () => {
    items = [A, B];
    plans[A] = { transactions: reject(() => sensitiveError("INSTITUTION_DOWN")) };
    plans[B] = { secret: { data: null, error: { code: "PGRST116", message: sentinels[3] }, status: 406 } };
    const response = await POST();
    const text = await response.text();
    const logged = JSON.stringify(logs());
    for (const value of [...sentinels, token(A), token(B)]) {
      expect(text).not.toContain(value);
      expect(logged).not.toContain(value);
    }
    for (const call of logs()) {
      expect(call).toHaveLength(1);
      expect(call[0]).toMatchObject({ event: "plaid_operation_failed" });
    }
    expect(logs()).toContainEqual([{ event: "plaid_operation_failed", operation: "sync_all", code: "INSTITUTION_DOWN", httpStatus: 503 }]);
  });
});
