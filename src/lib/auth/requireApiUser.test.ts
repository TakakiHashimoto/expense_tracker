import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthApiError, AuthRetryableFetchError, AuthSessionMissingError, type User,
} from "@supabase/supabase-js";
import { DynamicServerError } from "next/dist/client/components/hooks-server-context";
import { DeadlineError, LIMITS, withRouteDeadline } from "@/features/plaid/server/deadline";
import { errorResponse } from "@/app/api/plaid/lib/errorResponse";
import { ApiAuthError, classifyAuthFailure, requireApiUser } from "./requireApiUser";

const createClient = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/server", () => ({ createClient }));

const signIn = { code: "UNAUTHENTICATED", action: "sign_in", outcome: "not_applied" };
const retry = { code: "AUTH_UNAVAILABLE", action: "retry", outcome: "not_applied" };
const unverified = { code: "AUTH_UNVERIFIED", action: "none", outcome: "not_applied" };
const internal = { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied" };

describe("classifyAuthFailure", () => {
  it("A01 classifies a missing session", () => {
    expect(classifyAuthFailure(new AuthSessionMissingError())).toStrictEqual(signIn);
  });

  it.each([
    ["bad_jwt", 401], ["bad_jwt", 403], ["session_not_found", 403], ["session_expired", 403],
    ["refresh_token_not_found", 400], ["refresh_token_already_used", 400], ["user_not_found", 404],
  ] as const)("A02 classifies %s", (code, status) => {
    expect(classifyAuthFailure(new AuthApiError("Session rejected", status, code))).toStrictEqual(signIn);
  });

  it("A03 classifies retryable transport failures", () => {
    expect(classifyAuthFailure(new AuthRetryableFetchError("Offline", 0))).toStrictEqual(retry);
  });

  it.each([429, 500, 502, 503, 504])("A04 applies availability policy to status %i", (status) => {
    const code = status === 429 ? "over_request_rate_limit" : "unexpected_failure";
    expect(classifyAuthFailure(new AuthApiError("Request failed", status, code))).toStrictEqual(retry);
  });

  it.each([
    ["DATABASE_TIMEOUT", retry], ["SYNC_DEADLINE_EXCEEDED", retry],
    ["PROVIDER_TIMEOUT", internal], ["SYNC_PAGINATION_LIMIT", internal],
  ] as const)("A05/A06 classifies deadline %s", (code, expected) => {
    expect(classifyAuthFailure(new DeadlineError(code))).toStrictEqual(expected);
  });

  it.each([400, 403])("A07 leaves unknown Auth API error %i internal", (status) => {
    expect(classifyAuthFailure(new AuthApiError("Unsupported", status, "unrecognized"))).toStrictEqual(internal);
  });

  it("does not diagnose a rejected session from bad_jwt with an unsupported status", () => {
    expect(classifyAuthFailure(new AuthApiError("Unexpected status", 422, "bad_jwt"))).toStrictEqual(internal);
  });

  it.each([new Error(), new TypeError(), null, undefined, "bad_jwt", 403, { name: "AuthApiError" }])(
    "A08 safely classifies unsupported input %#", (error) => {
      expect(classifyAuthFailure(error)).toStrictEqual(internal);
    },
  );
});

const user: User = {
  id: "00000000-0000-4000-8000-000000000001", aud: "authenticated",
  created_at: "2020-01-01T00:00:00Z", app_metadata: {}, user_metadata: {},
};
const getUser = vi.fn();
const client = { auth: { getUser } };
const authenticate = () => withRouteDeadline(false, requireApiUser);

async function authRejection(promise = authenticate()) {
  const result: unknown = await promise.catch((error: unknown) => error);
  assert.instanceOf(result, ApiAuthError);
  return result;
}

beforeEach(() => {
  createClient.mockReset().mockResolvedValue(client);
  getUser.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("requireApiUser", () => {
  it("H01 returns the authenticated user and original client", async () => {
    getUser.mockResolvedValue({ data: { user }, error: null });
    const result = await authenticate();
    expect(createClient).toHaveBeenCalledExactlyOnceWith();
    expect(getUser).toHaveBeenCalledExactlyOnceWith();
    expect(result.supabase).toBe(client);
    expect(result.user).toBe(user);
  });

  it.each([
    ["H02 missing session", new AuthSessionMissingError(), signIn],
    ["H03 transport failure", new AuthRetryableFetchError("Unavailable", 503), retry],
    ["H04 invalid session", new AuthApiError("Expired", 403, "session_expired"), signIn],
  ] as const)("%s retains the SDK error", async (_, cause, expected) => {
    getUser.mockResolvedValue({ data: { user: null }, error: cause });
    const error = await authRejection();
    expect(error.failure).toStrictEqual(expected);
    expect(error.cause).toBe(cause);
  });

  it("H05 rejects an empty authentication result", async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: null });
    expect((await authRejection()).failure).toStrictEqual(internal);
  });

  it.each([
    { label: "undefined user", value: undefined },
    { label: "missing ID", value: {} },
    { label: "name only", value: { name: "Synthetic User" } },
    { label: "empty ID", value: { id: "" } },
    { label: "non-string ID", value: { id: 123 } },
    { label: "malformed UUID", value: { id: "invalid-user-id" } },
    { label: "string", value: "synthetic-user" },
    { label: "array", value: [] },
  ])("H05 rejects a malformed user ($label)", async ({ value }) => {
    getUser.mockResolvedValue({ data: { user: value }, error: null });
    const error = await authRejection();
    expect(error.failure).toStrictEqual(internal);
    expect(error.cause).toBeInstanceOf(Error);
  });

  it("H06 preserves a client construction error", async () => {
    const cause = new Error("Client setup failed");
    createClient.mockImplementation(() => { throw cause; });
    const error = await authRejection();
    expect(error.failure).toStrictEqual(internal);
    expect(error.cause).toBe(cause);
    expect(getUser).not.toHaveBeenCalled();
  });

  it("H07 classifies a rejected getUser promise", async () => {
    const cause = new AuthRetryableFetchError("Transport failed", 0);
    getUser.mockRejectedValue(cause);
    const error = await authRejection();
    expect(error.failure).toStrictEqual(retry);
    expect(error.cause).toBe(cause);
  });

  it("H08 settles the preparation timeout before a late user can authorize the caller", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    let complete!: () => void;
    getUser.mockReturnValue(new Promise((resolve) => {
      complete = () => resolve({ data: { user }, error: null });
    }));
    const onAuthenticated = vi.fn();
    const pending = authenticate().then(onAuthenticated);
    const rejected = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(getUser).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(LIMITS.preparation);
    const error = await rejected;
    assert.instanceOf(error, ApiAuthError);
    expect(error.failure).toStrictEqual(retry);
    assert.instanceOf(error.cause, DeadlineError);
    expect(["DATABASE_TIMEOUT", "SYNC_DEADLINE_EXCEEDED"]).toContain(error.cause.code);
    complete();
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).rejects.toBe(error);
    expect(onAuthenticated).not.toHaveBeenCalled();
  });

  it("H09 gives an SDK error precedence over a returned user", async () => {
    const cause = new AuthSessionMissingError();
    getUser.mockResolvedValue({ data: { user }, error: cause });
    const error = await authRejection();
    expect(error.failure).toStrictEqual(signIn);
    expect(error.cause).toBe(cause);
  });

  it("H10 propagates a Next.js dynamic-rendering signal from client construction", async () => {
    const signal = new DynamicServerError("cookies");
    createClient.mockRejectedValue(signal);
    await expect(authenticate()).rejects.toBe(signal);
  });
});

describe("authentication failure HTTP response", () => {
  it.each([
    ["C01", new AuthSessionMissingError(), 401, signIn, "Please sign in to continue."],
    ["C02", new AuthRetryableFetchError("SYNTHETIC_PRIVATE_TOKEN", 503), 503, retry, "Authentication is temporarily unavailable."],
    ["C03", new Error("SYNTHETIC_INTERNAL_DIAGNOSTIC"), 500, internal, "An unexpected error occurred."],
    ["C04", new AuthApiError("SYNTHETIC_PRIVATE_DIAGNOSTIC", 401, undefined), 500, unverified,
      "Authentication could not be verified. If your session has expired, sign in again."],
  ] as const)("%s returns only public authentication fields", async (_, cause, status, failure, message) => {
    getUser.mockRejectedValue(cause);
    const error = await authRejection();
    expect(error.cause).toBe(cause);
    const legacy = { error: { message: "Failed to create link token" }, success: false } as const;
    const response = errorResponse(error.failure, legacy);
    expect(response.status).toBe(status);
    expect(await response.json()).toStrictEqual({ ...legacy, ...failure, message });
  });
});
