/** M3 regression: reserve ownership and exact budget arithmetic (ms).
 * performance.now() is a manual clock; `timeout` handed to provider and key
 * requests is the operation's exact remaining time. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PlaidApi } from "plaid";
import { Deadline, DeadlineError, withRouteDeadline, withItemDeadline, providerRequest, verificationRequest,
  preparation, admitCommit, admitExchange, canStartItem, cleanup, LIMITS } from "@/features/plaid/server/deadline";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";

const admin = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/supabase/server-role", () => ({ createServerRoleClient: () => admin.client }));

let t = 0;
const jump = (ms: number) => { t += ms; };
async function elapse(ms: number) { t += ms; await vi.advanceTimersByTimeAsync(ms); }
async function until(condition: () => boolean) {
  for (let i = 0; i < 10_000 && !condition(); i++) await Promise.resolve();
  if (!condition()) throw new Error("condition not reached");
}
const never = () => new Promise<never>(() => {});
const observed = <T>(p: Promise<T>) => p.catch((e: unknown) => e);
const timeoutOf = () => providerRequest(async ({ timeout }) => timeout);
beforeEach(() => {
  t = 1_000_000;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockImplementation(() => t);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("M3 normal Item: provider window, cumulative meter and exhaustion are exact", async () => {
  await withRouteDeadline(false, () => withItemDeadline(false, async () => {
    // Item 40000; provider window ends 40000-8000-3000 = 29000; meter 25000; cap 10000.
    expect(await timeoutOf()).toBe(10_000);
    await providerRequest(async () => { jump(9_000); });
    await providerRequest(async () => { jump(9_000); });
    expect(await timeoutOf()).toBe(7_000);
    await providerRequest(async () => { jump(7_000 - 1); });
    expect(await timeoutOf()).toBe(1);
    // Only time inside provider phases is charged; a hung request drains the last 1 ms.
    let started = false;
    const last = observed(providerRequest(() => { started = true; return never(); }));
    await until(() => started);
    await elapse(1);
    expect(await last).toMatchObject({ code: "SYNC_DEADLINE_EXCEEDED" });
    const task = vi.fn(async () => "never");
    await expect(providerRequest(task)).rejects.toBeInstanceOf(DeadlineError);
    expect(task).not.toHaveBeenCalled();
  }));
});

it("M3 webhook: 2000 prep + 2500 provider + 2000 commit + 1000 cleanup + 500 response margin = 8000, margin charged once", async () => {
  const events: Array<[string, number]> = [];
  const start = t;
  const response = await withRouteDeadline(true, async () => {
    // Shared preparation: verification with a NESTED key request (no double charge).
    await preparation(async () => {
      jump(500);
      events.push(["key-timeout", await verificationRequest(async ({ timeout }) => { jump(700); return timeout; })]);
      jump(300);
    });
    return withItemDeadline(true, async () => {
      // Webhook Item shares the route meter: 2000 - 1500 = 500 remains for the lease.
      events.push(["lease-prep-timeout", await verificationRequest(async ({ timeout }) => timeout)]);
      jump(500); // remaining preparation consumed outside a phase (route work)
      // At t=2000 the full provider ceiling is still available (old: 2000).
      events.push(["provider-timeout", await timeoutOf()]);
      await providerRequest(async () => { jump(2_500 - 1); });
      jump(1);
      // t=4500: remaining 3000 == commit 2000 + cleanup 1000 -> admitted (old: refused).
      const first = admitCommit();
      await first(async () => { jump(400); });
      // Unused share carried: 2000 - 400 = 1600 for the second commit.
      const second = admitCommit();
      let started = false;
      const pending = observed(second(() => { started = true; return never(); }));
      await until(() => started);
      await elapse(1_600 - 1);
      events.push(["second-commit-open", t - start]);
      await elapse(1);
      expect(await pending).toMatchObject({ name: "DeadlineError" });
      events.push(["second-commit-expired", t - start]);
      // Cleanup: record half 500, unlock until the Item end 7500 (old: 7000).
      const record = observed(cleanup("record", never));
      await elapse(500);
      expect(await record).toBeInstanceOf(DeadlineError);
      const unlock = observed(cleanup("unlock", never));
      await elapse(500);
      expect(await unlock).toBeInstanceOf(DeadlineError);
      events.push(["cleanup-end", t - start]);
      // Response constructed inside the root's 500ms response margin.
      jump(400);
      return new Response("classified");
    });
  }, Deadline.after(LIMITS.webhook.route));
  expect(await response.text()).toBe("classified");
  expect(events).toEqual([
    ["key-timeout", 1500], ["lease-prep-timeout", 500], ["provider-timeout", 2500],
    ["second-commit-open", 6499], ["second-commit-expired", 6500], ["cleanup-end", 7500],
  ]);
});

it("M3 overlapping sibling phases share one absolute meter end and are charged the union of their busy time", async () => {
  await withRouteDeadline(false, () => withItemDeadline(false, async () => {
    // Drain the 25000 ms provider meter to 3000 sequentially.
    await providerRequest(async () => { jump(9_999); });
    await providerRequest(async () => { jump(9_999); });
    await providerRequest(async () => { jump(2_002); });
    expect(await timeoutOf()).toBe(3_000);
    let releaseA!: () => void;
    let timeoutA = 0;
    const a = providerRequest(({ timeout }) => { timeoutA = timeout; return new Promise<void>((resolve) => { releaseA = resolve; }); });
    await until(() => releaseA !== undefined);
    jump(1_000);
    // B starts 1000 later: meter end is shared (old snapshot: 3000, beyond the meter).
    let timeoutB = 0;
    await providerRequest(async ({ timeout }) => { timeoutB = timeout; jump(1_000); });
    releaseA(); await a;
    expect([timeoutA, timeoutB]).toEqual([3_000, 2_000]);
    // Busy union = 2000 -> 1000 left (old overwrite: 2000 left, under-accounted).
    expect(await timeoutOf()).toBe(1_000);
  }));
});

it("M3 normal route preparation and per-Item preparation are independent, documented budgets", async () => {
  await withRouteDeadline(false, async () => {
    await preparation(async () => { jump(3_900); });
    const stillRoute = vi.fn(async () => "lookup");
    expect(await preparation(stillRoute)).toBe("lookup");
    await withItemDeadline(false, async () => {
      // The Item's lease preparation has its own 4000 ms.
      let started = false;
      const lease = observed(preparation(() => { started = true; return never(); }));
      await until(() => started);
      await elapse(3_999);
      await elapse(1);
      expect(await lease).toMatchObject({ code: "SYNC_DEADLINE_EXCEEDED" });
    });
    // Route preparation stays cumulative across Items (sync-all secret lookups):
    // the Item's 4000 ms did not refill or drain the route meter (100 left).
    expect(canStartItem()).toBe(true);
    let started = false;
    const drain = observed(preparation(() => { started = true; return never(); }));
    await until(() => started);
    await elapse(100);
    expect(await drain).toBeInstanceOf(DeadlineError);
    expect(canStartItem()).toBe(false);
  });
});

it("M3 exchange admission agrees with its provider and initialization reserves at the exact boundary", async () => {
  const seen: number[] = [];
  // Root 33500 -> work 33000 = exchange 15000 + accounts 10000 + init 8000 (no cleanup, margin owned by root).
  await withRouteDeadline(false, async () => {
    admitExchange();
    seen.push(await providerRequest(async ({ timeout }) => { jump(LIMITS.exchange - 1); return timeout; }, LIMITS.exchange, "observe"));
    seen.push(await providerRequest(async ({ timeout }) => { jump(LIMITS.request - 1); return timeout; }));
    const commit = admitCommit();
    await commit(async () => { jump(10); });
  }, Deadline.after(33_500));
  expect(seen).toEqual([15_000, 10_000]);
  await expect(withRouteDeadline(false, async () => { admitExchange(); }, Deadline.after(33_499))).rejects.toBeInstanceOf(DeadlineError);
});

it("M3 commit admission: the exact reserve is admitted; one millisecond less is refused before invocation", async () => {
  const write = vi.fn(async () => "ok");
  await withRouteDeadline(false, () => withItemDeadline(false, async () => {
    jump(40_000 - 11_000);
    expect(await admitCommit()(write)).toBe("ok");
  }));
  write.mockClear();
  await expect(withRouteDeadline(false, () => withItemDeadline(false, async () => {
    jump(40_000 - 11_000 + 1);
    return admitCommit()(write);
  }))).rejects.toMatchObject({ name: "CommitAdmissionError" });
  expect(write).not.toHaveBeenCalled();
});

it("M3 accounts-first keeps ordering, separate commits and carries the unused account share to the transaction commit", async () => {
  const operations: string[] = [];
  const handlers: Record<string, (payload?: Record<string, unknown>) => Promise<unknown>> = {
    lease: async (payload) => ({ data: [{ id: "item", user_id: "user", sync_lock_token: payload?.sync_lock_token, transactions_cursor: null,
      status: "active", last_sync_error: null, plaid_item_id: "p" }], error: null, status: 200 }),
    unlock: async () => ({ data: [{ id: "item" }], error: null, status: 200 }),
    commit_plaid_accounts: async () => { jump(600); return { data: true, error: null, status: 200 }; },
    commit_plaid_sync: never,
    record_plaid_sync_failure: async () => ({ data: true, error: null, status: 200 }),
  };
  function chain(name: string, payload?: Record<string, unknown>) {
    const builder = {
      update: (value: Record<string, unknown>) => { name = value.sync_lock_token === null ? "unlock" : "lease"; payload = value; return builder; },
      eq: () => builder, neq: () => builder, or: () => builder, select: () => builder, retry: () => builder,
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => { operations.push(name); return handlers[name](payload).then(resolve, reject); },
    };
    return builder;
  }
  const supabase = { from: () => chain("lease"), rpc: chain } as unknown as SupabaseClient;
  admin.client = supabase;
  const plaid = {
    accountsGet: vi.fn(async () => { operations.push("accountsGet"); return { data: { accounts: [] } }; }),
    transactionsSync: vi.fn(async () => { operations.push("transactionsSync"); return { data: { added: [], modified: [], removed: [], next_cursor: "n", has_more: false } }; }),
  };
  const result = observed(syncPlaidItem({ supabase, plaidClient: plaid as unknown as PlaidApi, userId: "user", plaidItemUuid: "item",
    accessToken: "synthetic", refreshAccount: true, refreshAccountsFirst: true }));
  await until(() => operations.includes("commit_plaid_sync"));
  await elapse(7_400 - 1);
  expect(operations.at(-1)).toBe("commit_plaid_sync");
  await elapse(1);
  expect(await result).toMatchObject({ accountRefreshStatus: "succeeded", originalError: { name: "SyncCommitUnconfirmedError" } });
  expect(operations).toEqual(["lease", "accountsGet", "commit_plaid_accounts", "transactionsSync", "commit_plaid_sync", "unlock"]);
});
