/**
 * M2 regression with the INSTALLED @supabase/ssr + auth-js (no SDK mocks).
 * A synthetic Auth server is injected as global fetch (no network). It honours
 * the request AbortSignal like real fetch. Time: fake setTimeout/performance.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const jar = vi.hoisted(() => ({ cookies: new Map<string, { value: string; options?: Record<string, unknown> }>(), sets: [] as Array<{ name: string; value: string; options?: Record<string, unknown> }> }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => [...jar.cookies.entries()].map(([name, { value }]) => ({ name, value })),
    set: (name: string, value: string, options?: Record<string, unknown>) => { jar.sets.push({ name, value, options }); jar.cookies.set(name, { value, options }); },
  }),
}));
import { updateSession, createCookieJournal } from "@/lib/supabase/proxy";
import { createClient } from "@/lib/supabase/server";
import { grabUser } from "@/lib/getUser";
import { withRouteDeadline, preparation, DeadlineError, LIMITS } from "@/features/plaid/server/deadline";

const COOKIE = "sb-supabase-auth-token";
const b64url = (value: string) => Buffer.from(value).toString("base64url");
const jwt = (exp: number) => `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify({ sub: "synthetic-user", aud: "authenticated", role: "authenticated", exp }))}.c2lnbmF0dXJl`;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const user = { id: "synthetic-user", aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {}, created_at: new Date(0).toISOString() };
function sessionCookie(refreshToken = "synthetic-original-refresh") {
  const session = { access_token: jwt(nowSeconds() - 100), refresh_token: refreshToken, token_type: "bearer", expires_in: 3600, expires_at: nowSeconds() - 100, user };
  return `base64-${b64url(JSON.stringify(session))}`;
}
const decode = (value: string) => value.startsWith("base64-") ? JSON.parse(Buffer.from(value.slice(7), "base64url").toString()) : null;

type Mode = "ok" | "hang" | "retryable" | "rejected";
let modes: { token: Mode; user: Mode };
let calls: string[];
function respond(mode: Mode, body: unknown, signal: AbortSignal | undefined | null) {
  if (mode === "hang") {
    return new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }));
  }
  if (mode === "retryable") return Promise.resolve(new Response('{"message":"synthetic unavailable"}', { status: 503, headers: { "content-type": "application/json" } }));
  if (mode === "rejected") return Promise.resolve(new Response('{"code":400,"error_code":"refresh_token_not_found","msg":"Invalid Refresh Token"}', { status: 400, headers: { "content-type": "application/json" } }));
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  jar.cookies.clear(); jar.sets.length = 0;
  modes = { token: "ok", user: "ok" };
  calls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const signal = init?.signal;
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    if (url.includes("/auth/v1/token")) {
      calls.push("token");
      return respond(modes.token, { access_token: jwt(nowSeconds() + 3600), refresh_token: "synthetic-rotated-refresh", token_type: "bearer", expires_in: 3600, expires_at: nowSeconds() + 3600, user }, signal);
    }
    if (url.includes("/auth/v1/user")) { calls.push("user"); return respond(modes.user, user, signal); }
    throw new Error(`unexpected synthetic request ${url}`);
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const plaidRequest = () => {
  const request = new NextRequest("https://bankos.example/api/plaid/sync-all");
  request.cookies.set(COOKIE, sessionCookie());
  return request;
};
const rotated = (cookies: Array<{ name: string; value: string }>) => cookies.filter((c) => c.name === COOKIE).map((c) => decode(c.value)?.refresh_token);

it("M2 existing successful SSR refresh still updates request and response cookies (installed SDK)", async () => {
  const request = plaidRequest();
  const response = await updateSession(request);
  expect(response.headers.get("x-middleware-next")).toBe("1");
  expect(rotated(response.cookies.getAll())).toEqual(["synthetic-rotated-refresh"]);
  expect(decode(request.cookies.get(COOKIE)!.value).refresh_token).toBe("synthetic-rotated-refresh");
  expect(calls).toEqual(["token", "user"]);
});
it("M2 a refresh accepted before the timeout reaches the browser even when the later /user call times out", async () => {
  modes.user = "hang";
  const journal = createCookieJournal();
  const pending = updateSession(plaidRequest(), journal);
  await vi.advanceTimersByTimeAsync(LIMITS.preparation);
  const response = await pending;
  expect(response.status).toBe(503);
  expect(response.headers.get("x-middleware-next")).toBeNull();
  // The rotated session is forwarded; nothing is deleted or invented.
  expect(rotated(response.cookies.getAll())).toEqual(["synthetic-rotated-refresh"]);
  expect(response.cookies.getAll().every((c) => c.value !== "")).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(calls).toEqual(["token", "user"]); // no late guarded dispatch
  expect(journal.lateWrites).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
it("M2 refresh response loss: no session is manufactured, nothing is deleted, nothing is dispatched later", async () => {
  modes.token = "hang";
  const pending = updateSession(plaidRequest());
  await vi.advanceTimersByTimeAsync(LIMITS.preparation);
  const response = await pending;
  expect(response.status).toBe(503);
  expect(response.cookies.getAll()).toEqual([]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(calls).toEqual(["token"]);
  expect(vi.getTimerCount()).toBe(0);
});
it("M2 a retryable Auth failure never deletes the session; the residual SDK backoff cannot dispatch after the timeout", async () => {
  modes.token = "retryable";
  const pending = updateSession(plaidRequest());
  await vi.advanceTimersByTimeAsync(LIMITS.preparation);
  const response = await pending;
  const tokenCalls = calls.filter((c) => c === "token").length;
  expect(tokenCalls).toBeGreaterThan(1);
  expect(response.cookies.getAll().filter((c) => c.value === "")).toEqual([]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(calls.filter((c) => c === "token").length).toBe(tokenCalls);
  expect(vi.getTimerCount()).toBe(0);
});
it("M2 a confirmed Auth rejection is the SDK's own sign-out, delivered on the normal path (not caused by a timeout)", async () => {
  modes.token = "rejected";
  const response = await updateSession(plaidRequest());
  expect(response.headers.get("x-middleware-next")).toBe("1");
  expect(response.cookies.getAll().filter((c) => c.name === COOKIE).map((c) => c.value)).toEqual([""]);
  expect(calls).toEqual(["token"]);
});
it("M2 route handler: rotated cookies are written to Next's cookie store before the preparation timeout (merged into any returned response)", async () => {
  modes.user = "hang";
  jar.cookies.set(COOKIE, { value: sessionCookie() });
  const result = withRouteDeadline(false, () => preparation(async () => grabUser(await createClient()))).catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(LIMITS.preparation);
  expect(await result).toBeInstanceOf(DeadlineError);
  expect(jar.sets.map((s) => decode(s.value)?.refresh_token)).toEqual(["synthetic-rotated-refresh"]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(calls).toEqual(["token", "user"]);
  expect(jar.sets).toHaveLength(1); // no late write, no deletion
  expect(vi.getTimerCount()).toBe(0);
});
it("M2 no lock or timer residue: a following request with a new client completes normally", async () => {
  modes.user = "hang";
  const first = updateSession(plaidRequest());
  await vi.advanceTimersByTimeAsync(LIMITS.preparation);
  expect((await first).status).toBe(503);
  modes.user = "ok";
  const second = await updateSession(plaidRequest());
  expect(second.headers.get("x-middleware-next")).toBe("1");
  expect(rotated(second.cookies.getAll())).toEqual(["synthetic-rotated-refresh"]);
  expect(vi.getTimerCount()).toBe(0);
});
