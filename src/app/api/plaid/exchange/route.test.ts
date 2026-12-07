/**
 * F2.4.6-B Public Token Exchange route. Real handler, error boundary,
 * requireApiUser, deadline machinery (admitExchange, providerRequest "observe",
 * admitCommit), rejection allowlists and translator. Only the Supabase clients,
 * the Plaid client and the RPC are synthetic. The clock is a manual
 * performance.now(); fake timers fire only when advanced. No network.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthApiError, AuthRetryableFetchError, AuthSessionMissingError } from "@supabase/supabase-js";
import { DynamicServerError } from "next/dist/client/components/hooks-server-context";
import { NextRequest, NextResponse } from "next/server";
import { LIMITS } from "@/features/plaid/server/deadline";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  serverClient: vi.fn(), getUser: vi.fn(),
  serverRole: vi.fn(), rpc: vi.fn(), rpcRetry: vi.fn(), roleFrom: vi.fn(),
  plaidClient: vi.fn(), exchange: vi.fn(), accountsGet: vi.fn(), itemRemove: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.serverClient }));
vi.mock("@/lib/supabase/server-role", () => ({ createServerRoleClient: mocks.serverRole }));
vi.mock("../lib/plaid.helper", () => ({ createPlaidClient: mocks.plaidClient }));

const USER = "00000000-0000-4000-8000-0000000000b1";
const CREATED = "00000000-0000-4000-8000-000000000001";
const PUBLIC_TOKEN = "public-sandbox-synthetic";
const ACCESS = "SYNTHETIC_ACCESS_TOKEN_SECRET";
const SENTINELS = [ACCESS, "SYNTHETIC_PRIVATE_MESSAGE", "SYNTHETIC_PRIVATE_STACK", "SYNTHETIC_PLAID_SECRET"];
const UNCONFIRMED = "Bank connection outcome is unconfirmed. Check your dashboard before reconnecting.";
const unconfirmed = { error: UNCONFIRMED, code: "CONNECTION_OUTCOME_UNCONFIRMED", message: UNCONFIRMED, action: "check_status", outcome: "unknown" };
const internal = "An unexpected error occurred.";
const notExchanged = { error: "Failed to connect bank account", code: "INTERNAL_ERROR", message: internal, action: "none", outcome: "not_applied" };
const account = {
  account_id: "synthetic-account", name: "Checking", official_name: null, mask: "0000", type: "depository", subtype: "checking",
  balances: { current: 10, available: 9, limit: null, iso_currency_code: "CAD", unofficial_currency_code: null },
};

let t = 0;
const jump = (ms: number) => { t += ms; };
async function elapse(ms: number) { jump(ms); await vi.advanceTimersByTimeAsync(ms); }

const request = (body: unknown = { public_token: PUBLIC_TOKEN, metadata: { institution: { name: "Synthetic Bank", institution_id: "ins_synthetic" } } }) =>
  new NextRequest("https://bankos.example/api/plaid/exchange", {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" },
  });
const post = (body?: unknown) => POST(request(body));

async function expectJson(response: Response, status: number, body: unknown) {
  expect(response).toBeInstanceOf(NextResponse);
  expect(response.status).toBe(status);
  const text = await response.text();
  for (const sentinel of SENTINELS) expect(text).not.toContain(sentinel);
  expect(JSON.parse(text)).toStrictEqual(body);
}
const logs = () => vi.mocked(console.error).mock.calls;
const plaidError = (status: number, code: string) => Object.assign(new Error("SYNTHETIC_PRIVATE_MESSAGE"), {
  isAxiosError: true, stack: "SYNTHETIC_PRIVATE_STACK",
  response: { status, data: { error_code: code, error_message: "SYNTHETIC_PRIVATE_MESSAGE" } },
  config: { headers: { "PLAID-SECRET": "SYNTHETIC_PLAID_SECRET" } },
});
function expectNoExchange() {
  expect(mocks.exchange).not.toHaveBeenCalled();
  expect(mocks.accountsGet).not.toHaveBeenCalled();
  expect(mocks.serverRole).not.toHaveBeenCalled();
  expect(mocks.rpc).not.toHaveBeenCalled();
}
/** Exactly one exchange; no initialization, no replay, no compensation. */
function expectSingleExchangeWithoutInit() {
  expect(mocks.exchange).toHaveBeenCalledOnce();
  expect(mocks.rpc).not.toHaveBeenCalled();
  expect(mocks.itemRemove).not.toHaveBeenCalled();
}

