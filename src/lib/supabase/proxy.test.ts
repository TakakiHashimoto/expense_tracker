/**
 * F2.4.6-C Auth Proxy with a synthetic SDK (precise control over what getClaims
 * returns or throws and when setAll runs). The installed-SDK behaviour is
 * covered in proxy.sdk.test.ts. Real deadline machinery, classifier and
 * translator. No network.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  AuthApiError, AuthInvalidJwtError, AuthRetryableFetchError, AuthSessionMissingError, AuthUnknownError,
} from "@supabase/supabase-js";
import { LIMITS } from "@/features/plaid/server/deadline";

const mocks = vi.hoisted(() => ({ createServerClient: vi.fn(), getClaims: vi.fn() }));
vi.mock("@supabase/ssr", () => ({ createServerClient: mocks.createServerClient }));
import { createCookieJournal, updateSession } from "./proxy";

type Write = { name: string; value: string; options?: Record<string, unknown> };
const setAll = (writes: Write[]) => mocks.createServerClient.mock.calls.at(-1)![2].cookies.setAll(writes);
const claims = { data: { claims: { sub: "00000000-0000-4000-8000-0000000000b1" } }, error: null };
const plaidRequest = () => new NextRequest("https://bankos.example/api/plaid/sync-all", { method: "POST" });
const UNAVAILABLE = {
  error: "Bank authentication temporarily unavailable", code: "AUTH_UNAVAILABLE",
  message: "Authentication is temporarily unavailable.", action: "retry", outcome: "not_applied",
};
const forwarded = (response: Response) => response.headers.get("x-middleware-next") === "1";
const logs = () => vi.mocked(console.error).mock.calls;
const SESSION_OPTIONS = { path: "/", sameSite: "lax", httpOnly: false, maxAge: 34_560_000 };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  mocks.createServerClient.mockReturnValue({ auth: { getClaims: mocks.getClaims } });
  mocks.getClaims.mockResolvedValue(claims);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(console.error).mockRestore();
  mocks.createServerClient.mockReset();
  mocks.getClaims.mockReset();
});

it("P01 a valid session is forwarded with no response of the proxy's own", async () => {
  const response = await updateSession(plaidRequest());
  expect(forwarded(response)).toBe(true);
  expect(response.cookies.getAll()).toEqual([]);
  expect(mocks.getClaims).toHaveBeenCalledOnce();
  expect(logs()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { name: "no session (no error)", result: { data: null, error: null } },
  { name: "AuthSessionMissingError", result: { data: null, error: new AuthSessionMissingError() } },
  { name: "invalid refresh token (400 refresh_token_not_found)", result: { data: null, error: new AuthApiError("synthetic", 400, "refresh_token_not_found") } },
  { name: "invalid JWT (403 bad_jwt)", result: { data: null, error: new AuthApiError("synthetic", 403, "bad_jwt") } },
  { name: "ambiguous 401 without a code", result: { data: null, error: new AuthApiError("synthetic", 401, undefined) } },
  { name: "malformed JWT (AuthInvalidJwtError)", result: { data: null, error: new AuthInvalidJwtError("synthetic") } },
  { name: "unknown Auth response (AuthUnknownError)", result: { data: null, error: new AuthUnknownError("synthetic", null) } },
  { name: "unsupported AuthApiError (422)", result: { data: null, error: new AuthApiError("synthetic", 422, "validation_failed") } },
])("P02 $name is not decided by the proxy: forwarded to the route's authoritative authentication", async ({ result }) => {
  mocks.getClaims.mockResolvedValueOnce(result);
  const response = await updateSession(plaidRequest());
  expect(forwarded(response)).toBe(true);
  expect(response.status).toBe(200);
  expect(logs()).toEqual([]);
});

it("P03 the SDK's own sign-out writes for an invalid session are delivered on the forwarded response", async () => {
  const request = plaidRequest();
  request.cookies.set("sb-synthetic-auth-token", "synthetic-stale");
  mocks.getClaims.mockImplementationOnce(async () => {
    setAll([{ name: "sb-synthetic-auth-token", value: "", options: { ...SESSION_OPTIONS, maxAge: 0 } }]);
    return { data: null, error: new AuthApiError("synthetic", 400, "refresh_token_not_found") };
  });
  const response = await updateSession(request);
  expect(forwarded(response)).toBe(true);
  expect(response.cookies.get("sb-synthetic-auth-token")).toMatchObject({ value: "", maxAge: 0, path: "/" });
});

it.each([
  { name: "AuthRetryableFetchError (transport, status 0)", error: new AuthRetryableFetchError("synthetic", 0) },
  { name: "AuthRetryableFetchError (gateway 503)", error: new AuthRetryableFetchError("synthetic", 503) },
  { name: "AuthApiError 500", error: new AuthApiError("synthetic", 500, "unexpected_failure") },
  { name: "AuthApiError 429", error: new AuthApiError("synthetic", 429, "over_request_rate_limit") },
])("P04 a RETURNED confirmed infrastructure failure ($name) -> 503 AUTH_UNAVAILABLE/retry/not_applied", async ({ error }) => {
  mocks.getClaims.mockResolvedValueOnce({ data: null, error });
  const response = await updateSession(plaidRequest());
  expect(response.status).toBe(503);
  expect(forwarded(response)).toBe(false);
  expect(await response.json()).toStrictEqual(UNAVAILABLE);
  expect(response.cookies.getAll()).toEqual([]); // no forced logout, no invented session
  expect(logs()).toStrictEqual([[expect.objectContaining({ event: "plaid_operation_failed", operation: "authenticate" })]]);
});

it("P05 a THROWN confirmed infrastructure failure -> 503 AUTH_UNAVAILABLE", async () => {
  mocks.getClaims.mockRejectedValueOnce(new AuthRetryableFetchError("synthetic", 502));
  const response = await updateSession(plaidRequest());
  expect(response.status).toBe(503);
  expect(await response.json()).toStrictEqual(UNAVAILABLE);
});

it("P06 a THROWN unrecognized failure is not called an outage: forwarded with the SDK's accepted writes", async () => {
  const request = plaidRequest();
  mocks.getClaims.mockImplementationOnce(async () => {
    setAll([{ name: "sb-synthetic-auth-token", value: "synthetic-rotated", options: SESSION_OPTIONS }]);
    throw Object.assign(new Error("SYNTHETIC_PRIVATE_MESSAGE"), { stack: "SYNTHETIC_PRIVATE_STACK" });
  });
  const response = await updateSession(request);
  expect(forwarded(response)).toBe(true);
  expect(request.cookies.get("sb-synthetic-auth-token")?.value).toBe("synthetic-rotated");
  expect(response.cookies.get("sb-synthetic-auth-token")).toMatchObject({ value: "synthetic-rotated", sameSite: "lax", maxAge: 34_560_000 });
  expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation: "authenticate", code: "UNKNOWN_ERROR" }]]);
  expect(JSON.stringify(logs())).not.toContain("SYNTHETIC_PRIVATE");
});

it("P07 the bounded wait expiring -> 503 AUTH_UNAVAILABLE after exactly the preparation budget, no timer residue", async () => {
  mocks.getClaims.mockReturnValueOnce(new Promise(() => {}));
  const pending = updateSession(plaidRequest());
  await vi.advanceTimersByTimeAsync(LIMITS.preparation - 1);
  let settled = false;
  void pending.then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  const response = await pending;
  expect(response.status).toBe(503);
  expect(await response.json()).toStrictEqual(UNAVAILABLE);
  expect(vi.getTimerCount()).toBe(0);
});

it("P08 several setAll batches before a timeout: every accepted write reaches the 503 with its options", async () => {
  mocks.getClaims.mockImplementationOnce(() => {
    setAll([
      { name: "sb-synthetic-auth-token.0", value: "chunk-0", options: SESSION_OPTIONS },
      { name: "sb-synthetic-auth-token.1", value: "chunk-1-old", options: SESSION_OPTIONS },
    ]);
    setAll([
      { name: "sb-synthetic-auth-token.1", value: "chunk-1-new", options: { ...SESSION_OPTIONS, httpOnly: true } },
      { name: "sb-synthetic-auth-token-code-verifier", value: "", options: { ...SESSION_OPTIONS, maxAge: 0 } },
    ]);
    return new Promise(() => {});
  });
  const pending = updateSession(plaidRequest());
  await vi.advanceTimersByTimeAsync(LIMITS.preparation);
  const response = await pending;
  expect(response.status).toBe(503);
  const sent = Object.fromEntries(response.cookies.getAll().map((c) => [c.name, c]));
  expect(Object.keys(sent).sort()).toEqual(["sb-synthetic-auth-token-code-verifier", "sb-synthetic-auth-token.0", "sb-synthetic-auth-token.1"]);
  expect(sent["sb-synthetic-auth-token.0"]).toMatchObject({ value: "chunk-0", sameSite: "lax", maxAge: 34_560_000 });
  expect(sent["sb-synthetic-auth-token.1"]).toMatchObject({ value: "chunk-1-new", httpOnly: true });
  expect(sent["sb-synthetic-auth-token-code-verifier"]).toMatchObject({ value: "", maxAge: 0 });
});

it("P09 several setAll batches on the forwarded path: a later batch does not drop an earlier one", async () => {
  const request = plaidRequest();
  mocks.getClaims.mockImplementationOnce(async () => {
    setAll([{ name: "sb-a", value: "a1", options: { ...SESSION_OPTIONS, httpOnly: true } }, { name: "sb-b", value: "b1", options: SESSION_OPTIONS }]);
    setAll([{ name: "sb-b", value: "b2", options: SESSION_OPTIONS }, { name: "sb-c", value: "c1", options: SESSION_OPTIONS }]);
    return claims;
  });
  const response = await updateSession(request);
  expect(forwarded(response)).toBe(true);
  const sent = Object.fromEntries(response.cookies.getAll().map((c) => [c.name, c]));
  expect(Object.keys(sent).sort()).toEqual(["sb-a", "sb-b", "sb-c"]);
  expect(sent["sb-a"]).toMatchObject({ value: "a1", httpOnly: true });
  expect(sent["sb-b"]).toMatchObject({ value: "b2" });
  expect(sent["sb-c"]).toMatchObject({ value: "c1" });
  // Downstream handlers see the latest values.
  expect(["sb-a", "sb-b", "sb-c"].map((name) => request.cookies.get(name)?.value)).toEqual(["a1", "b2", "c1"]);
});

it("P10 a rotation accepted before a RETURNED infrastructure failure reaches the browser on the 503", async () => {
  mocks.getClaims.mockImplementationOnce(async () => {
    setAll([{ name: "sb-synthetic-auth-token", value: "synthetic-rotated", options: SESSION_OPTIONS }]);
    return { data: null, error: new AuthRetryableFetchError("synthetic", 0) };
  });
  const response = await updateSession(plaidRequest());
  expect(response.status).toBe(503);
  expect(response.cookies.get("sb-synthetic-auth-token")).toMatchObject({ value: "synthetic-rotated", maxAge: 34_560_000 });
});

it.each(["timeout", "returned failure"] as const)("P11 after the proxy answered (%s), a late setAll cannot mutate request or response", async (mode) => {
  const journal = createCookieJournal();
  const request = plaidRequest();
  let lateWrite!: () => void;
  mocks.getClaims.mockImplementationOnce(() => {
    const client = mocks.createServerClient.mock.calls.at(-1)![2];
    lateWrite = () => client.cookies.setAll([{ name: "sb-late", value: "late", options: SESSION_OPTIONS }]);
    return mode === "timeout" ? new Promise(() => {}) : Promise.resolve({ data: null, error: new AuthRetryableFetchError("synthetic", 0) });
  });
  const pending = updateSession(request, journal);
  await vi.advanceTimersByTimeAsync(LIMITS.preparation);
  const response = await pending;
  expect(response.status).toBe(503);
  lateWrite();
  expect(journal.lateWrites).toBe(1);
  expect(request.cookies.get("sb-late")).toBeUndefined();
  expect(response.cookies.get("sb-late")).toBeUndefined();
});

it("P12 non-Plaid pages keep their behaviour: a returned Auth outage does not turn a page into a 503", async () => {
  mocks.getClaims.mockResolvedValueOnce({ data: null, error: new AuthRetryableFetchError("synthetic", 503) });
  const response = await updateSession(new NextRequest("https://bankos.example/dashboard"));
  expect(forwarded(response)).toBe(true);
  expect(logs()).toEqual([]);
});

it("P13 non-Plaid pages: refreshed cookies still reach request and response", async () => {
  const request = new NextRequest("https://bankos.example/dashboard");
  mocks.getClaims.mockImplementationOnce(async () => {
    setAll([{ name: "sb-synthetic-auth-token", value: "synthetic-refreshed", options: SESSION_OPTIONS }]);
    return claims;
  });
  const response = await updateSession(request);
  expect(request.cookies.get("sb-synthetic-auth-token")?.value).toBe("synthetic-refreshed");
  expect(response.cookies.get("sb-synthetic-auth-token")?.value).toBe("synthetic-refreshed");
});

it("P14 the Plaid webhook bypasses session handling entirely", async () => {
  const response = await updateSession(new NextRequest("https://bankos.example/api/plaid/webhook", { method: "POST" }));
  expect(forwarded(response)).toBe(true);
  expect(mocks.createServerClient).not.toHaveBeenCalled();
  expect(mocks.getClaims).not.toHaveBeenCalled();
});
