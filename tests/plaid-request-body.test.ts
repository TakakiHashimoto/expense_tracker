/** M1 regression: bounded incoming request bodies on the actual route handlers. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { BODY_LIMITS, readRequestBytes } from "@/app/api/plaid/lib/requestBody";
import { withRouteDeadline, LIMITS } from "@/features/plaid/server/deadline";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(), createServerRoleClient: vi.fn(), grabUser: vi.fn(), syncPlaidItem: vi.fn(),
  verifyPlaidWebhook: vi.fn(), itemPublicTokenExchange: vi.fn(), linkTokenCreate: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.createClient }));
vi.mock("@/lib/supabase/server-role", () => ({ createServerRoleClient: mocks.createServerRoleClient }));
vi.mock("@/lib/getUser", () => ({ grabUser: mocks.grabUser }));
vi.mock("@/features/plaid/server/syncPlaidItem", () => ({ syncPlaidItem: mocks.syncPlaidItem }));
vi.mock("@/app/api/plaid/webhook/verifyWebhooks", () => ({ verifyPlaidWebhook: mocks.verifyPlaidWebhook }));
vi.mock("plaid", () => ({
  Configuration: class {},
  PlaidApi: class { itemPublicTokenExchange = mocks.itemPublicTokenExchange; linkTokenCreate = mocks.linkTokenCreate; },
  CountryCode: { Ca: "CA" }, Products: { Transactions: "transactions" }, PlaidEnvironments: { sandbox: "https://plaid.invalid" },
}));
import { POST as refresh } from "@/app/api/plaid/refresh-accounts/route";
import { POST as exchange } from "@/app/api/plaid/exchange/route";
import { POST as webhook } from "@/app/api/plaid/webhook/route";
import { POST as add } from "@/app/api/plaid/add-account/route";
import { POST as sync } from "@/app/api/plaid/sync-transactions/route";
import { POST as repair } from "@/app/api/plaid/update-link-token/route";

const encoder = new TextEncoder();
type Source = { stream: ReadableStream<Uint8Array>; cancel: ReturnType<typeof vi.fn>; pulls: () => number };
/** A controllable body. cancel() deliberately never settles (hostile source). */
function source(chunks: Array<{ after: number; bytes: Uint8Array } | "end">): Source {
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  let pulls = 0;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      const next = chunks[index++];
      if (next === undefined) return new Promise<void>(() => {}); // never ends
      if (next === "end") { controller.close(); return; }
      if (next.after === 0) { controller.enqueue(next.bytes); return; }
      return new Promise<void>((resolve) => setTimeout(() => { controller.enqueue(next.bytes); resolve(); }, next.after));
    },
    cancel,
  }, { highWaterMark: 0 });
  return { stream, cancel, pulls: () => pulls };
}
function request(path: string, body: ReadableStream<Uint8Array> | string, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return new NextRequest(`https://bankos.example/api/plaid/${path}`, {
    method: "POST", body, headers: { "content-type": "application/json", ...headers }, signal,
    ...(typeof body === "string" ? {} : { duplex: "half" }),
  } as ConstructorParameters<typeof NextRequest>[1]);
}
const downstream = () => [mocks.createClient, mocks.createServerRoleClient, mocks.syncPlaidItem, mocks.verifyPlaidWebhook,
  mocks.itemPublicTokenExchange, mocks.linkTokenCreate].reduce((sum, mock) => sum + mock.mock.calls.length, 0);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.grabUser.mockResolvedValue({ id: "user" });
  mocks.createClient.mockResolvedValue({});
  mocks.verifyPlaidWebhook.mockResolvedValue(false);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("M1 a normal JSON body is parsed exactly once and reaches the handler", async () => {
  const body = source([{ after: 0, bytes: encoder.encode('{"plaidItemUuid":') }, { after: 0, bytes: encoder.encode('""}') }, "end"]);
  const response = await refresh(request("refresh-accounts", body.stream));
  expect(response.status).toBe(400); // handler validation ran on the parsed body
  expect(await response.json()).toEqual({ error: "plaid item uuid is missing" });
  expect(body.stream.locked).toBe(false);
});
it("M1 a signed webhook body is passed to verification as the exact received bytes", async () => {
  const raw = '{"item_id":"x",  "webhook_type":"TRANSACTIONS"}';
  const response = await webhook(request("webhook", raw, { "plaid-verification": "synthetic" }));
  expect(response.status).toBe(401);
  expect(mocks.verifyPlaidWebhook).toHaveBeenCalledWith({ rawBody: encoder.encode(raw), plaidVerificationHeader: "synthetic" });
});
it("M1 a slow but finite body completes inside the preparation budget", async () => {
  const body = source([{ after: 1000, bytes: encoder.encode('{"plaidItemUuid":') }, { after: 1000, bytes: encoder.encode('""}') }, "end"]);
  const pending = refresh(request("refresh-accounts", body.stream));
  await vi.advanceTimersByTimeAsync(2000);
  expect((await pending).status).toBe(400);
});
it.each([
  { route: "refresh-accounts", run: refresh, limit: LIMITS.preparation, status: 500 },
  { route: "webhook", run: webhook, limit: LIMITS.webhook.preparation, status: 503 },
])("M1 a never-ending body on $route is bounded by preparation, cancelled without awaiting cleanup, and dispatches nothing", async ({ route, run, limit, status }) => {
  const body = source([{ after: 0, bytes: encoder.encode("{") }]);
  const pending = run(request(route, body.stream));
  await vi.advanceTimersByTimeAsync(limit);
  const response = await pending;
  expect(response.status).toBe(status);
  expect(body.cancel).toHaveBeenCalledOnce(); // requested even though it never settles
  expect(downstream()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(downstream()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
it.each([
  { name: "no Content-Length", headers: {} },
  { name: "understated Content-Length", headers: { "content-length": "10" } },
])("M1 an oversized body is rejected with 413 by counting received bytes ($name)", async ({ headers }) => {
  const body = source([{ after: 0, bytes: new Uint8Array(BODY_LIMITS.id / 2) }, { after: 0, bytes: new Uint8Array(BODY_LIMITS.id / 2 + 1) }, { after: 0, bytes: new Uint8Array(10) }, "end"]);
  const response = await refresh(request("refresh-accounts", body.stream, headers as Record<string, string>));
  expect(response.status).toBe(413);
  expect(await response.json()).toEqual({ error: "Request body too large" });
  expect(body.cancel).toHaveBeenCalledOnce();
  expect(body.pulls()).toBe(2); // the trailing chunk is never requested
  expect(body.stream.locked).toBe(false);
  expect(downstream()).toBe(0);
});
it("M1 a declared Content-Length above the limit is rejected before reading", async () => {
  const body = source([{ after: 0, bytes: encoder.encode("{}") }, "end"]);
  const response = await refresh(request("refresh-accounts", body.stream, { "content-length": String(BODY_LIMITS.id + 1) }));
  expect(response.status).toBe(413);
  expect(body.pulls()).toBe(0);
});
it.each([
  { name: "refresh-accounts", run: refresh, body: "{not json" },
  { name: "refresh-accounts array", run: refresh, body: "[]" },
  { name: "add-account", run: add, body: "null" },
  { name: "sync-transactions", run: sync, body: "{" },
  { name: "update-link-token", run: repair, body: '"text"' },
  { name: "exchange", run: exchange, body: "{" },
])("M1 invalid JSON on $name is a sanitized 400 with no downstream dispatch", async ({ run, body }) => {
  // F2.4.3: a valid synthetic UUID, so routes using requireApiUser reach the body reader.
  mocks.createClient.mockResolvedValue({ auth: { getUser: async () => ({ data: { user: { id: "00000000-0000-4000-8000-0000000000b1" } }, error: null }) } });
  const before = mocks.createClient.mock.calls.length;
  const response = await run(request("fixture", body));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Invalid request body" });
  expect(mocks.createServerRoleClient).not.toHaveBeenCalled();
  expect(mocks.itemPublicTokenExchange).not.toHaveBeenCalled();
  expect(mocks.createClient.mock.calls.length - before).toBeLessThanOrEqual(1); // Auth only
});
it("M1 an exchange body above its limit is rejected before the provider is contacted", async () => {
  // F2.4.6: exchange authenticates through requireApiUser before the body read.
  mocks.createClient.mockResolvedValue({ auth: { getUser: async () => ({ data: { user: { id: "00000000-0000-4000-8000-0000000000b1" } }, error: null }) } });
  const response = await exchange(request("exchange", JSON.stringify({ public_token: "p", metadata: { pad: "x".repeat(BODY_LIMITS.exchange) } })));
  expect(response.status).toBe(413);
  expect(mocks.itemPublicTokenExchange).not.toHaveBeenCalled();
});
it("M1 client cancellation during the read stops reading and starts no work", async () => {
  const controller = new AbortController();
  const body = source([{ after: 0, bytes: encoder.encode("{") }]);
  const pending = refresh(request("refresh-accounts", body.stream, {}, controller.signal));
  await vi.advanceTimersByTimeAsync(10);
  controller.abort();
  const response = await pending;
  expect(response.status).toBe(400);
  expect(body.cancel).toHaveBeenCalledOnce();
  expect(downstream()).toBe(0);
});
it("M1 a late chunk after cancellation is never treated as a complete body", async () => {
  // Cancellation resolves the pending read as done; that must not parse "{}".
  const body = source([{ after: 0, bytes: encoder.encode("{}") }]);
  const result = withRouteDeadline(false, () => readRequestBytes(request("x", body.stream), 1024)).catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(LIMITS.preparation);
  expect(await result).toMatchObject({ name: "DeadlineError" });
});