beforeEach(() => {
  t = 1_000_000;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockImplementation(() => t);
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null });
  mocks.serverClient.mockResolvedValue({ auth: { getUser: mocks.getUser } });
  mocks.rpcRetry.mockResolvedValue({ data: { status: "created", item_id: CREATED }, error: null, status: 200 });
  mocks.rpc.mockImplementation(() => ({ retry: mocks.rpcRetry }));
  mocks.serverRole.mockReturnValue({ rpc: mocks.rpc, from: mocks.roleFrom });
  mocks.plaidClient.mockReturnValue({ itemPublicTokenExchange: mocks.exchange, accountsGet: mocks.accountsGet, itemRemove: mocks.itemRemove });
  mocks.exchange.mockResolvedValue({ data: { access_token: ACCESS, item_id: "provider-item-synthetic" } });
  mocks.accountsGet.mockResolvedValue({ data: { accounts: [account] } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.mocked(performance.now).mockRestore();
  vi.mocked(console.error).mockRestore();
  for (const mock of Object.values(mocks)) mock.mockReset();
});

it("EX01 (I) confirmed creation returns the exact success body after one exchange and one atomic RPC", async () => {
  await expectJson(await post(), 200, { plaid_item_uuid: CREATED });
  expect(mocks.exchange).toHaveBeenCalledExactlyOnceWith({ public_token: PUBLIC_TOKEN }, { signal: expect.any(AbortSignal), timeout: expect.any(Number) });
  expect(mocks.accountsGet).toHaveBeenCalledExactlyOnceWith({ access_token: ACCESS }, { signal: expect.any(AbortSignal), timeout: expect.any(Number) });
  expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("initialize_plaid_item", {
    p_user_id: USER, p_plaid_item_id: "provider-item-synthetic", p_access_token: ACCESS,
    p_institution_id: "ins_synthetic", p_institution_name: "Synthetic Bank",
    p_accounts: [{
      plaid_account_id: "synthetic-account", name: "Checking", official_name: null, mask: "0000", type: "depository", subtype: "checking",
      currency: "CAD", current_balance: 10, available_balance: 9,
    }],
    p_snapshot_time: expect.any(String),
  });
  expect(mocks.rpcRetry).toHaveBeenCalledExactlyOnceWith(false);
  expect(mocks.roleFrom).not.toHaveBeenCalled();
  expect(mocks.getUser).toHaveBeenCalledBefore(mocks.exchange);
  expect(mocks.exchange).toHaveBeenCalledBefore(mocks.accountsGet);
  expect(mocks.accountsGet).toHaveBeenCalledBefore(mocks.rpc);
  expect(logs()).toEqual([]);
});

it.each([
  { name: "missing session", error: new AuthSessionMissingError(), status: 401, code: "UNAUTHENTICATED", action: "sign_in", message: "Please sign in to continue.", legacyError: "User is not authenticated" },
  { name: "invalid JWT", error: new AuthApiError("synthetic", 403, "bad_jwt"), status: 401, code: "UNAUTHENTICATED", action: "sign_in", message: "Please sign in to continue.", legacyError: "User is not authenticated" },
  { name: "Auth outage", error: new AuthRetryableFetchError("synthetic", 503), status: 503, code: "AUTH_UNAVAILABLE", action: "retry", message: "Authentication is temporarily unavailable.", legacyError: "Failed to fetch user" },
  { name: "ambiguous 401", error: new AuthApiError("synthetic", 401, undefined), status: 500, code: "AUTH_UNVERIFIED", action: "none", message: "Authentication could not be verified. If your session has expired, sign in again.", legacyError: "Failed to fetch user" },
])("EX02 $name -> $status $code; nothing is exchanged or initialized", async ({ error, status, code, action, message, legacyError }) => {
  mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error });
  await expectJson(await post(), status, { error: legacyError, code, message, action, outcome: "not_applied" });
  expectNoExchange();
  expect(mocks.plaidClient).not.toHaveBeenCalled();
  expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation: "authenticate", code: "UNKNOWN_ERROR" }]]);
});

