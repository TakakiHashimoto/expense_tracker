import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type {
  ClassifiedFailure,
  FailureAction as ServerAction,
  FailureCode as ServerCode,
  FailureOutcome as ServerOutcome,
} from "@/features/plaid/server/failure";
import type { AccountRefreshStatus as ServerAccountStatus } from "@/features/plaid/server/syncFailureError";
import {
  FAILURE_CODES,
  classifyExchange,
  parseFailure,
  parseItemResults,
  requestPlaid,
  readLinkToken,
  type AccountRefreshStatus,
  type FailureAction,
  type FailureCode,
  type FailureOutcome,
  type PlaidResponse,
  type TransactionOutcome,
} from "./response";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

describe("client contract mirrors the server contract", () => {
  it("has identical code, action, outcome and progress unions (checked by tsc)", () => {
    expectTypeOf<FailureCode>().toEqualTypeOf<ServerCode>();
    expectTypeOf<FailureAction>().toEqualTypeOf<ServerAction>();
    expectTypeOf<FailureOutcome>().toEqualTypeOf<ServerOutcome>();
    expectTypeOf<AccountRefreshStatus>().toEqualTypeOf<ServerAccountStatus>();
    expectTypeOf<TransactionOutcome>().toEqualTypeOf<NonNullable<ClassifiedFailure["transactionOutcome"]>>();
    expect(FAILURE_CODES).toHaveLength(14);
  });

  it("keeps client modules and Plaid consumers free of server-only runtime imports", () => {
    const root = resolve(import.meta.dirname, "../../../..");
    const files = [
      "src/features/plaid/client/response.ts",
      "src/features/plaid/client/presentation.ts",
      "src/components/connectBank/ConnectButtonComponent.tsx",
      "src/components/addAccounts/AddAccountButton.tsx",
      "src/features/dashboard/components/SyncDashboardButton.tsx",
      "src/features/accounts/components/RepairConnectionButton.tsx",
      "src/features/accounts/components/SyncInstitutionButton.tsx",
    ];
    for (const file of files) {
      const source = readFileSync(resolve(root, file), "utf8");
      const specifiers = [...source.matchAll(/^\s*import\s[^;]*?from\s+"([^"]+)"|^\s*import\s+"([^"]+)"/gm)].map((m) => m[1] ?? m[2]);
      for (const specifier of specifiers) {
        expect(specifier, file).not.toMatch(/server-only|\/server(\/|$)|supabase|^plaid$|^node:|app\/api\/|deadline|requireApiUser/);
      }
      if (file.endsWith(".tsx")) expect(source, file).toMatch(/^(\/\/.*\n|\s)*"use client";/);
    }
  });
});

