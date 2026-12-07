import { assert, describe, expect, it, vi } from "vitest";
import {
  AuthApiError, AuthRetryableFetchError, AuthSessionMissingError, AuthUnknownError, createClient,
} from "@supabase/supabase-js";
import { deadlineFetch, preparation, withRouteDeadline } from "@/features/plaid/server/deadline";
import { ApiAuthError, classifyAuthFailure, requireApiUser } from "./requireApiUser";

const serverClient = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/server", () => ({ createClient: serverClient }));
const fixtureUser = {
  id: "00000000-0000-4000-8000-000000000001", aud: "authenticated", app_metadata: {}, user_metadata: {},
};

// Same session-loading mode as the server client, with local storage and fetch.
function sdk(fetcher: typeof fetch, state: "active" | "expired" | "missing" = "active") {
  const storageKey = "fixture-session";
  const storage = new Map<string, string>();
  if (state !== "missing") {
    storage.set(storageKey, JSON.stringify({
      access_token: "synthetic-access", refresh_token: "synthetic-refresh",
      expires_at: Math.floor(Date.now() / 1000) + (state === "expired" ? -60 : 3600),
      user: fixtureUser,
    }));
  }
  return createClient("https://fixture.invalid", "fixture-key", {
    global: { fetch: fetcher },
    auth: {
      persistSession: true, autoRefreshToken: false, detectSessionInUrl: false, storageKey,
      storage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => { storage.set(key, value); },
        removeItem: (key) => { storage.delete(key); },
      },
    },
  }).auth;
}

async function userError(auth: ReturnType<typeof sdk>) {
  const { data, error } = await auth.getUser();
  expect(data.user).toBeNull();
  assert.isNotNull(error);
  return error;
}

describe("installed Auth SDK getUser()", () => {
  it("reports a missing local session without issuing a request", async () => {
    const transport = vi.fn<typeof fetch>();
    const error = await userError(sdk(transport, "missing"));
    expect(transport).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(AuthSessionMissingError);
    expect(classifyAuthFailure(error).code).toBe("UNAUTHENTICATED");
  });

  it.each([
    { status: 403, code: "bad_jwt", type: AuthApiError, expected: "UNAUTHENTICATED" },
    { status: 403, code: "session_not_found", type: AuthSessionMissingError, expected: "UNAUTHENTICATED" },
    { status: 403, code: "insufficient_aal", type: AuthApiError, expected: "INTERNAL_ERROR" },
    { status: 429, code: "over_request_rate_limit", type: AuthApiError, expected: "AUTH_UNAVAILABLE" },
    { status: 500, code: "unexpected_failure", type: AuthApiError, expected: "AUTH_UNAVAILABLE" },
    { status: 503, code: "unexpected_failure", type: AuthRetryableFetchError, expected: "AUTH_UNAVAILABLE" },
    { status: 500, code: "bad_jwt", type: AuthApiError, expected: "AUTH_UNAVAILABLE" },
    { status: 429, code: "bad_jwt", type: AuthApiError, expected: "AUTH_UNAVAILABLE" },
  ] as const)("classifies /user HTTP $status with code $code", async ({ status, code, type, expected }) => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code, message: "Denied" }, {
      status, headers: { "X-Supabase-Api-Version": "2024-01-01" },
    }));
    const error = await userError(sdk(transport));
    expect(transport.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(["/auth/v1/user"]);
    expect(error).toBeInstanceOf(type);
    expect(error.code).toBe(type === AuthApiError ? code : undefined);
    const actions = { AUTH_UNAVAILABLE: "retry", UNAUTHENTICATED: "sign_in", INTERNAL_ERROR: "none" };
    expect(classifyAuthFailure(error)).toStrictEqual({ code: expected, action: actions[expected], outcome: "not_applied" });
  });

  it.each(["Invalid JWT: token is expired", "Invalid API key"])(
    "leaves a code-less /user 401 unverified regardless of its message (%s)", async (msg) => {
      const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(
        { code: 401, msg }, { status: 401 },
      ));
      const error = await userError(sdk(transport));
      expect(error).toBeInstanceOf(AuthApiError);
      expect(error.status).toBe(401);
      expect(error.code).toBeUndefined();
      expect(classifyAuthFailure(error)).toStrictEqual({
        code: "AUTH_UNVERIFIED", action: "none", outcome: "not_applied",
      });
    },
  );

  it.each(["refresh_token_not_found", "refresh_token_already_used"])(
    "requires sign-in after an expired session's refresh fails with %s", async (code) => {
      const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(
        { error_code: code, msg: "Invalid Refresh Token" }, { status: 400 },
      ));
      const auth = sdk(transport, "expired");
      const error = await userError(auth);
      expect(error).toBeInstanceOf(AuthApiError);
      expect(error.code).toBe(code);
      expect((await userError(auth))).toBeInstanceOf(AuthSessionMissingError);
      expect(transport.mock.calls.map(([url]) => new URL(String(url)).search)).toEqual(["?grant_type=refresh_token"]);
      expect(classifyAuthFailure(error)).toStrictEqual({ code: "UNAUTHENTICATED", action: "sign_in", outcome: "not_applied" });
    },
  );

  it("refreshes an expired access token and obtains the user from the Auth API", async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
        access_token: "synthetic-renewed", refresh_token: "synthetic-next", expires_in: 3600, user: fixtureUser,
      }))
      .mockResolvedValueOnce(Response.json(fixtureUser));
    const result = await sdk(transport, "expired").getUser();
    expect(result.error).toBeNull();
    expect(result.data.user).toStrictEqual(fixtureUser);
    expect(transport.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/auth/v1/token", "/auth/v1/user",
    ]);
  });

  it("rejects an SDK-decoded HTTP 200 response with no user ID", async () => {
    const payload = { name: "Synthetic User" };
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(payload));
    const auth = sdk(transport);
    const lookup = vi.spyOn(auth, "getUser");
    serverClient.mockResolvedValueOnce({ auth });
    const result: unknown = await withRouteDeadline(false, requireApiUser).catch((error: unknown) => error);
    expect(lookup).toHaveBeenCalledExactlyOnceWith();
    await expect(lookup.mock.results[0].value).resolves.toStrictEqual({ data: { user: payload }, error: null });
    assert.instanceOf(result, ApiAuthError);
    expect(result.failure).toStrictEqual({ code: "INTERNAL_ERROR", action: "none", outcome: "not_applied" });
  });

  it("wraps a failed bounded fetch as a retryable SDK error", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError("Synthetic transport failure"));
      const error = await withRouteDeadline(false, () => preparation(() => userError(sdk(deadlineFetch))));
      expect(error).toBeInstanceOf(AuthRetryableFetchError);
      expect(error.status).toBe(0);
      expect(error.message).toBe("Database transport failed");
      expect(classifyAuthFailure(error).code).toBe("AUTH_UNAVAILABLE");
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    { status: 403, type: AuthUnknownError, expected: "INTERNAL_ERROR" },
    { status: 200, type: AuthRetryableFetchError, expected: "AUTH_UNAVAILABLE" },
  ])("handles unreadable JSON on HTTP $status", async ({ status, type, expected }) => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response("invalid JSON", { status }));
    const error = await userError(sdk(transport));
    expect(error).toBeInstanceOf(type);
    expect(classifyAuthFailure(error).code).toBe(expected);
  });
});