it("EX03 a malformed user -> 500 INTERNAL_ERROR/not_applied before the body or the exchange", async () => {
  mocks.getUser.mockResolvedValueOnce({ data: { user: { id: "user" } }, error: null });
  await expectJson(await post(), 500, { error: "Failed to fetch user", code: "INTERNAL_ERROR", message: internal, action: "none", outcome: "not_applied" });
  expectNoExchange();
});

it("EX04 Auth timeout -> 503 AUTH_UNAVAILABLE; a late success never starts an exchange", async () => {
  let complete!: (value: unknown) => void;
  mocks.getUser.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
  const pending = post();
  await elapse(LIMITS.preparation);
  await expectJson(await pending, 503, {
    error: "Failed to fetch user", code: "AUTH_UNAVAILABLE", message: "Authentication is temporarily unavailable.", action: "retry", outcome: "not_applied",
  });
  complete({ data: { user: { id: USER } }, error: null });
  await elapse(60_000);
  expectNoExchange();
  expect(mocks.plaidClient).not.toHaveBeenCalled();
});

it("EX05 missing Plaid configuration is reported before authentication (existing order)", async () => {
  vi.stubEnv("PLAID_SECRET", "");
  vi.resetModules();
  const { POST: unconfigured } = await import("./route");
  await expectJson(await unconfigured(request()), 500, { error: "Missing Plaid Credentials", code: "INTERNAL_ERROR", message: internal, action: "none", outcome: "not_applied" });
  expect(mocks.getUser).not.toHaveBeenCalled();
  expectNoExchange();
});

it.each([
  { name: "invalid JSON", body: "{not json", status: 400, response: { error: "Invalid request body" } },
  { name: "oversized body", body: JSON.stringify({ public_token: "x".repeat(70 * 1024) }), status: 413, response: { error: "Request body too large" } },
  { name: "missing public token", body: { metadata: null }, status: 400, response: { error: "public_token is not provided" } },
  { name: "blank public token", body: { public_token: "   " }, status: 400, response: { error: "public_token is not provided" } },
])("EX06 $name keeps its legacy $status response; nothing is exchanged", async ({ body, status, response }) => {
  await expectJson(await post(body), status, response);
  expectNoExchange();
});

it("EX07 (A) admission refused before invocation -> not_applied, never a provider timeout", async () => {
  // Leave less than exchange + snapshot + commit reserve before admitExchange.
  mocks.plaidClient.mockImplementationOnce(() => {
    jump(LIMITS.route - LIMITS.margin - (LIMITS.exchange + LIMITS.request + LIMITS.commit) + 1);
    return { itemPublicTokenExchange: mocks.exchange, accountsGet: mocks.accountsGet, itemRemove: mocks.itemRemove };
  });
  await expectJson(await post(), 500, notExchanged);
  expectNoExchange();
  expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation: "exchange", code: "SYNC_DEADLINE_EXCEEDED" }]]);
});

it.each(["INVALID_PUBLIC_TOKEN", "INVALID_API_KEYS", "INVALID_REQUEST", "INVALID_FIELD", "MISSING_FIELDS"])(
  "EX08 (B) a complete allowlisted %s rejection stays a confirmed failure: not_applied, no replay",
  async (code) => {
    mocks.exchange.mockRejectedValueOnce(plaidError(400, code));
    await expectJson(await post(), 500, notExchanged);
    expectSingleExchangeWithoutInit();
    expect(mocks.accountsGet).not.toHaveBeenCalled();
  },
);

