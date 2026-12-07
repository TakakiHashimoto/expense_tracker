import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ createServerClient: vi.fn(), getClaims: vi.fn() }));
vi.mock("@supabase/ssr", () => ({ createServerClient: mocks.createServerClient }));
import { updateSession } from "@/lib/supabase/proxy";
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  mocks.createServerClient.mockReturnValue({ auth: { getClaims: mocks.getClaims } });
  mocks.getClaims.mockResolvedValue({ data: { claims: { sub: "synthetic-user" } }, error: null });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
it("D47 signed webhook authentication remains in its handler without a user-session lookup", async () => {
  const response = await updateSession(new NextRequest("https://bankos.example/api/plaid/webhook"));
  expect(response.headers.get("x-middleware-next")).toBe("1");
  expect(mocks.createServerClient).not.toHaveBeenCalled();
});
it("D31 bounds the pre-handler Plaid Auth wait and returns a sanitized retryable failure", async () => {
  mocks.getClaims.mockImplementationOnce(() => new Promise(() => {}));
  const pending = updateSession(new NextRequest("https://bankos.example/api/plaid/sync-all"));
  await vi.advanceTimersByTimeAsync(4000);
  const response = await pending;
  expect(response.status).toBe(503);
  // F2.4.6: legacy error kept; the shared contract fields are additive.
  expect(await response.json()).toEqual({
    error: "Bank authentication temporarily unavailable", code: "AUTH_UNAVAILABLE",
    message: "Authentication is temporarily unavailable.", action: "retry", outcome: "not_applied",
  });
  expect(response.headers.get("x-middleware-next")).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
it("D47 successful Plaid session refresh preserves both request and response cookies", async () => {
  const request = new NextRequest("https://bankos.example/api/plaid/sync-all");
  mocks.getClaims.mockImplementationOnce(async () => {
    mocks.createServerClient.mock.calls[0][2].cookies.setAll([{ name: "synthetic-session", value: "synthetic-refreshed", options: { httpOnly: true } }]);
    return { data: { claims: { sub: "synthetic-user" } }, error: null };
  });
  const response = await updateSession(request);
  expect(request.cookies.get("synthetic-session")?.value).toBe("synthetic-refreshed");
  expect(response.cookies.get("synthetic-session")?.value).toBe("synthetic-refreshed");
  expect(mocks.getClaims).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it("M2 a late SDK setAll after the proxy timed out cannot mutate the handed-off request or response", async () => {
  const { createCookieJournal } = await import("@/lib/supabase/proxy");
  const journal = createCookieJournal();
  const request = new NextRequest("https://bankos.example/api/plaid/sync-all");
  mocks.getClaims.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => {
    mocks.createServerClient.mock.calls[0][2].cookies.setAll([{ name: "synthetic-session", value: "synthetic-late", options: {} }]);
    resolve({ data: null, error: null });
  }, 5000)));
  const pending = updateSession(request, journal);
  await vi.advanceTimersByTimeAsync(4000);
  const response = await pending;
  expect(response.status).toBe(503);
  await vi.advanceTimersByTimeAsync(1000);
  expect(journal.lateWrites).toBe(1);
  expect(request.cookies.get("synthetic-session")).toBeUndefined();
  expect(response.cookies.get("synthetic-session")).toBeUndefined();
});
it("M2 cookies handed to setAll before the timeout are forwarded on the 503 (no forced logout, no invented session)", async () => {
  const request = new NextRequest("https://bankos.example/api/plaid/sync-all");
  mocks.getClaims.mockImplementationOnce(() => {
    mocks.createServerClient.mock.calls[0][2].cookies.setAll([{ name: "synthetic-session", value: "synthetic-rotated", options: { httpOnly: true } }]);
    return new Promise(() => {});
  });
  const pending = updateSession(request);
  await vi.advanceTimersByTimeAsync(4000);
  const response = await pending;
  expect(response.status).toBe(503);
  expect(response.cookies.get("synthetic-session")?.value).toBe("synthetic-rotated");
  expect(vi.getTimerCount()).toBe(0);
});
