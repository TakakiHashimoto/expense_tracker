/**
 * F1.8 A1: late Auth refresh retries after the proxy's bounded wait.
 *
 * Real @supabase/ssr + auth-js (no SDK mock), real updateSession and the real
 * deadlineFetch. Only the transport below deadlineFetch (globalThis.fetch,
 * already network-denied by tests/setup.ts) is replaced by a synthetic GoTrue.
 * Real timers: the SDK's own retry horizon (30 s) is observed, not simulated,
 * because fake timers would not carry the AsyncLocalStorage dispatch context.
 *
 * Evidence levels (F1.8.1 A1 wording; the same numbering is used in H16):
 *   (1) SDK retry scheduling          - observed here (deadlineFetch entries after the response)
 *   (2) custom fetch invocation       - observed here (deadlineFetch wrapper trace)
 *   (3) request leaves the process    - observed here at globalThis.fetch (in H16: arrival at the gateway)
 *   (4) actual GoTrue execution       - NOT observable here: the transport below is a synthetic stand-in,
 *                                       so its answers are not GoTrue executions (H16 covers it over HTTP)
 *   (5) database token rotation       - NOT observable here (H16 reads GoTrue's refresh-token rows)
 *   (6) cookie callback               - observed here (cookie journal late writes)
 *   (7) browser cookie delivery       - observed here (Set-Cookie on the proxy response)
 * A synthetic 503 (here from the stand-in, in H16 from the fault-injection gateway) is a level-3 event
 * that was answered without any GoTrue execution. Already-dispatched attempts whose outcome the proxy
 * did not wait for are distinct from new late dispatch, which must be zero.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const trace = vi.hoisted(() => ({ invocations: [] as Array<{ at: number; path: string }> }));
vi.mock("@/features/plaid/server/deadline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/plaid/server/deadline")>();
  const t0 = () => performance.now();
  return {
    ...actual,
    // Records entry into the custom fetch (level 2), then delegates unchanged.
    deadlineFetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      trace.invocations.push({ at: t0(), path: new URL(url).pathname + new URL(url).search });
      return actual.deadlineFetch(input, init);
    }) as typeof fetch,
  };
});
import { updateSession, createCookieJournal } from "@/lib/supabase/proxy";

const COOKIE = "sb-supabase-auth-token"; // storage key for https://supabase.invalid
const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (sub: string, exp: number) => `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ sub, exp, aud: "authenticated", role: "authenticated", session_id: "s-1" })}.c3ludGhldGlj`;
const user = { id: "00000000-0000-4000-8000-000000000001", aud: "authenticated", role: "authenticated", email: "a1@f18.invalid" };
const session = (access: string, refresh: string, exp: number) => ({ access_token: access, refresh_token: refresh, token_type: "bearer", expires_in: 240, expires_at: exp, user });
const cookieValue = (s: unknown) => "base64-" + b64url(s);

type Phase = "down" | "restored";
let phase: Phase = "down";
const dispatches: Array<{ at: number; path: string; phase: Phase; status: number }> = [];
let rotations = 0;

beforeEach(() => {
  trace.invocations.length = 0; dispatches.length = 0; rotations = 0; phase = "down";
  vi.spyOn(console, "error").mockImplementation(() => {});
  // Synthetic stand-in for GoTrue at the process transport (level 3; not a GoTrue execution).
  // A refresh that leaves the process while Auth is restored "rotates" in the stand-in:
  // exactly what a hidden late dispatch would cause at levels 4-5 in a real deployment.
  vi.mocked(globalThis.fetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const path = url.pathname + url.search;
    const record = (status: number) => { dispatches.push({ at: performance.now(), path, phase, status }); return status; };
    if (path.endsWith("/token?grant_type=refresh_token")) {
      if (phase === "down") return Response.json({ code: 503, error_code: "unexpected_failure", msg: "synthetic unavailable" }, { status: record(503) });
      rotations += 1;
      const exp = Math.floor(Date.now() / 1000) + 240;
      return Response.json(session(jwt(user.id, exp), `rotated-${rotations}`, exp), { status: record(200) });
    }
    if (path.endsWith("/user")) return Response.json(user, { status: record(200) });
    return Response.json({}, { status: record(404) });
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const expiredCookie = () => {
  const exp = Math.floor(Date.now() / 1000) - 60;
  return cookieValue(session(jwt(user.id, exp), "original-refresh", exp));
};
const request = (value: string) => new NextRequest("https://bankos.example/api/plaid/link-token", { method: "POST", headers: { cookie: `${COOKIE}=${value}` } });

it("A1 after the proxy's 503, SDK retries keep invoking the custom fetch but nothing is dispatched; Auth restored meanwhile is never touched", async () => {
  const value = expiredCookie();
  const journal = createCookieJournal();
  const t0 = performance.now();
  const response = await updateSession(request(value), journal);
  const respondedAt = performance.now();
  phase = "restored"; // Auth is available again immediately after the proxy's response.
  expect(response.status).toBe(503);
  // F2.4.6: legacy error kept; the shared contract fields are additive.
  expect(await response.json()).toEqual({
    error: "Bank authentication temporarily unavailable", code: "AUTH_UNAVAILABLE",
    message: "Authentication is temporarily unavailable.", action: "retry", outcome: "not_applied",
  });
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(respondedAt - t0).toBeGreaterThanOrEqual(3_990);
  expect(respondedAt - t0).toBeLessThan(4_600);

  // Observe the SDK's own retry horizon (AUTO_REFRESH_TICK_DURATION_MS = 30 s from the first attempt).
  await new Promise((resolve) => setTimeout(resolve, 31_000 - (performance.now() - t0)));

  const rel = (at: number) => Math.round(at - t0);
  const before = trace.invocations.filter((i) => i.at < respondedAt);
  const late = trace.invocations.filter((i) => i.at >= respondedAt);
  const lateDispatch = dispatches.filter((d) => d.at >= respondedAt);
  const evidence = {
    respondedAtMs: rel(respondedAt),
    invocationsBeforeResponse: before.map((i) => ({ atMs: rel(i.at), path: i.path })),
    invocationsAfterResponse: late.map((i) => ({ atMs: rel(i.at), path: i.path })),
    dispatches: dispatches.map((d) => ({ atMs: rel(d.at), path: d.path, phase: d.phase, status: d.status })),
    lateCookieCallbacks: journal.lateWrites, rotations,
  };
  console.log(`A1-EVIDENCE ${JSON.stringify(evidence)}`);

  // (1)+(2) The SDK DID keep its retry schedule after the response and invoked the custom fetch.
  expect(before.every((i) => i.path.endsWith("/token?grant_type=refresh_token"))).toBe(true);
  expect(before.length).toBe(5);                     // 0, 200, 600, 1400, 3000 ms
  expect(late.length).toBe(3);                       // ~6200, ~12600, ~25400 ms
  expect(late.every((i) => i.path.endsWith("/token?grant_type=refresh_token"))).toBe(true);
  for (const [i, expected] of [6_200, 12_600, 25_400].entries()) {
    expect(rel(late[i].at)).toBeGreaterThanOrEqual(expected - 50);
    expect(rel(late[i].at)).toBeLessThan(expected + 1_000);
  }
  // (3) No late invocation left the process. Every dispatch happened before the response, while Auth was down,
  // and was answered by the stand-in's synthetic 503 (no GoTrue execution, level 4).
  expect(lateDispatch).toEqual([]);
  expect(dispatches.map((d) => [d.phase, d.status])).toEqual(Array(5).fill(["down", 503]));
  // (4)/(5) stand-in only: nothing could have rotated. (6) no late cookie callback. (7) no Set-Cookie (asserted above).
  expect(rotations).toBe(0);
  expect(journal.lateWrites).toBe(0);

  // A NEW browser request with the unchanged cookie: refresh is dispatched once, rotates, and reaches the browser.
  const next = await updateSession(request(value));
  expect(next.headers.get("x-middleware-next")).toBe("1");
  expect(dispatches.filter((d) => d.at >= respondedAt).map((d) => [d.path.replace(/^.*\/auth\/v1/, ""), d.status]))
    .toEqual([["/token?grant_type=refresh_token", 200], ["/user", 200]]);
  expect(rotations).toBe(1);
  const set = next.cookies.get(COOKIE)?.value;
  expect(set).toBeDefined();
  expect(set).not.toBe(value);
  expect(JSON.parse(Buffer.from(set!.slice("base64-".length), "base64url").toString()).refresh_token).toBe("rotated-1");
}, 60_000);
