/** M4 regression: webhook Item lookups and state-mutation acknowledgements.
 * HTTP 200 is returned only for an established result or a legitimate no-match. */
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ createServerRoleClient: vi.fn(), verifyPlaidWebhook: vi.fn(), syncPlaidItem: vi.fn() }));
vi.mock("@/lib/supabase/server-role", () => ({ createServerRoleClient: mocks.createServerRoleClient }));
vi.mock("@/app/api/plaid/webhook/verifyWebhooks", () => ({ verifyPlaidWebhook: mocks.verifyPlaidWebhook }));
vi.mock("@/features/plaid/server/syncPlaidItem", () => ({ syncPlaidItem: mocks.syncPlaidItem }));
import { POST as webhook } from "@/app/api/plaid/webhook/route";

const ITEM = { id: "00000000-0000-4000-8000-0000000000a1", user_id: "user", plaid_item_id: "provider-item", status: "error" };
type Envelope = { data: unknown; error: unknown; status: number };
function database(responses: Envelope[]) {
  const updates: unknown[] = [];
  const from = vi.fn(() => {
    const response = responses.shift();
    const chain = {
      select: () => chain, eq: () => chain, neq: () => chain, retry: () => chain,
      update: (value: unknown) => { updates.push(value); return chain; },
      maybeSingle: () => { throw new Error("maybeSingle must not be used for outcome-bearing statements"); },
      single: async () => ({ data: { access_token: "synthetic" }, error: null, status: 200 }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(response).then(resolve),
    };
    return chain;
  });
  return { from, updates };
}
const ok = (data: unknown): Envelope => ({ data, error: null, status: 200 });
const event = (webhook_code: string) => new NextRequest("https://bankos.example/api/plaid/webhook", {
  method: "POST", headers: { "content-type": "application/json", "plaid-verification": "synthetic" },
  body: JSON.stringify({ item_id: ITEM.plaid_item_id, webhook_type: "ITEM", webhook_code, error: { error_code: "ITEM_LOGIN_REQUIRED" } }),
});
const sync = () => new NextRequest("https://bankos.example/api/plaid/webhook", {
  method: "POST", headers: { "content-type": "application/json", "plaid-verification": "synthetic" },
  body: JSON.stringify({ item_id: ITEM.plaid_item_id, webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE" }),
});
beforeEach(() => {
  vi.restoreAllMocks();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.verifyPlaidWebhook.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

it.each([
  { name: "empty 2xx body", response: ok(null) },
  { name: "single object instead of array", response: ok(ITEM) },
  { name: "two rows", response: ok([ITEM, ITEM]) },
  { name: "other provider Item", response: ok([{ ...ITEM, plaid_item_id: "other" }]) },
  { name: "unknown status", response: ok([{ ...ITEM, status: "paused" }]) },
  { name: "non-UUID id", response: ok([{ ...ITEM, id: "item" }]) },
  { name: "missing user", response: ok([{ ...ITEM, user_id: null }]) },
  { name: "206 status", response: { data: [ITEM], error: null, status: 206 } },
  { name: "transport failure", response: { data: null, error: { message: "FetchError", details: "", hint: "", code: "" }, status: 0 } },
])("M4 a malformed Item lookup ($name) is retryable and never acknowledged or acted upon", async ({ response }) => {
  const db = database([response]);
  mocks.createServerRoleClient.mockReturnValue(db);
  const result = await webhook(sync());
  expect(result.status).toBe(503);
  expect(result.headers.get("retry-after")).toBe("30");
  expect(db.from).toHaveBeenCalledOnce();
  expect(db.updates).toEqual([]);
  expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
});
it("M4 a confirmed no-match is the only lookup that acknowledges an unknown Item", async () => {
  mocks.createServerRoleClient.mockReturnValue(database([ok([])]));
  const result = await webhook(sync());
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ ok: true, ignored: true });
});
it("M4 a confirmed revoked Item stays ignored", async () => {
  mocks.createServerRoleClient.mockReturnValue(database([ok([{ ...ITEM, status: "revoked" }])]));
  expect(await (await webhook(event("USER_PERMISSION_REVOKED"))).json()).toEqual({ ok: true, ignored: true });
});
const malformedAcks = [
  { name: "unreviewed gateway client error", ack: { data: null, status: 403, error: { code: "UNREVIEWED", message: "synthetic", details: null, hint: null } } },
  { name: "empty 2xx body", ack: ok(null) },
  { name: "object instead of array", ack: ok({ id: ITEM.id }) },
  { name: "other Item id", ack: ok([{ id: "00000000-0000-4000-8000-0000000000ff" }]) },
  { name: "two rows", ack: ok([{ id: ITEM.id }, { id: ITEM.id }]) },
  { name: "204 status", ack: { data: null, error: null, status: 204 } },
  { name: "gateway error", ack: { data: null, error: { message: "bad gateway" }, status: 502 } },
];
it.each(["ERROR", "USER_PERMISSION_REVOKED", "LOGIN_REPAIRED"].flatMap((code) => malformedAcks.map((c) => ({ code, ...c }))))(
  "M4 $code with a malformed mutation acknowledgement ($name) is retryable, never a false 200",
  async ({ code, ack }) => {
    const db = database([ok([ITEM]), ack]);
    mocks.createServerRoleClient.mockReturnValue(db);
    const result = await webhook(event(code));
    expect(result.status).toBe(503);
    expect(result.headers.get("retry-after")).toBe("30");
    expect(db.updates).toHaveLength(1);
  },
);
it.each([
  { code: "ERROR", handled: { ok: true, message: "Login is required" } },
  { code: "USER_PERMISSION_REVOKED", handled: { ok: true, message: "This item has become revoked" } },
  { code: "LOGIN_REPAIRED", handled: { ok: true } },
])("M4 $code acknowledges only a confirmed transition or a confirmed no-match", async ({ code, handled }) => {
  mocks.createServerRoleClient.mockReturnValue(database([ok([ITEM]), ok([{ id: ITEM.id }])]));
  expect(await (await webhook(event(code))).json()).toEqual(handled);
  mocks.createServerRoleClient.mockReturnValue(database([ok([ITEM]), ok([])]));
  expect(await (await webhook(event(code))).json()).toEqual({ ok: true, ignored: true });
});
it("M4 a verified body that is not valid JSON or lacks a string item_id is a 400, not a 500", async () => {
  const raw = (body: string) => new NextRequest("https://bankos.example/api/plaid/webhook", { method: "POST", body, headers: { "plaid-verification": "synthetic" } });
  mocks.createServerRoleClient.mockReturnValue(database([]));
  expect((await webhook(raw("{not json"))).status).toBe(400);
  expect((await webhook(raw('{"item_id":7}'))).status).toBe(400);
  expect(mocks.createServerRoleClient).not.toHaveBeenCalled();
});
