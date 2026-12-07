/** H1 route-level regression: exchange, initialization commit, route root and
 * sync-all partial results at the settlement/continuation boundary. The clock
 * is a manual performance.now(); fake timers fire only when advanced. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { SyncFailureError } from "@/features/plaid/server/syncFailureError";
import { DeadlineError, LIMITS } from "@/features/plaid/server/deadline";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(), createServerRoleClient: vi.fn(), grabUser: vi.fn(),
  itemPublicTokenExchange: vi.fn(), accountsGet: vi.fn(), syncPlaidItem: vi.fn(), rpc: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.createClient }));
vi.mock("@/lib/supabase/server-role", () => ({ createServerRoleClient: mocks.createServerRoleClient }));
vi.mock("@/lib/getUser", () => ({ grabUser: mocks.grabUser }));
vi.mock("@/features/plaid/server/syncPlaidItem", () => ({ syncPlaidItem: mocks.syncPlaidItem }));
vi.mock("plaid", () => ({
  Configuration: class {},
  PlaidApi: class { itemPublicTokenExchange = mocks.itemPublicTokenExchange; accountsGet = mocks.accountsGet; },
  CountryCode: { Ca: "CA" }, Products: { Transactions: "transactions" }, PlaidEnvironments: { sandbox: "https://plaid.invalid" },
}));
import { POST as exchange } from "@/app/api/plaid/exchange/route";
import { POST as sync } from "@/app/api/plaid/sync-transactions/route";
import { POST as syncAll } from "@/app/api/plaid/sync-all/route";

let t = 0;
const jump = (ms: number) => { t += ms; };
async function until(condition: () => boolean) {
  for (let i = 0; i < 10_000 && !condition(); i++) await Promise.resolve();
  if (!condition()) throw new Error("condition not reached");
}
const ITEM = "00000000-0000-4000-8000-0000000000a1";
const CREATED = "00000000-0000-4000-8000-000000000001";
const invalidPublicToken = () => Object.assign(new Error("synthetic"), { isAxiosError: true, response: { status: 400, data: { error_code: "INVALID_PUBLIC_TOKEN" } } });
function database(items: Array<{ id: string }> = [{ id: ITEM }]) {
  return {
    rpc: mocks.rpc,
    // F2.4.3/F2.4.5: only sync-transactions and sync-all read this, through
    // requireApiUser, which requires a UUID user id (exchange uses grabUser).
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: "00000000-0000-4000-8000-0000000000b1" } }, error: null })) },
    from: vi.fn((table: string) => {
      const chain = {
        select: () => chain, eq: () => chain, retry: () => chain,
        single: async () => ({ data: table === "plaid_item_secrets" ? { access_token: "synthetic-access" } : { id: ITEM }, error: null, status: 200 }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: items, error: null, status: 200 }).then(resolve),
      };
      return chain;
    }),
  };
}
const post = (body: unknown) => new NextRequest("https://bankos.example/api/plaid/fixture", {
  method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
});
beforeEach(() => {
  t = 1_000_000;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockImplementation(() => t);
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.createClient.mockImplementation(async () => database());
  mocks.createServerRoleClient.mockImplementation(() => database());
  mocks.grabUser.mockResolvedValue({ id: "user" });
  mocks.itemPublicTokenExchange.mockResolvedValue({ data: { access_token: "synthetic-access", item_id: "provider-item" } });
  mocks.accountsGet.mockResolvedValue({ data: { accounts: [] } });
  mocks.rpc.mockReturnValue({ retry: vi.fn(async () => ({ data: { status: "created", item_id: CREATED }, error: null, status: 200 })) });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("H1 public-token exchange: success observed at the boundary is used, never discarded as unconfirmed", async () => {
  mocks.itemPublicTokenExchange.mockImplementation(async () => { jump(LIMITS.exchange + 1); return { data: { access_token: "synthetic-access", item_id: "provider-item" } }; });
  const response = await exchange(post({ public_token: "synthetic-public" }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ plaid_item_uuid: CREATED });
  expect(mocks.itemPublicTokenExchange).toHaveBeenCalledOnce();
});
it("H1 public-token exchange: a confirmed rejection observed at the boundary stays a confirmed rejection", async () => {
  mocks.itemPublicTokenExchange.mockImplementation(async () => { jump(LIMITS.exchange + 1); throw invalidPublicToken(); });
  const response = await exchange(post({ public_token: "synthetic-public" }));
  expect(response.status).toBe(500);
  expect(await response.json()).not.toHaveProperty("code", "CONNECTION_OUTCOME_UNCONFIRMED");
  expect(mocks.rpc).not.toHaveBeenCalled();
});
it("H1 public-token exchange: timeout before observation is unconfirmed and never replayed", async () => {
  let resolve!: (value: unknown) => void;
  mocks.itemPublicTokenExchange.mockImplementation(() => new Promise((r) => { resolve = r; }));
  const pending = exchange(post({ public_token: "synthetic-public" }));
  await until(() => resolve !== undefined);
  jump(LIMITS.exchange); await vi.advanceTimersByTimeAsync(LIMITS.exchange);
  resolve({ data: { access_token: "late", item_id: "late" } });
  const response = await pending;
  expect(response.status).toBe(503);
  expect(await response.json()).toHaveProperty("code", "CONNECTION_OUTCOME_UNCONFIRMED");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.itemPublicTokenExchange).toHaveBeenCalledOnce();
  expect(mocks.rpc).not.toHaveBeenCalled();
});
it("H1 initialization commit: confirmed creation observed at the boundary returns the created Item", async () => {
  mocks.rpc.mockReturnValue({ retry: vi.fn(async () => { jump(LIMITS.commit + 1); return { data: { status: "created", item_id: CREATED }, error: null, status: 200 }; }) });
  const response = await exchange(post({ public_token: "synthetic-public" }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ plaid_item_uuid: CREATED });
});
it("H1 initialization commit: confirmed SQL rejection observed at the boundary is a confirmed failure", async () => {
  mocks.rpc.mockReturnValue({ retry: vi.fn(async () => { jump(LIMITS.commit + 1); return { data: null, error: { code: "23505", message: "synthetic", details: null, hint: null }, status: 409 }; }) });
  const response = await exchange(post({ public_token: "synthetic-public" }));
  expect(response.status).toBe(500);
  expect(await response.json()).not.toHaveProperty("code", "CONNECTION_OUTCOME_UNCONFIRMED");
});
it("H1 route root: a classified handler response observed after the root clock boundary is not replaced", async () => {
  mocks.syncPlaidItem.mockImplementation(async () => { jump(LIMITS.route + 1); return { status: "synced", addedCount: 3, modifiedCount: 0, removedCount: 0 }; });
  const response = await sync(post({ plaid_item_uuid: ITEM }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true, addedCount: 3, removedCount: 0, modifiedCount: 0 });
});
it("H1/M3 sync-all: completed Item outcomes survive the root boundary and unattempted Items are not synced", async () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  mocks.createClient.mockImplementation(async () => database(items));
  mocks.syncPlaidItem
    .mockResolvedValueOnce({ status: "synced", addedCount: 2, modifiedCount: 0, removedCount: 0 })
    .mockImplementationOnce(async () => { jump(LIMITS.route + 1); throw new SyncFailureError(new DeadlineError("SYNC_DEADLINE_EXCEEDED"), "recorded"); });
  const response = await syncAll();
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({
    success: false, addedCount: 2, syncedItemCount: 1,
    failedItems: [{ plaidItemId: "b", error: "SYNC_FAILED" }], notAttemptedItems: ["c"], unconfirmedItems: [],
  });
  expect(mocks.syncPlaidItem).toHaveBeenCalledTimes(2);
});
it("M3 sync-all: when no classified response is produced within the response margin, only then is it replaced", async () => {
  mocks.syncPlaidItem.mockImplementation(() => new Promise(() => {}));
  const pending = syncAll();
  await until(() => mocks.syncPlaidItem.mock.calls.length === 1);
  jump(LIMITS.route); await vi.advanceTimersByTimeAsync(LIMITS.route);
  const response = await pending;
  // F2.4.6: the route-root fallback is a request deadline, not a provider
  // timeout; a sync may already have committed, so check_status/unknown.
  expect(response.status).toBe(504);
  expect(await response.json()).toEqual({
    error: "Bank connection request failed", code: "REQUEST_DEADLINE_EXCEEDED",
    message: "The request did not complete in time.", action: "check_status", outcome: "unknown",
  });
});
