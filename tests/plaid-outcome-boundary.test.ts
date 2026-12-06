/**
 * H1 regression: outcome-aware deadline linearization.
 * The clock is injected (performance.now is a manual value) independently of
 * the fake timer queue, so a deterministic ordering "result observed, then the
 * continuation runs after the clock boundary, before the timer callback" can be
 * reproduced without real-time races. `elapse()` advances both together, which
 * makes the timer win instead.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PlaidApi } from "plaid";
import { Deadline, DeadlineError, runBounded, withRouteDeadline, withItemDeadline, admitCommit,
  providerRequest, LIMITS } from "@/features/plaid/server/deadline";
import { persistPlaidAccounts } from "@/features/plaid/server/persitstPlaidAccounts";
import { persistSyncResult } from "@/features/plaid/server/db";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";

const admin = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/supabase/server-role", () => ({ createServerRoleClient: () => admin.client }));

let t = 0;
const jump = (ms: number) => { t += ms; };
async function elapse(ms: number) { t += ms; await vi.advanceTimersByTimeAsync(ms); }
/** Drain promise jobs (without touching any clock) until the task was invoked. */
async function until(condition: () => boolean) {
  for (let i = 0; i < 10_000 && !condition(); i++) await Promise.resolve();
  if (!condition()) throw new Error("condition not reached");
}
const never = () => new Promise<never>(() => {});
const observed = <T>(p: Promise<T>) => p.catch((e: unknown) => e);
beforeEach(() => {
  t = 1_000_000;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockImplementation(() => t);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const sqlRejection = { data: null, status: 400, error: { code: "P0001", message: "synthetic fence", details: null, hint: null } };
const rpcClient = (respond: () => Promise<unknown>) => {
  const calls: string[] = [];
  const client = { rpc: (name: string) => ({ retry: (enabled: boolean) => { expect(enabled).toBe(false); calls.push(name); return respond(); } }) };
  return { calls, supabase: client as unknown as SupabaseClient };
};
const accountArgs = (supabase: SupabaseClient) => ({ supabase, userId: "user", plaidItemUuid: "item", accounts: [],
  snapshotTime: new Date(0).toISOString(), leaseToken: "lease", expectedCursor: null });
const syncArgs = { userId: "user", itemUuid: "item", leaseToken: "lease", expectedCursor: null, cursor: "next", added: [], modified: [], removed: [] };

describe("runBounded settlement linearization", () => {
  it("H1 observe: a fulfilment observed before the timer survives a continuation after the clock boundary", async () => {
    const result = await runBounded(Deadline.after(1000), 100, "DATABASE_TIMEOUT", async () => { jump(150); return "confirmed"; }, undefined, { policy: "observe" });
    expect(result).toBe("confirmed");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("H1 authorize: the same late fulfilment of a read never authorizes continuation", async () => {
    await expect(runBounded(Deadline.after(1000), 100, "PROVIDER_TIMEOUT", async () => { jump(150); return "read"; }))
      .rejects.toMatchObject({ code: "PROVIDER_TIMEOUT" });
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["observe", "authorize"] as const)("H1 %s: a definitive rejection observed first is preserved", async (policy) => {
    const rejection = new Error("definitive rejection");
    await expect(runBounded(Deadline.after(1000), 100, "PROVIDER_TIMEOUT", async () => { jump(150); throw rejection; }, undefined, { policy }))
      .rejects.toBe(rejection);
  });
  it.each(["observe", "authorize"] as const)("H1 %s: when the timeout wins, a later success is never promoted", async (policy) => {
    let resolve!: (value: string) => void;
    let signal!: AbortSignal;
    const result = observed(runBounded(Deadline.after(1000), 100, "DATABASE_TIMEOUT", (s) => { signal = s; return new Promise<string>((r) => { resolve = r; }); }, undefined, { policy }));
    await until(() => resolve !== undefined);
    await elapse(100);
    resolve("late success");
    expect(await result).toMatchObject({ code: "DATABASE_TIMEOUT" });
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("H1 parent cancellation wins over a later child settlement and reaches the child signal", async () => {
    const external = new AbortController();
    let resolve!: (value: string) => void;
    let childSignal!: AbortSignal;
    const result = observed(runBounded(Deadline.after(1000), 1000, "SYNC_DEADLINE_EXCEEDED", () =>
      runBounded(Deadline.after(1000), 500, "DATABASE_TIMEOUT", (s) => { childSignal = s; return new Promise<string>((r) => { resolve = r; }); }, undefined, { policy: "observe" }),
    external.signal, { policy: "observe" }));
    await vi.advanceTimersByTimeAsync(0);
    const reason = new Error("parent cancelled"); external.abort(reason);
    resolve("late");
    expect(await result).toBe(reason);
    expect(childSignal.reason).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("H1 no new dispatch after the boundary even though the preceding outcome was preserved", async () => {
    const second = vi.fn(async () => "second");
    await expect(withRouteDeadline(false, () => withItemDeadline(false, async () => {
      const first = await providerRequest(async () => { jump(LIMITS.request + 1); return "observed"; }, LIMITS.request, "observe");
      expect(first).toBe("observed");
      jump(LIMITS.item);
      return providerRequest(second);
    }))).rejects.toBeInstanceOf(DeadlineError);
    expect(second).not.toHaveBeenCalled();
  });
});

describe("commits at the settlement/continuation boundary", () => {
  // A commit allotment is 4000ms for the first of two commits in an Item.
  it("H1 account commit: confirmed success observed at the boundary is success", async () => {
    const db = rpcClient(async () => { jump(4500); return { data: true, error: null, status: 200 }; });
    await expect(withRouteDeadline(false, () => withItemDeadline(true, () => persistPlaidAccounts(accountArgs(db.supabase))))).resolves.toBeUndefined();
    expect(db.calls).toEqual(["commit_plaid_accounts"]);
  });
  it("H1 account commit: confirmed SQL rejection at the boundary stays a confirmed rejection", async () => {
    const db = rpcClient(async () => { jump(4500); return sqlRejection; });
    await expect(withRouteDeadline(false, () => withItemDeadline(true, () => persistPlaidAccounts(accountArgs(db.supabase)))))
      .rejects.toThrow("Atomic Plaid account commit failed");
  });
  it("H1 account commit: confirmed fence rejection (false) at the boundary is preserved", async () => {
    const db = rpcClient(async () => { jump(4500); return { data: false, error: null, status: 200 }; });
    await expect(withRouteDeadline(false, () => withItemDeadline(true, () => persistPlaidAccounts(accountArgs(db.supabase)))))
      .rejects.toMatchObject({ name: "AccountFencingRejectedError" });
  });
  it("H1 transaction commit: confirmed success observed at the boundary is success", async () => {
    admin.client = rpcClient(async () => { jump(8500); return { data: null, error: null, status: 204 }; }).supabase;
    await expect(withRouteDeadline(false, () => withItemDeadline(false, () => persistSyncResult(syncArgs)))).resolves.toMatchObject({ success: true });
  });
  it("H1 transaction commit: confirmed SQL rejection at the boundary stays a confirmed rejection", async () => {
    admin.client = rpcClient(async () => { jump(8500); return sqlRejection; }).supabase;
    await expect(withRouteDeadline(false, () => withItemDeadline(false, () => persistSyncResult(syncArgs)))).rejects.toThrow("Atomic Plaid sync commit failed");
  });
  it.each([
    { name: "account", run: (supabase: SupabaseClient): Promise<unknown> => persistPlaidAccounts(accountArgs(supabase)), unknown: "AccountCommitUnconfirmedError" },
    { name: "transaction", run: (supabase: SupabaseClient): Promise<unknown> => { admin.client = supabase; return persistSyncResult(syncArgs); }, unknown: "SyncCommitUnconfirmedError" },
  ])("H1 $name commit: timeout before observation is unconfirmed; a late success is never promoted", async ({ run, unknown }) => {
    let resolve!: (value: unknown) => void;
    const db = rpcClient(() => new Promise((r) => { resolve = r; }));
    const result = observed(withRouteDeadline(false, () => withItemDeadline(false, () => run(db.supabase))));
    await until(() => resolve !== undefined);
    await elapse(LIMITS.commit);
    resolve({ data: true, error: null, status: 200 });
    expect(await result).toMatchObject({ name: unknown });
    expect(db.calls).toHaveLength(1);
  });
  it("H1 route root: a classified handler response observed before the root timer is not replaced", async () => {
    const response = await withRouteDeadline(false, async () => {
      const commit = admitCommit();
      const outcome = await commit(async () => { jump(LIMITS.route + 1); return "committed"; });
      return new Response(outcome);
    });
    expect(await response.text()).toBe("committed");
  });
});

// Worker fixture with PostgREST array representations.
function workerFixture() {
  const operations: Array<{ name: string; payload?: Record<string, unknown> }> = [];
  const handlers: Record<string, (payload?: Record<string, unknown>) => Promise<unknown>> = {
    lease: async (payload) => ({ data: [{ id: "item", user_id: "user", sync_lock_token: payload?.sync_lock_token, transactions_cursor: "original",
      status: "error", last_sync_error: "ITEM_LOGIN_REQUIRED", plaid_item_id: "provider-item" }], error: null, status: 200 }),
    unlock: async () => ({ data: [{ id: "item" }], error: null, status: 200 }),
    commit_plaid_accounts: async () => ({ data: true, error: null, status: 200 }),
    commit_plaid_sync: async () => ({ data: null, error: null, status: 204 }),
    record_plaid_sync_failure: async () => ({ data: true, error: null, status: 200 }),
  };
  const dispatch = (name: string, payload?: Record<string, unknown>) => { operations.push({ name, payload }); return handlers[name](payload); };
  function chain(name: string, payload?: Record<string, unknown>) {
    const builder = {
      update: (value: Record<string, unknown>) => { name = value.sync_lock_token === null ? "unlock" : "lease"; payload = value; return builder; },
      eq: () => builder, neq: () => builder, or: () => builder, select: () => builder, retry: () => builder,
      then: (resolve: (value: unknown) => unknown, reject: (e: unknown) => unknown) => dispatch(name, payload).then(resolve, reject),
    };
    return builder;
  }
  const supabase = { from: () => chain("lease"), rpc: chain } as unknown as SupabaseClient;
  admin.client = supabase;
  const plaid = {
    transactionsSync: vi.fn(async (): Promise<unknown> => ({ data: { added: [], modified: [], removed: [], next_cursor: "next", has_more: false } })),
    accountsGet: vi.fn(async (): Promise<unknown> => ({ data: { accounts: [] } })),
    itemGet: vi.fn(async (): Promise<unknown> => ({ data: { item: { item_id: "provider-item", error: null } } })),
  };
  const args = { supabase, plaidClient: plaid as unknown as PlaidApi, userId: "user", plaidItemUuid: "item", accessToken: "synthetic-token", refreshAccount: true };
  return { operations, handlers, plaid, args };
}
const loginError = () => Object.assign(new Error("synthetic"), { isAxiosError: true, response: { status: 400, data: { error_code: "ITEM_LOGIN_REQUIRED" } } });

describe("worker classification at the boundary", () => {
  it("H1 confirmed ITEM_LOGIN_REQUIRED in a recovery status read observed at the boundary is recorded as login-required", async () => {
    const f = workerFixture();
    f.plaid.itemGet.mockImplementation(async () => { jump(LIMITS.request + 1); return { data: { item: { item_id: "provider-item", error: { error_code: "ITEM_LOGIN_REQUIRED" } } } }; });
    expect(await syncPlaidItem(f.args)).toEqual({ status: "login_required" });
    const record = f.operations.find((x) => x.name === "record_plaid_sync_failure");
    expect(record?.payload).toMatchObject({ p_error_code: "ITEM_LOGIN_REQUIRED", p_requires_update: true, p_lease_token: f.operations[0].payload?.sync_lock_token });
    expect(f.plaid.transactionsSync).not.toHaveBeenCalled();
  });
  it("H1 a provider ITEM_LOGIN_REQUIRED rejection observed at the boundary is not replaced by a timeout", async () => {
    const f = workerFixture();
    f.handlers.lease = async (payload) => ({ data: [{ id: "item", user_id: "user", sync_lock_token: payload?.sync_lock_token, transactions_cursor: "original",
      status: "active", last_sync_error: null, plaid_item_id: "provider-item" }], error: null, status: 200 });
    f.plaid.transactionsSync.mockImplementation(async () => { jump(LIMITS.request + 1); throw loginError(); });
    await expect(syncPlaidItem(f.args)).rejects.toMatchObject({ recordingStatus: "recorded" });
    expect(f.operations.find((x) => x.name === "record_plaid_sync_failure")?.payload).toMatchObject({ p_error_code: "ITEM_LOGIN_REQUIRED", p_requires_update: true });
  });
  it("H1 a successful read observed after its own deadline does not authorize a commit", async () => {
    const f = workerFixture();
    f.handlers.lease = async (payload) => ({ data: [{ id: "item", user_id: "user", sync_lock_token: payload?.sync_lock_token, transactions_cursor: "original",
      status: "active", last_sync_error: null, plaid_item_id: "provider-item" }], error: null, status: 200 });
    f.plaid.transactionsSync.mockImplementation(async () => { jump(LIMITS.request + 1); return { data: { added: [], modified: [], removed: [], next_cursor: "n", has_more: false } }; });
    await expect(syncPlaidItem(f.args)).rejects.toMatchObject({ originalError: { code: "PROVIDER_TIMEOUT" } });
    expect(f.operations.some((x) => x.name.startsWith("commit"))).toBe(false);
  });
  it("H1 a late successful read after the timer is discarded and dispatches nothing new", async () => {
    const f = workerFixture();
    f.handlers.lease = async (payload) => ({ data: [{ id: "item", user_id: "user", sync_lock_token: payload?.sync_lock_token, transactions_cursor: "original",
      status: "active", last_sync_error: null, plaid_item_id: "provider-item" }], error: null, status: 200 });
    let resolve!: (value: unknown) => void;
    f.plaid.transactionsSync.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const result = observed(syncPlaidItem(f.args));
    await until(() => resolve !== undefined);
    await elapse(LIMITS.request);
    resolve({ data: { added: [], modified: [], removed: [], next_cursor: "n", has_more: false } });
    expect(await result).toMatchObject({ originalError: { code: "PROVIDER_TIMEOUT" } });
    await elapse(60_000);
    expect(f.plaid.transactionsSync).toHaveBeenCalledOnce();
    expect(f.operations.some((x) => x.name.startsWith("commit"))).toBe(false);
  });
  it("H1 confirmed account partial success survives a boundary continuation and a later provider expiry", async () => {
    const f = workerFixture();
    f.handlers.lease = async (payload) => ({ data: [{ id: "item", user_id: "user", sync_lock_token: payload?.sync_lock_token, transactions_cursor: "original",
      status: "active", last_sync_error: null, plaid_item_id: "provider-item" }], error: null, status: 200 });
    f.handlers.commit_plaid_accounts = async () => { jump(4500); return { data: true, error: null, status: 200 }; };
    f.plaid.transactionsSync.mockImplementation(never);
    const result = observed(syncPlaidItem({ ...f.args, refreshAccountsFirst: true }));
    await until(() => f.plaid.transactionsSync.mock.calls.length === 1);
    await elapse(LIMITS.request);
    expect(await result).toMatchObject({ accountRefreshStatus: "succeeded", originalError: { code: "PROVIDER_TIMEOUT" } });
    expect(f.operations.map((x) => x.name)).toEqual(["lease", "commit_plaid_accounts", "record_plaid_sync_failure", "unlock"]);
  });
  it("H1 an unknown commit outcome is never overwritten by failure recording or replayed", async () => {
    const f = workerFixture();
    f.handlers.lease = async (payload) => ({ data: [{ id: "item", user_id: "user", sync_lock_token: payload?.sync_lock_token, transactions_cursor: "original",
      status: "active", last_sync_error: null, plaid_item_id: "provider-item" }], error: null, status: 200 });
    let resolve!: (value: unknown) => void;
    f.handlers.commit_plaid_sync = () => new Promise((r) => { resolve = r; });
    const result = observed(syncPlaidItem(f.args));
    await until(() => resolve !== undefined);
    await elapse(LIMITS.commit);
    resolve({ data: null, error: null, status: 204 });
    expect(await result).toMatchObject({ originalError: { name: "SyncCommitUnconfirmedError" }, recordingStatus: "failed" });
    expect(f.operations.filter((x) => x.name === "commit_plaid_sync")).toHaveLength(1);
    expect(f.operations.some((x) => x.name === "record_plaid_sync_failure")).toBe(false);
  });
  it("M4/D16 a malformed acquisition acknowledgement keeps the attempted token and only cleans up by that token", async () => {
    const f = workerFixture();
    f.handlers.lease = async () => ({ data: null, error: null, status: 200 });
    await expect(syncPlaidItem(f.args)).rejects.toMatchObject({ name: "LeaseAcquisitionUnconfirmedError" });
    expect(f.operations.map((x) => x.name)).toEqual(["lease", "unlock"]);
    expect(f.operations[1].payload).toEqual({ sync_lock_token: null, sync_lock_expires_at: null });
    expect(f.plaid.transactionsSync).not.toHaveBeenCalled();
  });
});