it.each([
  { name: "a non-allowlisted 4xx", error: () => plaidError(400, "INSTITUTION_DOWN") },
  { name: "an allowlisted code with a 5xx status", error: () => plaidError(500, "INVALID_REQUEST") },
  { name: "a lost response (connection reset)", error: () => Object.assign(new Error("SYNTHETIC_PRIVATE_MESSAGE"), { isAxiosError: true, code: "ECONNRESET" }) },
  { name: "an Axios timeout", error: () => Object.assign(new Error("SYNTHETIC_PRIVATE_MESSAGE"), { isAxiosError: true, code: "ECONNABORTED" }) },
])("EX09 (C) $name after invocation -> CONNECTION_OUTCOME_UNCONFIRMED/check_status/unknown", async ({ error }) => {
  mocks.exchange.mockRejectedValueOnce(error());
  await expectJson(await post(), 503, unconfirmed);
  expectSingleExchangeWithoutInit();
  expect(mocks.accountsGet).not.toHaveBeenCalled();
});

it("EX10 (C) exchange timeout after invocation -> unconfirmed; a late success starts no snapshot or initialization", async () => {
  let complete!: (value: unknown) => void;
  mocks.exchange.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
  const pending = post();
  await elapse(LIMITS.exchange);
  await expectJson(await pending, 503, unconfirmed);
  complete({ data: { access_token: ACCESS, item_id: "provider-item-synthetic" } });
  await elapse(60_000);
  expectSingleExchangeWithoutInit();
  expect(mocks.accountsGet).not.toHaveBeenCalled();
  expect(mocks.serverRole).not.toHaveBeenCalled();
});

it("EX11 (C) a success observed at the clock boundary is used, not discarded (observe policy)", async () => {
  mocks.exchange.mockImplementationOnce(async () => { jump(LIMITS.exchange + 1); return { data: { access_token: ACCESS, item_id: "provider-item-synthetic" } }; });
  await expectJson(await post(), 200, { plaid_item_uuid: CREATED });
  expect(mocks.exchange).toHaveBeenCalledOnce();
});

it.each([
  { name: "a provider error", fail: () => mocks.accountsGet.mockRejectedValueOnce(plaidError(400, "INVALID_REQUEST")) },
  { name: "a timeout", fail: () => mocks.accountsGet.mockReturnValueOnce(new Promise(() => {})) },
])("EX12 (D) account snapshot fails with $name after a successful exchange -> unconfirmed, not not_applied", async ({ fail }) => {
  fail();
  const pending = post();
  await elapse(LIMITS.request);
  await expectJson(await pending, 503, unconfirmed);
  expectSingleExchangeWithoutInit();
  expect(mocks.serverRole).not.toHaveBeenCalled();
});

it("EX13 (D) initialization admission refused after a successful exchange -> unconfirmed; the RPC is never invoked", async () => {
  mocks.serverRole.mockImplementationOnce(() => { jump(LIMITS.route); return { rpc: mocks.rpc, from: mocks.roleFrom }; });
  await expectJson(await post(), 503, unconfirmed);
  expectSingleExchangeWithoutInit();
});

it.each([
  { name: "P0001 raise_exception (400)", response: { data: null, error: { code: "P0001", message: "SYNTHETIC_PRIVATE_MESSAGE", details: null, hint: null }, status: 400 } },
  { name: "23505 unique_violation (409)", response: { data: null, error: { code: "23505", message: "SYNTHETIC_PRIVATE_MESSAGE", details: null, hint: null }, status: 409 } },
])("EX14 (F) a confirmed initialization rejection ($name) -> 500 with no outcome claim, no retry and no compensation", async ({ response }) => {
  mocks.rpcRetry.mockResolvedValueOnce(response);
  await expectJson(await post(), 500, { error: "Failed to connect bank account", code: "INTERNAL_ERROR", message: internal, action: "none" });
  expect(mocks.exchange).toHaveBeenCalledOnce();
  expect(mocks.rpc).toHaveBeenCalledOnce();
  expect(mocks.itemRemove).not.toHaveBeenCalled();
  expect(mocks.roleFrom).not.toHaveBeenCalled();
});

