/**
 * F2.4.6-A Add Account route. Real handler, error boundary, requireApiUser,
 * deadline machinery and translator; only the Supabase clients and the Plaid
 * client are synthetic. No network.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthApiError, AuthRetryableFetchError, AuthSessionMissingError } from "@supabase/supabase-js";
import { DynamicServerError } from "next/dist/client/components/hooks-server-context";
import { NextRequest, NextResponse } from "next/server";
import { DeadlineError, LIMITS } from "@/features/plaid/server/deadline";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  serverClient: vi.fn(), getUser: vi.fn(), userFrom: vi.fn(),
  serverRole: vi.fn(), roleFrom: vi.fn(),
  plaidClient: vi.fn(), linkTokenCreate: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.serverClient }));
vi.mock("@/lib/supabase/server-role", () => ({ createServerRoleClient: mocks.serverRole }));
vi.mock("../lib/plaid.helper", () => ({ createPlaidClient: mocks.plaidClient }));

const USER = "00000000-0000-4000-8000-0000000000b1";
const ITEM = "00000000-0000-4000-8000-0000000000a1";
const TOKEN = "SYNTHETIC_ACCESS_TOKEN_SECRET";
const SENTINELS = [TOKEN, "SYNTHETIC_PRIVATE_MESSAGE", "SYNTHETIC_PRIVATE_STACK", "SYNTHETIC_PLAID_SECRET"];
const legacy = { error: "Failed to refresh accounts" };
const internal = "An unexpected error occurred.";

type Result = { data: unknown; error: unknown };
let lookup: () => Promise<Result>;
let secret: () => Promise<Result>;
function builder(result: () => Promise<Result>) {
  const chain = {
    select: vi.fn(() => chain), eq: vi.fn(() => chain), retry: vi.fn(() => chain),
    single: vi.fn(() => result()),
  };
  return chain;
}
type Chain = ReturnType<typeof builder>;
const chainOf = (from: typeof mocks.userFrom, index = 0) => from.mock.results[index].value as Chain;

const post = (body: unknown = { plaidItemUuid: ITEM }) => POST(new NextRequest("https://bankos.example/api/plaid/add-account", {
  method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" },
}));

async function expectJson(response: Response, status: number, body: unknown) {
  expect(response).toBeInstanceOf(NextResponse);
  expect(response.status).toBe(status);
  const text = await response.text();
  for (const sentinel of SENTINELS) expect(text).not.toContain(sentinel);
  expect(JSON.parse(text)).toStrictEqual(body);
}
const logs = () => vi.mocked(console.error).mock.calls;
function expectNothingAfterAuth() {
  expect(mocks.userFrom).not.toHaveBeenCalled();
  expect(mocks.serverRole).not.toHaveBeenCalled();
  expect(mocks.plaidClient).not.toHaveBeenCalled();
  expect(mocks.linkTokenCreate).not.toHaveBeenCalled();
}

beforeEach(() => {
  lookup = async () => ({ data: { id: ITEM }, error: null });
  secret = async () => ({ data: { access_token: TOKEN }, error: null });
  mocks.getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null });
  mocks.userFrom.mockImplementation(() => builder(() => lookup()));
  mocks.roleFrom.mockImplementation(() => builder(() => secret()));
  mocks.serverClient.mockResolvedValue({ auth: { getUser: mocks.getUser }, from: mocks.userFrom });
  mocks.serverRole.mockReturnValue({ from: mocks.roleFrom });
  mocks.plaidClient.mockReturnValue({ linkTokenCreate: mocks.linkTokenCreate });
  mocks.linkTokenCreate.mockResolvedValue({ data: { link_token: "link-sandbox-synthetic" } });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  // Restore only this file's spy: the setup file's network-denial spies stay.
  vi.mocked(console.error).mockRestore();
  for (const mock of Object.values(mocks)) mock.mockReset();
});

it("AA01 returns the exact legacy success body and Plaid request for the owned Item", async () => {
  await expectJson(await post(), 200, { ok: true, link_token: "link-sandbox-synthetic" });
  const owned = chainOf(mocks.userFrom);
  expect(mocks.userFrom.mock.calls).toEqual([["plaid_items"]]);
  expect(owned.select).toHaveBeenCalledExactlyOnceWith("id");
  expect(owned.eq.mock.calls).toEqual([["user_id", USER], ["id", ITEM]]);
  expect(owned.retry).toHaveBeenCalledExactlyOnceWith(false);
  const secretChain = chainOf(mocks.roleFrom);
  expect(mocks.roleFrom.mock.calls).toEqual([["plaid_item_secrets"]]);
  expect(secretChain.eq.mock.calls).toEqual([["plaid_item_id", ITEM]]);
  expect(mocks.linkTokenCreate).toHaveBeenCalledExactlyOnceWith({
    user: { client_user_id: USER }, client_name: "Takaki's Expense Tracker",
    country_codes: ["CA"], language: "en", access_token: TOKEN,
    update: { account_selection_enabled: true },
  }, { signal: expect.any(AbortSignal), timeout: expect.any(Number) });
  expect(mocks.getUser).toHaveBeenCalledBefore(mocks.userFrom);
  expect(mocks.userFrom).toHaveBeenCalledBefore(mocks.serverRole);
  expect(mocks.serverRole).toHaveBeenCalledBefore(mocks.plaidClient);
  expect(logs()).toEqual([]);
});

it.each([
  { name: "missing session", error: new AuthSessionMissingError(), status: 401, code: "UNAUTHENTICATED", action: "sign_in", message: "Please sign in to continue.", legacyError: "User is not authenticated" },
  { name: "invalid JWT", error: new AuthApiError("synthetic", 403, "bad_jwt"), status: 401, code: "UNAUTHENTICATED", action: "sign_in", message: "Please sign in to continue.", legacyError: "User is not authenticated" },
  { name: "Auth outage", error: new AuthRetryableFetchError("synthetic", 503), status: 503, code: "AUTH_UNAVAILABLE", action: "retry", message: "Authentication is temporarily unavailable.", legacyError: "Failed to fetch user" },
  { name: "ambiguous 401", error: new AuthApiError("synthetic", 401, undefined), status: 500, code: "AUTH_UNVERIFIED", action: "none", message: "Authentication could not be verified. If your session has expired, sign in again.", legacyError: "Failed to fetch user" },
])("AA02 $name -> $status $code with no lookup, secret or provider work", async ({ error, status, code, action, message, legacyError }) => {
  mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error });
  await expectJson(await post(), status, { error: legacyError, code, message, action, outcome: "not_applied" });
  expectNothingAfterAuth();
  expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation: "authenticate", code: "UNKNOWN_ERROR" }]]);
});

it.each([
  { name: "non-UUID user", result: { data: { user: { id: "user-uuid" } }, error: null } },
  { name: "null user without an error", result: { data: { user: null }, error: null } },
])("AA03 $name -> 500 INTERNAL_ERROR before any lookup", async ({ result }) => {
  mocks.getUser.mockResolvedValueOnce(result);
  await expectJson(await post(), 500, { error: "Failed to fetch user", code: "INTERNAL_ERROR", message: internal, action: "none", outcome: "not_applied" });
  expectNothingAfterAuth();
});

it("AA04 Auth timeout -> 503; a late success starts no lookup or provider work", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  let complete!: (value: unknown) => void;
  mocks.getUser.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
  const pending = post();
  await vi.advanceTimersByTimeAsync(LIMITS.preparation);
  await expectJson(await pending, 503, {
    error: "Failed to fetch user", code: "AUTH_UNAVAILABLE", message: "Authentication is temporarily unavailable.", action: "retry", outcome: "not_applied",
  });
  complete({ data: { user: { id: USER } }, error: null });
  await vi.advanceTimersByTimeAsync(60_000);
  expectNothingAfterAuth();
});

it("AA05 authenticates before reading the body (unauthenticated invalid body -> 401)", async () => {
  mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error: new AuthSessionMissingError() });
  expect((await post("{not json")).status).toBe(401);
  expectNothingAfterAuth();
});

it.each([
  { name: "invalid JSON", body: "{not json", status: 400, response: { error: "Invalid request body" } },
  { name: "non-object JSON", body: "null", status: 400, response: { error: "Invalid request body" } },
  { name: "oversized body", body: JSON.stringify({ plaidItemUuid: "x".repeat(5000) }), status: 413, response: { error: "Request body too large" } },
  { name: "missing id", body: {}, status: 400, response: { error: "plaid item is not provided" } },
  { name: "empty id", body: { plaidItemUuid: "" }, status: 400, response: { error: "plaid item is not provided" } },
  { name: "non-string id", body: { plaidItemUuid: 7 }, status: 400, response: { error: "plaid item is not provided" } },
])("AA06 $name keeps its legacy $status response and performs no lookup", async ({ body, status, response }) => {
  await expectJson(await post(body), status, response);
  expect(mocks.userFrom).not.toHaveBeenCalled();
  expect(mocks.serverRole).not.toHaveBeenCalled();
});

it.each([
  { name: "not owned (no row)", result: { data: null, error: { code: "PGRST116", message: "synthetic", details: null, hint: null } } },
  { name: "lookup error", result: { data: null, error: { code: "42501", message: "SYNTHETIC_PRIVATE_MESSAGE", details: null, hint: null } } },
])("AA07 $name keeps the legacy 500 and never reaches the secret or provider", async ({ result }) => {
  lookup = async () => result;
  await expectJson(await post(), 500, { error: "Failed to fetch palid item" });
  expect(chainOf(mocks.userFrom).eq.mock.calls).toEqual([["user_id", USER], ["id", ITEM]]);
  expect(mocks.serverRole).not.toHaveBeenCalled();
  expect(mocks.plaidClient).not.toHaveBeenCalled();
});

it.each([
  { name: "missing secret row", result: { data: null, error: null } },
  { name: "secret lookup error", result: { data: null, error: { code: "42501", message: "SYNTHETIC_PRIVATE_MESSAGE", details: null, hint: null } } },
])("AA08 $name keeps the legacy 500 and creates no Plaid client", async ({ result }) => {
  secret = async () => result;
  await expectJson(await post(), 500, { error: "Failed to fetch access token" });
  expect(mocks.plaidClient).not.toHaveBeenCalled();
});

it("AA09 a dispatched Link Token request that times out -> 504 PROVIDER_TIMEOUT/retry/unknown, never re-sent", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  mocks.linkTokenCreate.mockReturnValueOnce(new Promise(() => {}));
  const pending = post();
  await vi.advanceTimersByTimeAsync(LIMITS.request);
  await expectJson(await pending, 504, { ...legacy, code: "PROVIDER_TIMEOUT", message: "The bank data request timed out.", action: "retry", outcome: "unknown" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.linkTokenCreate).toHaveBeenCalledOnce();
});

it("AA10 a deadline before dispatch is not a provider timeout: INTERNAL_ERROR/not_applied", async () => {
  secret = async () => { throw new DeadlineError("PROVIDER_TIMEOUT"); };
  await expectJson(await post(), 500, { ...legacy, code: "INTERNAL_ERROR", message: internal, action: "none", outcome: "not_applied" });
  expect(mocks.linkTokenCreate).not.toHaveBeenCalled();
});

it("AA11 a lookup preparation timeout is contained as INTERNAL_ERROR/not_applied", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  lookup = () => new Promise(() => {});
  const pending = post();
  await vi.advanceTimersByTimeAsync(LIMITS.preparation);
  await expectJson(await pending, 500, { ...legacy, code: "INTERNAL_ERROR", message: internal, action: "none", outcome: "not_applied" });
  expect(mocks.serverRole).not.toHaveBeenCalled();
});

it("AA12 an unexpected provider failure -> 500 INTERNAL_ERROR with no outcome claim and a sanitized log", async () => {
  mocks.linkTokenCreate.mockRejectedValueOnce(Object.assign(new Error("SYNTHETIC_PRIVATE_MESSAGE"), {
    stack: "SYNTHETIC_PRIVATE_STACK",
    response: { status: 400, data: { error_code: "INVALID_ACCESS_TOKEN", access_token: TOKEN } },
    config: { headers: { "PLAID-SECRET": "SYNTHETIC_PLAID_SECRET" } },
  }));
  await expectJson(await post(), 500, { ...legacy, code: "INTERNAL_ERROR", message: internal, action: "none" });
  expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation: "add_account", code: "INVALID_ACCESS_TOKEN", httpStatus: 400 }]]);
  expect(JSON.stringify(logs())).not.toContain(TOKEN);
});

it("AA13 Next.js control flow from Auth or the provider is rethrown, not classified", async () => {
  mocks.getUser.mockRejectedValueOnce(new DynamicServerError("synthetic dynamic usage"));
  await expect(post()).rejects.toBeInstanceOf(DynamicServerError);
  expectNothingAfterAuth();
  mocks.linkTokenCreate.mockRejectedValueOnce(new DynamicServerError("synthetic dynamic usage"));
  await expect(post()).rejects.toBeInstanceOf(DynamicServerError);
  expect(logs()).toEqual([]);
});
