/**
 * F2.4.6-D Route-root error boundary. Real withRouteDeadline (fake timers and
 * performance clock), translator and logging; synthetic handlers only.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";
import { redirect } from "next/navigation";
import { DynamicServerError } from "next/dist/client/components/hooks-server-context";
import { DeadlineError, LIMITS, WebhookVerificationUnavailable } from "@/features/plaid/server/deadline";
import { DatabaseOutcomeUnconfirmedError } from "@/features/plaid/server/rowResponse";
import type { PlaidOperation } from "@/features/plaid/server/errors";
import { RequestBodyError } from "./requestBody";
import { withPlaidErrorBoundary } from "./error-boundary";

const LEGACY = "Bank connection request failed";
const DEADLINE_MESSAGE = "The request did not complete in time.";
const UNCONFIRMED = "Bank connection outcome is unconfirmed. Check your dashboard before reconnecting.";
const SENTINEL = "SYNTHETIC_PRIVATE_DETAIL";

const hang = () => new Promise<Response>(() => {});
async function expectJson(response: Response, status: number, body: unknown) {
  expect(response.status).toBe(status);
  const text = await response.text();
  expect(text).not.toContain(SENTINEL);
  expect(JSON.parse(text)).toStrictEqual(body);
}
async function afterRouteDeadline(operation: PlaidOperation, handler: () => Promise<Response> = hang) {
  const pending = withPlaidErrorBoundary(operation, handler)();
  await vi.advanceTimersByTimeAsync(operation === "webhook" ? LIMITS.webhook.route : LIMITS.route);
  return pending;
}
const logs = () => vi.mocked(console.error).mock.calls;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(console.error).mockRestore();
});

it("B01 the handler's own response before the deadline is returned unchanged, whatever its status", async () => {
  const own = NextResponse.json({ error: "handler", code: "SYNC_ALREADY_IN_PROGRESS" }, { status: 409 });
  expect(await withPlaidErrorBoundary("sync_transactions", async () => own)()).toBe(own);
  expect(logs()).toEqual([]);
});

it("B02 a response produced inside the response margin is still accepted", async () => {
  const own = NextResponse.json({ ok: true });
  const handler = () => new Promise<Response>((resolve) => setTimeout(() => resolve(own), LIMITS.route - 1));
  expect(await afterRouteDeadline("sync_all", handler)).toBe(own);
});

it.each(["link_token", "add_account", "update_link_token"] as const)(
  "B03 %s with no response by the route deadline -> 504 REQUEST_DEADLINE_EXCEEDED/retry with no outcome claim",
  async (operation) => {
    await expectJson(await afterRouteDeadline(operation), 504, {
      error: LEGACY, code: "REQUEST_DEADLINE_EXCEEDED", message: DEADLINE_MESSAGE, action: "retry",
    });
    expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation, code: "SYNC_DEADLINE_EXCEEDED" }]]);
  },
);

it.each(["sync_transactions", "refresh_accounts", "sync_all"] as const)(
  "B04 %s with no response by the route deadline -> 504 check_status/unknown (a commit may already have happened)",
  async (operation) => {
    await expectJson(await afterRouteDeadline(operation), 504, {
      error: LEGACY, code: "REQUEST_DEADLINE_EXCEEDED", message: DEADLINE_MESSAGE, action: "check_status", outcome: "unknown",
    });
  },
);

it("B05 exchange with no response by the route deadline keeps connection uncertainty: CONNECTION_OUTCOME_UNCONFIRMED/check_status", async () => {
  await expectJson(await afterRouteDeadline("exchange"), 503, {
    error: UNCONFIRMED, code: "CONNECTION_OUTCOME_UNCONFIRMED", message: UNCONFIRMED, action: "check_status", outcome: "unknown",
  });
});

it.each(["PROVIDER_TIMEOUT", "DATABASE_TIMEOUT", "SYNC_DEADLINE_EXCEEDED"] as const)(
  "B06 a %s DeadlineError escaping while route time remains is context-free: INTERNAL_ERROR, never a provider timeout or an invented outcome",
  async (code) => {
    const response = await withPlaidErrorBoundary("sync_all", async () => { throw new DeadlineError(code); })();
    await expectJson(response, 500, { error: LEGACY, code: "INTERNAL_ERROR", message: "An unexpected error occurred.", action: "none" });
  },
);

it("B06b an escaped DeadlineError after the route deadline has passed is the route deadline", async () => {
  const handler = () => new Promise<Response>((_, reject) => setTimeout(() => reject(new DeadlineError("PROVIDER_TIMEOUT")), LIMITS.route));
  await expectJson(await afterRouteDeadline("sync_all", handler), 504, {
    error: LEGACY, code: "REQUEST_DEADLINE_EXCEEDED", message: DEADLINE_MESSAGE, action: "check_status", outcome: "unknown",
  });
});

it.each(["link_token", "sync_all", "exchange"] as const)("B07 %s: an unexpected context-free error -> 500 INTERNAL_ERROR, no outcome, no retry, sanitized", async (operation) => {
  const error = Object.assign(new Error(SENTINEL), { stack: SENTINEL, response: { status: 502, data: { access_token: SENTINEL } } });
  const response = await withPlaidErrorBoundary(operation, async () => { throw error; })();
  await expectJson(response, 500, { error: LEGACY, code: "INTERNAL_ERROR", message: "An unexpected error occurred.", action: "none" });
  expect(logs()).toStrictEqual([[{ event: "plaid_operation_failed", operation, code: "UNKNOWN_ERROR", httpStatus: 502 }]]);
});

it.each([
  { error: new RequestBodyError(413, "REQUEST_BODY_TOO_LARGE"), status: 413, body: { error: "Request body too large" } },
  { error: new RequestBodyError(400, "INVALID_JSON_BODY"), status: 400, body: { error: "Invalid request body" } },
])("B08 RequestBodyError keeps its legacy $status response and is not logged", async ({ error, status, body }) => {
  const response = await withPlaidErrorBoundary("add_account", async () => { throw error; })();
  await expectJson(response, status, body);
  expect(logs()).toEqual([]);
});

it("B09 Next.js control flow is rethrown, not converted", async () => {
  await expect(withPlaidErrorBoundary("exchange", async () => { throw new DynamicServerError("synthetic"); })()).rejects.toBeInstanceOf(DynamicServerError);
  await expect(withPlaidErrorBoundary("add_account", async () => redirect("/login"))()).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
  expect(logs()).toEqual([]);
});

it("B10 a handler response arriving after the fallback changes nothing and leaves no timer", async () => {
  let resolve!: (response: Response) => void;
  const response = await afterRouteDeadline("sync_transactions", () => new Promise<Response>((r) => { resolve = r; }));
  expect(response.status).toBe(504);
  resolve(NextResponse.json({ success: true }));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(vi.getTimerCount()).toBe(0);
});

// ---- Webhook: acknowledgement semantics unchanged --------------------------
it("W01 webhook route deadline -> 503 {error, retry:true} with Retry-After 30 (unchanged)", async () => {
  const response = await afterRouteDeadline("webhook");
  expect(response.headers.get("retry-after")).toBe("30");
  await expectJson(response, 503, { error: LEGACY, retry: true });
});

it.each([
  { name: "WebhookVerificationUnavailable", error: () => new WebhookVerificationUnavailable(new Error(SENTINEL)) },
  { name: "DatabaseOutcomeUnconfirmedError", error: () => new DatabaseOutcomeUnconfirmedError(SENTINEL) },
  { name: "DeadlineError", error: () => new DeadlineError("PROVIDER_TIMEOUT") },
])("W02 webhook retryable $name -> 503 {error, retry:true} with Retry-After 30 (unchanged)", async ({ error }) => {
  const response = await withPlaidErrorBoundary("webhook", async () => { throw error(); })();
  expect(response.headers.get("retry-after")).toBe("30");
  await expectJson(response, 503, { error: LEGACY, retry: true });
});

it("W03 webhook non-retryable error -> 500 {error} only, no contract fields, no Retry-After (unchanged)", async () => {
  const response = await withPlaidErrorBoundary("webhook", async () => { throw new Error(SENTINEL); })();
  expect(response.headers.get("retry-after")).toBeNull();
  await expectJson(response, 500, { error: LEGACY });
});