describe("parseFailure", () => {
  const ALLOWED: Record<FailureCode, FailureAction> = {
    UNAUTHENTICATED: "sign_in", AUTH_UNAVAILABLE: "retry", AUTH_UNVERIFIED: "none", PROVIDER_TIMEOUT: "retry",
    SYNC_OUTCOME_UNCONFIRMED: "retry", SYNC_ALREADY_IN_PROGRESS: "check_status", SYNC_SUPERSEDED: "check_status",
    ITEM_LOGIN_REQUIRED: "reconnect", SYNC_BATCH_INCOMPLETE: "check_status", ITEM_REVOKED: "check_status",
    CONNECTION_OUTCOME_UNCONFIRMED: "check_status", ALREADY_CONNECTED: "check_status",
    REQUEST_DEADLINE_EXCEEDED: "check_status", INTERNAL_ERROR: "none",
  };

  it.each(FAILURE_CODES)("recognizes %s with its contract action", (code) => {
    const parsed = parseFailure({ code, action: ALLOWED[code], message: "ignored", error: "ignored" });
    expect(parsed).toMatchObject({ code, source: "structured", action: ALLOWED[code], contradictory: false });
  });

  it("drops an action the contract never pairs with the code (cannot unlock recovery)", () => {
    expect(parseFailure({ code: "ITEM_LOGIN_REQUIRED", action: "retry" })).toMatchObject({ action: undefined, contradictory: true });
    expect(parseFailure({ code: "INTERNAL_ERROR", action: "reconnect" })).toMatchObject({ action: undefined, contradictory: true });
    expect(parseFailure({ code: "SYNC_OUTCOME_UNCONFIRMED", action: "check_status" }).action).toBe("check_status");
  });

  it.each([["explode"], [1], [null], [{}]])("rejects invalid action and outcome %j", (value) => {
    const parsed = parseFailure({ code: "PROVIDER_TIMEOUT", action: value, outcome: value });
    expect(parsed.action).toBeUndefined();
    expect(parsed.outcome).toBeUndefined();
  });

  it("keeps absent optional fields undefined, never not_applied", () => {
    expect(parseFailure({ code: "INTERNAL_ERROR", action: "none" })).toEqual({
      code: "INTERNAL_ERROR", source: "structured", action: "none", outcome: undefined,
      accountRefreshStatus: undefined, transactionOutcome: undefined, contradictory: false,
    });
  });

  it.each([
    ["ITEM_LOGIN_REQUIRED", "ITEM_LOGIN_REQUIRED"], ["SYNC_BUSY", "SYNC_ALREADY_IN_PROGRESS"],
    ["SYNC_SUPERSEDED", "SYNC_SUPERSEDED"], ["TRANSACTION_SYNC_OUTCOME_UNCONFIRMED", "SYNC_OUTCOME_UNCONFIRMED"],
    ["ITEM_REVOKED", "ITEM_REVOKED"],
  ])("maps legacy error %s to a code without inventing action or outcome", (error, code) => {
    expect(parseFailure({ error, action: "reconnect", outcome: "not_applied" }))
      .toMatchObject({ code, source: "legacy", action: undefined, outcome: undefined });
  });

  it.each([
    [{ error: "Failed to sync transactions" }], [{ error: { message: "Failed to create link token" } }],
    [{ error: "toString" }], [{ error: "__proto__" }], [{}],
  ])("treats other legacy shapes %j as unclassified", (body) => {
    expect(parseFailure(body)).toMatchObject({ code: null, source: "none", action: undefined, outcome: undefined });
  });

  it("does not interpret action or outcome of an unknown future code", () => {
    expect(parseFailure({ code: "SOMETHING_NEW", action: "retry", outcome: "not_applied", error: "ITEM_LOGIN_REQUIRED" }))
      .toMatchObject({ code: null, source: "unrecognized", action: undefined, outcome: undefined });
  });

  it.each([
    [{ code: "CONNECTION_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "not_applied" }, undefined, undefined],
    [{ code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "not_applied" }, undefined, undefined],
    [{ code: "PROVIDER_TIMEOUT", action: "retry", outcome: "not_applied", accountRefreshStatus: "succeeded" }, undefined, "unconfirmed"],
    [{ code: "PROVIDER_TIMEOUT", action: "retry", outcome: "not_applied", accountRefreshStatus: "unconfirmed" }, undefined, "unconfirmed"],
    [{ code: "INTERNAL_ERROR", action: "none", outcome: "not_applied", transactionOutcome: "unknown" }, undefined, undefined],
    [{ code: "INTERNAL_ERROR", action: "none", accountRefreshStatus: "succeeded", accountRefreshSucceeded: false }, undefined, "unconfirmed"],
    [{ code: "INTERNAL_ERROR", action: "none", accountRefreshStatus: "not_completed", accountRefreshSucceeded: true }, undefined, "unconfirmed"],
  ])("never keeps a contradicted not_applied or account claim: %j", (body, outcome, account) => {
    const parsed = parseFailure(body);
    expect(parsed.contradictory).toBe(true);
    expect(parsed.outcome).toBe(outcome);
    expect(parsed.accountRefreshStatus).toBe(account);
  });

  it("reads the legacy transactionSyncStatus as an unknown transaction outcome", () => {
    expect(parseFailure({ transactionSyncStatus: "unconfirmed", transactionOutcome: "not_applied" }))
      .toMatchObject({ transactionOutcome: "unknown", contradictory: true });
    expect(parseFailure({ transactionSyncStatus: "unconfirmed" })).toMatchObject({ transactionOutcome: "unknown", contradictory: false });
  });

  it("ignores untrusted extra fields", () => {
    const parsed = parseFailure(JSON.parse('{"code":"INTERNAL_ERROR","action":"none","__proto__":{"action":"reconnect"},"html":"<img src=x onerror=alert(1)>","stack":"secret"}'));
    expect(Object.keys(parsed).sort()).toEqual(["accountRefreshStatus", "action", "code", "contradictory", "outcome", "source", "transactionOutcome"]);
    expect(parsed.action).toBe("none");
  });
});

describe("requestPlaid", () => {
  const call = (impl: () => Promise<Response>) => {
    vi.stubGlobal("fetch", vi.fn(impl));
    return requestPlaid("/api/plaid/x", { method: "POST" });
  };

  it("separates transport failure from business failure", async () => {
    expect(await call(() => Promise.reject(new TypeError("Failed to fetch")))).toEqual({ kind: "transport" });
    expect(await call(async () => new Response("<html>502 Bad Gateway</html>", { status: 502 }))).toEqual({ kind: "unreadable", status: 502 });
    expect(await call(async () => new Response("", { status: 504 }))).toEqual({ kind: "unreadable", status: 504 });
    expect(await call(async () => new Response("null", { status: 500 }))).toEqual({ kind: "unreadable", status: 500 });
    expect(await call(async () => new Response("[1]", { status: 200 }))).toEqual({ kind: "unreadable", status: 200 });
    const broken = new Response("{}", { status: 200 });
    vi.spyOn(broken, "text").mockRejectedValue(new TypeError("body stream lost"));
    expect(await call(async () => broken)).toEqual({ kind: "unreadable", status: 200 });
  });

  it("reads non-2xx bodies so that progress fields survive", async () => {
    const result = await call(async () => Response.json({ code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown" }, { status: 503 }));
    expect(result).toMatchObject({ kind: "error", status: 503, failure: { outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown" } });
    expect(await call(async () => Response.json({ link_token: "t" }))).toMatchObject({ kind: "ok", status: 200 });
  });

  it("reads Link Tokens only from a 2xx with a non-empty string", () => {
    const ok = (body: object): PlaidResponse => ({ kind: "ok", status: 200, body: body as Record<string, unknown> });
    expect(readLinkToken(ok({ link_token: "link-sandbox" }))).toEqual({ kind: "token", token: "link-sandbox" });
    expect(readLinkToken(ok({ link_token: "" }))).toEqual({ kind: "failed", failure: null });
    expect(readLinkToken(ok({ link_token: 7 }))).toEqual({ kind: "failed", failure: null });
    expect(readLinkToken({ kind: "transport" })).toEqual({ kind: "failed", failure: null });
  });
});

describe("classifyExchange (conservative fallback)", () => {
  const error = (status: number, body: object): PlaidResponse =>
    ({ kind: "error", status, body: body as Record<string, unknown>, failure: parseFailure(body) });

  it.each([
    [401, { code: "UNAUTHENTICATED", action: "sign_in", outcome: "not_applied" }],
    [503, { code: "AUTH_UNAVAILABLE", action: "retry", outcome: "not_applied" }],
    [500, { code: "AUTH_UNVERIFIED", action: "none", outcome: "not_applied" }],
    [500, { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied" }],
  ])("accepts the exact pre-exchange contract %i %j as not applied", (status, body) => {
    expect(classifyExchange(error(status, body)).kind).toBe("not_applied");
  });

  it.each([
    ["transport", { kind: "transport" } as PlaidResponse],
    ["gateway HTML", { kind: "unreadable", status: 502 } as PlaidResponse],
    ["unconfirmed", error(503, { code: "CONNECTION_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "unknown" })],
    ["unconfirmed with not_applied", error(503, { code: "CONNECTION_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "not_applied" })],
    ["post-exchange INTERNAL_ERROR (no outcome)", error(500, { code: "INTERNAL_ERROR", action: "none" })],
    ["wrong status", error(503, { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied" })],
    ["wrong action", error(503, { code: "AUTH_UNAVAILABLE", action: "none", outcome: "not_applied" })],
    ["unknown outcome", error(503, { code: "AUTH_UNAVAILABLE", action: "retry", outcome: "unknown" })],
    ["deadline", error(504, { code: "REQUEST_DEADLINE_EXCEEDED", action: "retry", outcome: "not_applied" })],
    ["future code", error(500, { code: "NEW_CODE", action: "none", outcome: "not_applied" })],
    ["future code 4xx", error(400, { code: "NEW_CODE" })],
    ["extra progress", error(500, { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied", accountRefreshStatus: "not_completed" })],
    ["extra item id", error(500, { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied", plaid_item_uuid: A })],
    ["unstructured 5xx", error(500, { error: "Failed to connect bank account" })],
    ["unknown 409", error(409, { error: "Conflict" })],
    ["legacy 409 string", error(409, { error: "ALREADY_CONNECTED" })],
    ["success without UUID", { kind: "ok", status: 200, body: { plaid_item_uuid: "synthetic-item" } } as PlaidResponse],
    ["success with failure code", { kind: "ok", status: 200, body: { plaid_item_uuid: A, code: "INTERNAL_ERROR" } } as PlaidResponse],
  ])("keeps %s unconfirmed", (_, response) => {
    expect(classifyExchange(response)).toEqual({ kind: "unconfirmed" });
  });

  it("recognizes creation and the duplicate-connection contract", () => {
    expect(classifyExchange({ kind: "ok", status: 200, body: { plaid_item_uuid: A } })).toEqual({ kind: "created", plaidItemUuid: A });
    expect(classifyExchange(error(409, { code: "ALREADY_CONNECTED", action: "check_status" })).kind).toBe("already_connected");
    expect(classifyExchange(error(400, { error: "public_token is not provided" }))).toEqual({ kind: "not_applied", failure: null });
  });
});

describe("parseItemResults", () => {
  const failure = { code: "ITEM_LOGIN_REQUIRED", message: "m", action: "reconnect", outcome: "not_applied" };

  it("validates every Item and keeps a malformed one as unknown", () => {
    const parsed = parseItemResults([
      { plaidItemId: A, status: "synced", addedCount: 0, modifiedCount: 0, removedCount: 0, extra: "<b>" },
      { plaidItemId: B, status: "failed", failure },
      { plaidItemId: "00000000-0000-4000-8000-00000000000c", status: "synced", addedCount: -1, modifiedCount: 0, removedCount: 0 },
      { plaidItemId: "00000000-0000-4000-8000-00000000000d", status: "exploded" },
      { plaidItemId: "00000000-0000-4000-8000-00000000000e", status: "failed" },
      { plaidItemId: "not-a-uuid", status: "failed", failure },
      { plaidItemId: A, status: "failed", failure },
      "junk",
    ]);
    expect(parsed?.malformed).toBe(true);
    expect(parsed?.items.map((item) => [item.plaidItemId.slice(-1), item.status])).toEqual([["a", "synced"], ["b", "failed"], ["c", "failed"], ["d", "failed"], ["e", "failed"]]);
    expect(parsed?.items[0]).toEqual({ plaidItemId: A, status: "synced", addedCount: 0, modifiedCount: 0, removedCount: 0 });
    for (const item of parsed!.items.slice(2)) expect(item).toMatchObject({ failure: { code: null, outcome: undefined } });
  });

  it("distinguishes budget exhaustion and missing results", () => {
    expect(parseItemResults([{ plaidItemId: A, status: "not_attempted", reason: "deadline_budget" }]))
      .toEqual({ items: [{ plaidItemId: A, status: "not_attempted", budgetExhausted: true }], malformed: false });
    expect(parseItemResults(undefined)).toBeUndefined();
    expect(parseItemResults({ 0: {} })).toBeUndefined();
    expect(parseItemResults([])).toEqual({ items: [], malformed: true });
  });
});
