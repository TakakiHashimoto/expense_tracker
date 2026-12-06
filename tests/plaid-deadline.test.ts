import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Deadline, DeadlineError, runBounded, withRouteDeadline, withItemDeadline, providerRequest,
  preparation, admitCommit, cleanup, canStartItem, deadlineFetch, LIMITS } from "@/features/plaid/server/deadline";

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const never = () => new Promise<never>(() => {});
const observed = <T>(promise: Promise<T>) => promise.catch((error: unknown) => error);

it("D01/D02 uses monotonic absolute children and reserves, independent of wall time", () => {
  const parent = Deadline.after(1000);
  vi.setSystemTime(new Date("1900-01-01"));
  expect(parent.remaining()).toBe(1000);
  expect(parent.child(2000).end).toBe(parent.end);
  expect(parent.child(900, 200).end).toBe(parent.end - 200);
  vi.advanceTimersByTime(100);
  expect(parent.remaining()).toBe(900);
  expect(parent.child(50).remaining()).toBe(50);
});
it("D03 rejects expired and already-aborted operations before dispatch", async () => {
  const task = vi.fn(never);
  await expect(runBounded(Deadline.after(0), 20, "PROVIDER_TIMEOUT", task)).rejects.toMatchObject({ code: "SYNC_DEADLINE_EXCEEDED" });
  const reason = new Error("external cancellation");
  await expect(runBounded(Deadline.after(100), 20, "PROVIDER_TIMEOUT", task, AbortSignal.abort(reason))).rejects.toBe(reason);
  expect(task).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it.each([
  { parent: 100, cap: 30, code: "PROVIDER_TIMEOUT" },
  { parent: 30, cap: 100, code: "SYNC_DEADLINE_EXCEEDED" },
  { parent: 30, cap: 30, code: "SYNC_DEADLINE_EXCEEDED" },
])("D04/D05 classifies cap=$cap parent=$parent with deterministic precedence", async ({ parent, cap, code }) => {
  let signal!: AbortSignal;
  let timeout = 0;
  const result = observed(runBounded(Deadline.after(parent), cap, "PROVIDER_TIMEOUT", (s, t) => { signal = s; timeout = t; return never(); }));
  await vi.advanceTimersByTimeAsync(Math.min(parent, cap));
  expect(await result).toMatchObject({ code });
  expect(signal.aborted).toBe(true);
  expect(signal.reason).toMatchObject({ code });
  expect(timeout).toBe(Math.min(parent, cap));
  expect(vi.getTimerCount()).toBe(0);
});
it("D06/D08 disposes timers and external listeners after successful completion", async () => {
  const external = new AbortController();
  const add = vi.spyOn(external.signal, "addEventListener");
  const remove = vi.spyOn(external.signal, "removeEventListener");
  expect(await runBounded(Deadline.after(500), 100, "PROVIDER_TIMEOUT", async (signal) => {
    expect(signal.aborted).toBe(false); return 42;
  }, external.signal)).toBe(42);
  expect(vi.getTimerCount()).toBe(0);
  expect(add).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0][1]);
});
it("D05/D06 external abort preserves its reason and observes late task rejection", async () => {
  let reject!: (e: unknown) => void;
  const external = new AbortController();
  const result = observed(runBounded(Deadline.after(100), 50, "PROVIDER_TIMEOUT", () => new Promise((_, r) => { reject = r; }), external.signal));
  await vi.advanceTimersByTimeAsync(0);
  const reason = new Error("cancelled by caller"); external.abort(reason);
  expect(await result).toBe(reason);
  reject(new Error("late SDK rejection"));
  await vi.advanceTimersByTimeAsync(200);
  expect(vi.getTimerCount()).toBe(0);
});
it("D07 concurrent independent requests cannot cancel one another", async () => {
  const first = observed(withRouteDeadline(false, () => providerRequest(never, 100)));
  const second = withRouteDeadline(false, () => providerRequest(() => new Promise((resolve) => setTimeout(() => resolve("second"), 150)), 200));
  await vi.advanceTimersByTimeAsync(100);
  expect(await first).toMatchObject({ code: "PROVIDER_TIMEOUT" });
  await vi.advanceTimersByTimeAsync(50);
  expect(await second).toBe("second");
  expect(vi.getTimerCount()).toBe(0);
});
it("D09/D10/D11 cumulative provider time does not reset between successful requests", async () => {
  const calls: number[] = [];
  const result = observed(withItemDeadline(false, async () => {
    for (let i = 0; i < 30; i++) {
      await providerRequest(() => new Promise((resolve) => {
        calls.push(i); setTimeout(() => resolve(i), 1000);
      }));
    }
  }));
  await vi.advanceTimersByTimeAsync(25_000);
  expect(await result).toMatchObject({ code: "SYNC_DEADLINE_EXCEEDED" });
  expect(calls).toHaveLength(25);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(calls).toHaveLength(25);
  expect(vi.getTimerCount()).toBe(0);
});
it("D17 admits no commit without the complete commit and cleanup reserve", async () => {
  const write = vi.fn(async () => true);
  // Item scope: commit + cleanup reserves (route-level scopes own no cleanup).
  await expect(withRouteDeadline(false, () => withItemDeadline(false, async () => {
    const commit = admitCommit(); return commit(write);
  }), Deadline.after(11_000))).rejects.toMatchObject({ code: "SYNC_DEADLINE_EXCEEDED" });
  expect(write).not.toHaveBeenCalled();
});
it("D17 rejects a delayed dispatch even after an earlier successful admission", async () => {
  const write = vi.fn(async () => true);
  await expect(withRouteDeadline(false, () => withItemDeadline(false, async () => {
    const commit = admitCommit();
    vi.advanceTimersByTime(1000);
    return commit(write);
  }), Deadline.after(12_000))).rejects.toMatchObject({ code: "SYNC_DEADLINE_EXCEEDED" });
  expect(write).not.toHaveBeenCalled();
});
it("D25/D26/D27/D28 a hung failure record leaves an independent unlock half", async () => {
  const unlock = vi.fn(never);
  const result = observed(withItemDeadline(false, async () => {
    await observed(providerRequest(never, 100));
    await observed(cleanup("record", never));
    return cleanup("unlock", unlock);
  }));
  await vi.advanceTimersByTimeAsync(1600);
  expect(unlock).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1500);
  expect(await result).toBeInstanceOf(DeadlineError);
  expect(vi.getTimerCount()).toBe(0);
});
it("D31 bounds an Auth-style operation even while its SDK is sleeping", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not start"));
  let lateDispatch = false;
  const result = observed(withRouteDeadline(false, () => preparation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    await deadlineFetch("https://supabase.invalid/auth/v1/user");
    lateDispatch = true;
  })));
  await vi.advanceTimersByTimeAsync(4000);
  expect(await result).toBeInstanceOf(DeadlineError);
  await vi.advanceTimersByTimeAsync(6000);
  expect(network).not.toHaveBeenCalled();
  expect(lateDispatch).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
