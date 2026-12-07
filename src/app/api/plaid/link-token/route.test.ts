import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthApiError, AuthRetryableFetchError, AuthSessionMissingError } from "@supabase/supabase-js";
import { DynamicServerError } from "next/dist/client/components/hooks-server-context";
import { NextResponse } from "next/server";
import { LIMITS } from "@/features/plaid/server/deadline";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  serverClient: vi.fn(), getUser: vi.fn(), signOut: vi.fn(),
  plaidClient: vi.fn(), linkTokenCreate: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.serverClient }));
vi.mock("../lib/plaid.helper", () => ({ createPlaidClient: mocks.plaidClient }));

const user = { id: "00000000-0000-4000-8000-000000000001" };
const authenticated = { data: { user }, error: null };
const legacy = { error: { message: "Failed to create link token" }, success: false };
const internalMessage = "An unexpected error occurred.";
const signInMessage = "Please sign in to continue.";
const unavailableMessage = "Authentication is temporarily unavailable.";

async function expectJson(response: Response, status: number, body: unknown) {
  expect(response).toBeInstanceOf(NextResponse);
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")?.split(";")[0]).toBe("application/json");
  expect(await response.json()).toStrictEqual(body);
}

function expectNoPlaid() {
  expect(mocks.plaidClient).not.toHaveBeenCalled();
  expect(mocks.linkTokenCreate).not.toHaveBeenCalled();
}

beforeEach(() => {
  mocks.getUser.mockResolvedValue(authenticated);
  mocks.serverClient.mockResolvedValue({ auth: { getUser: mocks.getUser, signOut: mocks.signOut } });
  mocks.plaidClient.mockReturnValue({ linkTokenCreate: mocks.linkTokenCreate });
  mocks.linkTokenCreate.mockResolvedValue({ data: { link_token: "link-sandbox-synthetic" } });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.mocked(console.error).mockRestore();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("R01 creates a single Link Token for the authenticated user", async () => {
  await expectJson(await POST(), 200, { link_token: "link-sandbox-synthetic" });
  expect(mocks.getUser).toHaveBeenCalledExactlyOnceWith();
  expect(mocks.getUser).toHaveBeenCalledBefore(mocks.plaidClient);
  expect(mocks.linkTokenCreate).toHaveBeenCalledExactlyOnceWith({
    user: { client_user_id: user.id },
    client_name: "Takaki's Expense Tracker",
    products: ["transactions"], country_codes: ["CA"], language: "en",
    transactions: { days_requested: 90 }, webhook: "https://bankos.example/api/plaid/webhook",
  }, { signal: expect.any(AbortSignal), timeout: expect.any(Number) });
});

it.each([
  {
    id: "R02", error: new AuthSessionMissingError(), status: 401,
    code: "UNAUTHENTICATED", action: "sign_in", message: signInMessage,
  },
  {
    id: "R03", error: new AuthApiError("Synthetic invalid JWT", 403, "bad_jwt"), status: 401,
    code: "UNAUTHENTICATED", action: "sign_in", message: signInMessage,
  },
  {
    id: "R04", error: new AuthRetryableFetchError("SYNTHETIC_PRIVATE_AUTH_TOKEN", 503), status: 503,
    code: "AUTH_UNAVAILABLE", action: "retry", message: unavailableMessage,
  },
  {
    id: "R05", error: new AuthApiError("Synthetic ambiguous rejection", 401, undefined), status: 500,
    code: "AUTH_UNVERIFIED", action: "none",
    message: "Authentication could not be verified. If your session has expired, sign in again.",
  },
])("$id returns $code before creating a Plaid client", async ({ error, status, code, action, message }) => {
  mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error });
  await expectJson(await POST(), status, { ...legacy, code, message, action, outcome: "not_applied" });
  expect(mocks.getUser).toHaveBeenCalledExactlyOnceWith();
  expect(mocks.signOut).not.toHaveBeenCalled();
  expectNoPlaid();
  // R12: verify the entire log call, including the absence of extra arguments.
  expect(vi.mocked(console.error).mock.calls).toStrictEqual([[
    { event: "plaid_operation_failed", operation: "authenticate", code: "UNKNOWN_ERROR" },
  ]]);
});

