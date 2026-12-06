import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PlaidApi } from "plaid";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";
import { withRouteDeadline, Deadline, DeadlineError } from "@/features/plaid/server/deadline";
import { syncTransactions } from "@/features/plaid/server/sync";

const admin = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/supabase/server-role", () => ({ createServerRoleClient: () => admin.client }));
const never = () => new Promise<never>(() => {});
const observed = <T>(p: Promise<T>) => p.catch((e: unknown) => e);
const page = (cursor = "next", more = false) => ({ data: { added: [], modified: [], removed: [], next_cursor: cursor, has_more: more } });
function fixture() {
  const operations: Array<{ name: string; payload?: Record<string, unknown> }> = [];
  // PostgREST array representations; the lease row echoes the written token.
  const handlers: Record<string, (payload?: Record<string, unknown>) => Promise<unknown>> = {
    lease: async (payload) => ({ data: [{ id: "item", user_id: "user", sync_lock_token: payload?.sync_lock_token, transactions_cursor: "original",
      status: "active", last_sync_error: null, plaid_item_id: "provider-item" }], error: null, status: 200 }),
    unlock: async () => ({ data: [{ id: "item" }], error: null, status: 200 }),
    commit_plaid_accounts: async () => ({ data: true, error: null, status: 200 }),
    commit_plaid_sync: async () => ({ data: null, error: null, status: 204 }),
    record_plaid_sync_failure: async () => ({ data: true, error: null, status: 200 }),
  };
  const dispatch = (name: string, payload?: Record<string, unknown>) => { operations.push({ name, payload }); return handlers[name](payload); };
  function chain(name: string, payload?: Record<string, unknown>) {
    const builder = {
      update: (value: Record<string, unknown>) => { name = value.sync_lock_token === null ? "unlock" : "lease"; payload = value; return builder; },
      eq: vi.fn(() => builder), neq: vi.fn(() => builder), or: vi.fn(() => builder), select: vi.fn(() => builder),
      retry: vi.fn((enabled: boolean) => { expect(enabled).toBe(false); return builder; }),
      maybeSingle: () => builder,
      then: (resolve: (value: unknown) => unknown, reject: (e: unknown) => unknown) => dispatch(name, payload).then(resolve, reject),
    };
    return builder;
  }
  const supabase = { from: () => chain("lease"), rpc: chain } as unknown as SupabaseClient;
  admin.client = supabase;
  const plaid = { transactionsSync: vi.fn(async () => page()), accountsGet: vi.fn(async () => ({ data: { accounts: [] } })), itemGet: vi.fn() };
  const args = { supabase, plaidClient: plaid as unknown as PlaidApi, userId: "user", plaidItemUuid: "item", accessToken: "synthetic-token", refreshAccount: true };
  return { operations, handlers, plaid, args };
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("D09/D14/D15 provider timeout never persists partial data or advances the cursor", async () => {
  const f = fixture();
  f.plaid.transactionsSync.mockResolvedValueOnce(page("page1", true)).mockImplementationOnce(never);
  const result = observed(syncPlaidItem(f.args));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await result).toMatchObject({ originalError: { code: "PROVIDER_TIMEOUT" }, recordingStatus: "recorded" });
  expect(f.operations.map((x) => x.name)).toEqual(["lease", "record_plaid_sync_failure", "unlock"]);
  expect(f.operations[1].payload).toMatchObject({ p_expected_cursor: "original", p_error_code: "PROVIDER_TIMEOUT", p_requires_update: false });
  expect(vi.getTimerCount()).toBe(0);
});
it("D12 rejects repeated progress before a third page", async () => {
  const f = fixture(); f.plaid.transactionsSync.mockResolvedValue(page("page1", true));
  await expect(syncPlaidItem(f.args)).rejects.toMatchObject({ originalError: { code: "SYNC_PAGINATION_LIMIT" } });
  expect(f.plaid.transactionsSync).toHaveBeenCalledTimes(2);
  expect(f.operations.map((x) => x.name)).toEqual(["lease", "record_plaid_sync_failure", "unlock"]);
});
it("D13 legitimate results beyond 50 pages repeatedly fail without committing a partial cursor", async () => {
  const f = fixture();
  let count = 0;
  f.plaid.transactionsSync.mockImplementation(async () => page(`valid-${++count}`, true));
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(syncPlaidItem(f.args)).rejects.toMatchObject({ originalError: { code: "SYNC_PAGINATION_LIMIT" } });
  }
  expect(count).toBe(100);
  expect(f.operations.some((x) => x.name.startsWith("commit"))).toBe(false);
  expect(f.operations.filter((x) => x.name === "record_plaid_sync_failure").every((x) => x.payload?.p_expected_cursor === "original")).toBe(true);
});
it.each([
  { has_more: "true", next_cursor: "next" }, { has_more: true, next_cursor: "" },
  { has_more: true, next_cursor: null }, { has_more: true, next_cursor: "original" },
])("D12 fails closed on malformed or non-progressing pagination %j", async (fields) => {
  const client = { transactionsSync: async () => ({ ...page(), data: { ...page().data, ...fields } }) } as unknown as PlaidApi;
  await expect(syncTransactions("synthetic", "original", client)).rejects.toMatchObject({ code: "SYNC_PAGINATION_LIMIT" });
});
it("D16 lost acquisition response attempts conditional cleanup with the same attempted token", async () => {
  const f = fixture(); f.handlers.lease = never;
  const result = observed(syncPlaidItem(f.args));
  await vi.advanceTimersByTimeAsync(4000);
  expect(await result).toBeInstanceOf(DeadlineError);
  expect(f.operations.map((x) => x.name)).toEqual(["lease", "unlock"]);
  expect(f.operations[0].payload?.sync_lock_token).toEqual(expect.any(String));
  expect(f.plaid.transactionsSync).not.toHaveBeenCalled();
});
it("D14 no commit dispatch after a synchronous provider callback exceeds its request cap", async () => {
  const f = fixture();
  f.plaid.transactionsSync.mockImplementation(async () => { vi.advanceTimersByTime(30_000); return page(); });
  await expect(withRouteDeadline(false, () => syncPlaidItem(f.args), Deadline.after(40_000))).rejects.toMatchObject({ originalError: { code: "PROVIDER_TIMEOUT" } });
  expect(f.operations.some((x) => x.name.startsWith("commit"))).toBe(false);
});
it("D18 confirmed independent account and transaction commits succeed", async () => {
  const f = fixture(); expect(await syncPlaidItem(f.args)).toMatchObject({ status: "synced" });
  expect(f.operations.map((x) => x.name)).toEqual(["lease", "commit_plaid_accounts", "commit_plaid_sync", "unlock"]);
});
it("D19 a confirmed SQL rejection may record failure with the original fence", async () => {
  const f = fixture();
  f.handlers.commit_plaid_sync = async () => ({ data: null, status: 400, error: { code: "P0001", message: "fixture rejected", details: null, hint: null } });
  await expect(syncPlaidItem(f.args)).rejects.toMatchObject({ recordingStatus: "recorded", accountRefreshStatus: "succeeded" });
  expect(f.operations.map((x) => x.name)).toEqual(["lease", "commit_plaid_accounts", "commit_plaid_sync", "record_plaid_sync_failure", "unlock"]);
});
it.each(["commit_plaid_accounts", "commit_plaid_sync"])("D20/D21 %s timeout remains unknown, with no overwrite or replay", async (name) => {
  const f = fixture(); f.handlers[name] = never;
  const result = observed(syncPlaidItem(f.args));
  // M3: an unused account-commit share remains available to the tx commit.
  await vi.advanceTimersByTimeAsync(name === "commit_plaid_accounts" ? 4000 : 8000);
  expect(await result).toMatchObject({ originalError: { name: name.endsWith("accounts") ? "AccountCommitUnconfirmedError" : "SyncCommitUnconfirmedError" }, recordingStatus: "failed" });
  expect(f.operations.filter((x) => x.name === name)).toHaveLength(1);
  expect(f.operations.some((x) => x.name === "record_plaid_sync_failure")).toBe(false);
  expect(f.operations.at(-1)?.name).toBe("unlock");
});
it("D22 account success followed by provider timeout preserves that account outcome", async () => {
  const f = fixture(); f.plaid.transactionsSync.mockImplementation(never);
  const result = observed(syncPlaidItem({ ...f.args, refreshAccountsFirst: true }));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await result).toMatchObject({ accountRefreshStatus: "succeeded", originalError: { code: "PROVIDER_TIMEOUT" } });
  expect(f.operations.map((x) => x.name)).toEqual(["lease", "commit_plaid_accounts", "record_plaid_sync_failure", "unlock"]);
});
it("D25/D26/D27/D28 hung failure recording and release cannot conceal the primary timeout", async () => {
  const f = fixture(); f.plaid.transactionsSync.mockImplementation(never);
  f.handlers.record_plaid_sync_failure = never; f.handlers.unlock = never;
  const result = observed(syncPlaidItem(f.args));
  await vi.advanceTimersByTimeAsync(13_000);
  expect(await result).toMatchObject({ originalError: { code: "PROVIDER_TIMEOUT" }, recordingStatus: "failed", cleanupOutcome: { release: "unconfirmed" } });
  expect(f.operations.map((x) => x.name)).toEqual(["lease", "record_plaid_sync_failure", "unlock"]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([true, false])("cleanup records a confirmed conditional release outcome: released=%s", async (released) => {
  const f = fixture();
  f.plaid.transactionsSync.mockRejectedValueOnce(new DeadlineError("PROVIDER_TIMEOUT"));
  f.handlers.unlock = async () => ({ data: released ? [{ id: "item" }] : [], error: null, status: 200 });
  await expect(syncPlaidItem(f.args)).rejects.toMatchObject({
    originalError: { code: "PROVIDER_TIMEOUT" }, cleanupOutcome: { release: released ? "confirmed" : "rejected" },
  });
});
