/**
 * F2.4.6-C Auth Proxy with the INSTALLED @supabase/ssr 0.8.0 + auth-js 2.103.3
 * (no SDK mock). getClaims() with an HS256 session falls back to GET /user;
 * a synthetic Auth endpoint is the global fetch (no network). This proves which
 * failures the installed getClaims RETURNS and which it THROWS, and how the
 * proxy answers each.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest, type NextResponse } from "next/server";
import { LIMITS } from "@/features/plaid/server/deadline";
import { updateSession } from "./proxy";

const COOKIE = "sb-supabase-auth-token"; // storage key for https://supabase.invalid
const USER = { id: "00000000-0000-4000-8000-0000000000b1", aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {}, created_at: new Date(0).toISOString() };
const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const nowSeconds = () => Math.floor(Date.now() / 1000);
function sessionCookie(claims: Record<string, unknown>) {
  const access = `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ sub: USER.id, aud: "authenticated", role: "authenticated", ...claims })}.c2lnbmF0dXJl`;
  const expiresAt = nowSeconds() + 3600;
  return `base64-${Buffer.from(JSON.stringify({ access_token: access, refresh_token: "synthetic-refresh", token_type: "bearer", expires_in: 3600, expires_at: expiresAt, user: USER })).toString("base64url")}`;
}
const UNAVAILABLE = {
  error: "Bank authentication temporarily unavailable", code: "AUTH_UNAVAILABLE",
  message: "Authentication is temporarily unavailable.", action: "retry", outcome: "not_applied",
};

type Answer = () => Promise<Response>;
let userAnswer: Answer;
let calls: string[];
let deny: typeof fetch | undefined;
const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function plaidRequest(cookie: string | null = sessionCookie({ exp: nowSeconds() + 3600 })) {
  const request = new NextRequest("https://bankos.example/api/plaid/sync-all", { method: "POST" });
  if (cookie !== null) request.cookies.set(COOKIE, cookie);
  return request;
}
const forwarded = (response: Response) => response.headers.get("x-middleware-next") === "1";
const deletions = (response: NextResponse) => response.cookies.getAll().filter((c) => c.value === "");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  calls = [];
  userAnswer = json(200, USER);
  deny = vi.mocked(globalThis.fetch).getMockImplementation() as typeof fetch | undefined;
  vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/auth/v1/user")) { calls.push("user"); return userAnswer(); }
    calls.push(`unexpected ${new URL(url).pathname}`);
    throw new Error("unexpected synthetic request");
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(globalThis.fetch).mockImplementation(deny!);
  vi.mocked(console.error).mockRestore();
});

it("PS01 a valid HS256 session is verified through /user and forwarded", async () => {
  const response = await updateSession(plaidRequest());
  expect(forwarded(response)).toBe(true);
  expect(calls).toEqual(["user"]);
  expect(deletions(response)).toEqual([]);
});

it("PS02 no session cookie: getClaims returns no claims and no error; forwarded with no Auth request", async () => {
  const response = await updateSession(plaidRequest(null));
  expect(forwarded(response)).toBe(true);
  expect(calls).toEqual([]);
});

it.each([
  { name: "gateway 503", answer: json(503, { message: "synthetic unavailable" }) },
  { name: "Auth 500 unexpected_failure", answer: json(500, { code: 500, error_code: "unexpected_failure", msg: "synthetic" }) },
  { name: "transport failure", answer: async () => { throw new TypeError("synthetic fetch failed"); } },
])("PS03 a $name is RETURNED by getClaims and answered at once with 503 AUTH_UNAVAILABLE (no forced logout)", async ({ answer }) => {
  userAnswer = answer;
  const started = performance.now();
  const response = await updateSession(plaidRequest());
  expect(performance.now() - started).toBeLessThan(LIMITS.preparation);
  expect(response.status).toBe(503);
  expect(await response.json()).toStrictEqual(UNAVAILABLE);
  expect(calls).toEqual(["user"]);
  expect(deletions(response)).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it("PS04 a confirmed invalid-session rejection (403 bad_jwt) is RETURNED and forwarded: the route decides 401", async () => {
  userAnswer = json(403, { code: 403, error_code: "bad_jwt", msg: "synthetic" });
  const response = await updateSession(plaidRequest());
  expect(forwarded(response)).toBe(true);
  expect(response.status).toBe(200);
  expect(calls).toEqual(["user"]);
});

it("PS05 an access token without exp makes getClaims THROW a plain Error: forwarded, not reported as an outage", async () => {
  const response = await updateSession(plaidRequest(sessionCookie({})));
  expect(forwarded(response)).toBe(true);
  expect(calls).toEqual([]);
  expect(vi.mocked(console.error).mock.calls).toContainEqual([{ event: "plaid_operation_failed", operation: "authenticate", code: "UNKNOWN_ERROR" }]);
});