it("R06 rejects a malformed user before creating a Plaid client", async () => {
  mocks.getUser.mockResolvedValueOnce({ data: { user: { id: "invalid-user-id" } }, error: null });
  await expectJson(await POST(), 500, {
    ...legacy, code: "INTERNAL_ERROR", message: internalMessage, action: "none", outcome: "not_applied",
  });
  expectNoPlaid();
});

it("R07 a late authentication success cannot start Link Token creation", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  let complete!: (result: typeof authenticated) => void;
  mocks.getUser.mockReturnValueOnce(new Promise<typeof authenticated>((resolve) => { complete = resolve; }));
  const response = POST();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.getUser).toHaveBeenCalledOnce();
  expectNoPlaid();
  await vi.advanceTimersByTimeAsync(LIMITS.preparation);
  await expectJson(await response, 503, {
    ...legacy, code: "AUTH_UNAVAILABLE", message: unavailableMessage, action: "retry", outcome: "not_applied",
  });
  complete(authenticated);
  await vi.advanceTimersByTimeAsync(0);
  expectNoPlaid();
});

it("R08 authenticates before reporting missing server configuration", async () => {
  vi.stubEnv("APP_BASE_URL", undefined);
  vi.resetModules();
  const { POST: unconfigured } = await import("./route");
  mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error: new AuthSessionMissingError() });
  await expectJson(await unconfigured(), 401, {
    ...legacy, code: "UNAUTHENTICATED", message: signInMessage, action: "sign_in", outcome: "not_applied",
  });
  await expectJson(await unconfigured(), 500, {
    error: "Missing Plaid Credentials", code: "INTERNAL_ERROR", message: internalMessage,
    action: "none", outcome: "not_applied",
  });
  expect(mocks.getUser).toHaveBeenCalledTimes(2);
  expectNoPlaid();
});

it("R09 reports an unknown outcome when the provider request deadline expires", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  mocks.linkTokenCreate.mockReturnValueOnce(new Promise(() => {}));
  const response = POST();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.linkTokenCreate).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(LIMITS.request);
  await expectJson(await response, 504, {
    ...legacy, code: "PROVIDER_TIMEOUT", message: "The bank data request timed out.", action: "retry", outcome: "unknown",
  });
  expect(mocks.linkTokenCreate).toHaveBeenCalledOnce();
});

it("R10/R12 omit private provider details from the response and sanitized log", async () => {
  const error = Object.assign(new Error("Synthetic private provider message"), {
    stack: "SYNTHETIC_PRIVATE_STACK",
    response: { status: 502, data: { access_token: "SYNTHETIC_PRIVATE_TOKEN", diagnostic: "private diagnostic" } },
    config: { headers: { "PLAID-SECRET": "SYNTHETIC_PRIVATE_SECRET" } },
  });
  mocks.linkTokenCreate.mockRejectedValueOnce(error);
  await expectJson(await POST(), 500, { ...legacy, code: "INTERNAL_ERROR", message: internalMessage, action: "none" });
  expect(vi.mocked(console.error).mock.calls).toStrictEqual([[
    { event: "plaid_operation_failed", operation: "link_token", code: "UNKNOWN_ERROR", httpStatus: 502 },
  ]]);
});

it("R11 propagates Next.js control flow through authentication, the handler and the outer boundary", async () => {
  const signal = new DynamicServerError("cookies");
  mocks.serverClient.mockRejectedValueOnce(signal);
  await expect(POST()).rejects.toBe(signal);
  expect(console.error).not.toHaveBeenCalled();
  expectNoPlaid();
});