it("D34 route admission stops new Items when reserves no longer fit", async () => {
  await withRouteDeadline(false, async () => {
    expect(canStartItem()).toBe(true);
    vi.advanceTimersByTime(LIMITS.route - 15_000);
    expect(canStartItem()).toBe(false);
  });
});
it.each(["ERR_CANCELED", "ERR_BAD_RESPONSE", "ENOTFOUND", "ERR_TLS_CERT_ALTNAME_INVALID"])("transport code %s is not relabeled as a timeout or login requirement", async (code) => {
  const error = Object.assign(new Error("synthetic"), { isAxiosError: true, code });
  await expect(providerRequest(() => Promise.reject(error))).rejects.toBe(error);
});
it.each(["ETIMEDOUT", "ECONNABORTED"])("Axios transport timeout %s has a stable timeout classification", async (code) => {
  await expect(providerRequest(() => Promise.reject({ isAxiosError: true, code }))).rejects.toMatchObject({ code: "PROVIDER_TIMEOUT" });
});

it("D31 installed Auth refresh backoff cannot extend our wait or dispatch after expiry", async () => {
  const { createClient } = await import("@supabase/supabase-js");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response('{"message":"synthetic unavailable"}', { status: 503, headers: { "content-type": "application/json", "retry-after": "86400" } }));
  const stored = JSON.stringify({ access_token: "synthetic-access", refresh_token: "synthetic-refresh", token_type: "bearer", expires_at: Math.floor(Date.now() / 1000) - 100, user: { id: "synthetic-user" } });
  const remove = vi.fn();
  const result = observed(withRouteDeadline(false, () => preparation(async () => {
    const client = createClient("https://supabase.invalid", "synthetic-key", {
      global: { fetch: deadlineFetch },
      auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: true, storageKey: "synthetic-auth",
        storage: { getItem: () => stored, setItem: vi.fn(), removeItem: remove } },
    });
    return client.auth.getUser();
  })));
  await vi.advanceTimersByTimeAsync(4000);
  expect(await result).toBeInstanceOf(DeadlineError);
  const count = network.mock.calls.length;
  expect(count).toBeGreaterThan(1);
  // Auth's installed refresh sleep has no AbortSignal. Its residual backoff is
  // observed, never awaited by the route, and cannot start another HTTP call.
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(network).toHaveBeenCalledTimes(count);
  expect(vi.getTimerCount()).toBe(0);
  expect(remove).not.toHaveBeenCalled();
  expect(JSON.stringify(log.mock.calls)).not.toContain("synthetic-refresh");
});

it("D02/D05 nested operations inherit the parent deadline and cancellation signal", async () => {
  const external = new AbortController();
  let childSignal!: AbortSignal;
  const result = observed(runBounded(Deadline.after(100), 100, "SYNC_DEADLINE_EXCEEDED", () =>
    runBounded(Deadline.after(500), 500, "PROVIDER_TIMEOUT", (signal, timeout) => {
      childSignal = signal; expect(timeout).toBeLessThanOrEqual(100); return never();
    }), external.signal));
  await vi.advanceTimersByTimeAsync(0);
  const reason = new Error("parent canceled"); external.abort(reason);
  expect(await result).toBe(reason); expect(childSignal.reason).toBe(reason);
  expect(vi.getTimerCount()).toBe(0);
});