it.each([
  { name: "transport rejection", setup: () => mocks.rpcRetry.mockRejectedValueOnce(Object.assign(new Error("SYNTHETIC_PRIVATE_MESSAGE"), { stack: "SYNTHETIC_PRIVATE_STACK" })) },
  { name: "non-allowlisted gateway error", setup: () => mocks.rpcRetry.mockResolvedValueOnce({ data: null, error: { code: "PGRST000", message: "SYNTHETIC_PRIVATE_MESSAGE", details: null, hint: null }, status: 503 }) },
  { name: "allowlisted code with a mismatched status", setup: () => mocks.rpcRetry.mockResolvedValueOnce({ data: null, error: { code: "P0001", message: "x", details: null, hint: null }, status: 500 }) },
  { name: "lost response (commit deadline)", setup: () => mocks.rpcRetry.mockReturnValueOnce(new Promise(() => {})) },
])("EX15 (E) initialization outcome unknown after $name -> unconfirmed; the RPC is not replayed", async ({ setup }) => {
  setup();
  const pending = post();
  await elapse(LIMITS.commit);
  await expectJson(await pending, 503, unconfirmed);
  await elapse(60_000);
  expect(mocks.exchange).toHaveBeenCalledOnce();
  expect(mocks.rpc).toHaveBeenCalledOnce();
  expect(mocks.itemRemove).not.toHaveBeenCalled();
});

it.each([
  { name: "null data", data: null },
  { name: "array data", data: [{ status: "created", item_id: CREATED }] },
  { name: "created without an id", data: { status: "created" } },
  { name: "created with a non-UUID id", data: { status: "created", item_id: "not-a-uuid" } },
  { name: "unknown status", data: { status: "pending", item_id: CREATED } },
])("EX16 (G) a malformed initialization success ($name) -> unconfirmed, never a success claim", async ({ data }) => {
  mocks.rpcRetry.mockResolvedValueOnce({ data, error: null, status: 200 });
  await expectJson(await post(), 503, unconfirmed);
  expect(mocks.rpc).toHaveBeenCalledOnce();
});

it("EX17 (H) already connected -> 409 ALREADY_CONNECTED/check_status, with no not_applied claim", async () => {
  mocks.rpcRetry.mockResolvedValueOnce({ data: { status: "already_connected" }, error: null, status: 200 });
  await expectJson(await post(), 409, {
    error: "This bank connection is already connected.", code: "ALREADY_CONNECTED",
    message: "This bank connection is already connected.", action: "check_status",
  });
  expect(mocks.exchange).toHaveBeenCalledOnce();
  expect(mocks.itemRemove).not.toHaveBeenCalled();
});

it("EX18 Next.js control flow is rethrown at every stage, never classified as a provider or commit failure", async () => {
  mocks.getUser.mockRejectedValueOnce(new DynamicServerError("synthetic"));
  await expect(post()).rejects.toBeInstanceOf(DynamicServerError);
  expect(mocks.exchange).not.toHaveBeenCalled();
  mocks.exchange.mockRejectedValueOnce(new DynamicServerError("synthetic"));
  await expect(post()).rejects.toBeInstanceOf(DynamicServerError);
  mocks.rpcRetry.mockRejectedValueOnce(new DynamicServerError("synthetic"));
  await expect(post()).rejects.toBeInstanceOf(DynamicServerError);
  expect(mocks.rpc).toHaveBeenCalledOnce();
  expect(logs()).toEqual([]);
});

it("EX19 no access token, provider message, stack or secret reaches a response or a log", async () => {
  const runs: Array<() => void> = [
    () => mocks.exchange.mockRejectedValueOnce(plaidError(400, "INVALID_PUBLIC_TOKEN")),
    () => mocks.exchange.mockRejectedValueOnce(plaidError(503, "INSTITUTION_DOWN")),
    () => mocks.accountsGet.mockRejectedValueOnce(plaidError(400, "INVALID_REQUEST")),
    () => mocks.rpcRetry.mockRejectedValueOnce(Object.assign(new Error(ACCESS), { stack: "SYNTHETIC_PRIVATE_STACK" })),
    () => mocks.rpcRetry.mockResolvedValueOnce({ data: null, error: { code: "P0001", message: ACCESS, details: null, hint: null }, status: 400 }),
  ];
  for (const setup of runs) {
    setup();
    const text = await (await post()).text();
    for (const sentinel of SENTINELS) expect(text).not.toContain(sentinel);
  }
  for (const sentinel of SENTINELS) expect(JSON.stringify(logs())).not.toContain(sentinel);
  expect(logs().every((call) => call.length === 1 && (call[0] as { event: string }).event === "plaid_operation_failed")).toBe(true);
});
