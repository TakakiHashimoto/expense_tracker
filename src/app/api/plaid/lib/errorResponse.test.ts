import { NextResponse } from "next/server";
import { assert, describe, expect, it } from "vitest";
import { SyncCommitUnconfirmedError } from "@/features/plaid/server/db";
import { DeadlineError } from "@/features/plaid/server/deadline";
import { classifySyncFailure } from "@/features/plaid/server/failure";
import { SyncFailureError } from "@/features/plaid/server/syncFailureError";
import { errorResponse, failureStatus, publicFailure } from "./errorResponse";

const legacy = { error: "Failed to sync transactions" };
const timeoutMessage = "The bank data request timed out.";
const unconfirmedMessage =
  "The sync outcome could not be confirmed. Some changes may already have been saved.";
const internalMessage = "An unexpected error occurred.";
const internalFailure = { code: "INTERNAL_ERROR", action: "none" } as const;

describe("errorResponse", () => {
  it("returns the public AUTH_UNVERIFIED response for an ambiguous authentication error", async () => {
    const response = errorResponse(
      { code: "AUTH_UNVERIFIED", action: "none", outcome: "not_applied" },
      { error: "Failed to create link token" },
    );
    expect(response).toBeInstanceOf(NextResponse);
    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toStrictEqual({
      error: "Failed to create link token",
      code: "AUTH_UNVERIFIED",
      message: "Authentication could not be verified. If your session has expired, sign in again.",
      action: "none",
      outcome: "not_applied",
    });
  });

  it.each([
    {
      id: "T01", status: 401, message: "Please sign in to continue.",
      failure: { code: "UNAUTHENTICATED", action: "sign_in", outcome: "not_applied" },
    },
    {
      id: "T02", status: 503, message: "Authentication is temporarily unavailable.",
      failure: { code: "AUTH_UNAVAILABLE", action: "retry", outcome: "not_applied" },
    },
    {
      id: "T03", status: 504, message: timeoutMessage,
      failure: {
        code: "PROVIDER_TIMEOUT", action: "retry", outcome: "not_applied",
        accountRefreshStatus: "not_completed", transactionOutcome: "not_applied",
      },
    },
    {
      id: "T04", status: 503, message: unconfirmedMessage,
      failure: {
        code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "unknown",
        accountRefreshStatus: "not_requested", transactionOutcome: "unknown",
      },
    },
    { id: "T05", status: 500, message: internalMessage, failure: internalFailure },
    {
      id: "T06", status: 504, message: timeoutMessage,
      failure: {
        code: "PROVIDER_TIMEOUT", action: "retry", outcome: "partial",
        accountRefreshStatus: "succeeded", transactionOutcome: "not_applied",
      },
    },
    {
      id: "T07", status: 503, message: unconfirmedMessage,
      failure: {
        code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "partial",
        accountRefreshStatus: "succeeded", transactionOutcome: "unknown",
      },
    },
    {
      id: "T08", status: 503, message: unconfirmedMessage,
      failure: {
        code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "unknown",
        accountRefreshStatus: "unconfirmed", transactionOutcome: "not_applied",
      },
    },
  ] as const)("$id returns HTTP $status for $failure.code", async ({ failure, status, message }) => {
    const expectedBody = { ...failure, message, error: "Failed to sync transactions" };
    const response = errorResponse(failure, legacy);

    expect(response).toBeInstanceOf(NextResponse);
    expect(response.status).toBe(status);
    expect(response.headers.get("content-type")?.split(";")[0]).toBe("application/json");
    expect(await response.json()).toStrictEqual(expectedBody);
  });

  it("T10/T12 preserves a legacy object error and explicit success false", async () => {
    const response = errorResponse(internalFailure, {
      error: { message: "Failed to create link token" },
      success: false,
    });
    expect(await response.json()).toStrictEqual({
      ...internalFailure,
      message: internalMessage,
      error: { message: "Failed to create link token" },
      success: false,
    });
  });

  it.each(["retry", "check_status"] as const)("T13 preserves the supplied action %s", async (action) => {
    const response = errorResponse({ code: "SYNC_OUTCOME_UNCONFIRMED", action }, legacy);
    expect(await response.json()).toHaveProperty("action", action);
  });

  it.each(["not_applied", "partial", "unknown"] as const)("T14 preserves the supplied outcome %s", async (outcome) => {
    const response = errorResponse({ code: "PROVIDER_TIMEOUT", action: "retry", outcome }, legacy);
    expect(await response.json()).toHaveProperty("outcome", outcome);
  });

  it.each([
    { code: "SYNC_ALREADY_IN_PROGRESS", action: "check_status", message: "This bank connection is already being synced." },
    { code: "SYNC_SUPERSEDED", action: "check_status", message: "This sync attempt is no longer valid." },
    { code: "ITEM_LOGIN_REQUIRED", action: "reconnect", message: "Your bank connection needs to be updated." },
  ] as const)("T17 maps $code to HTTP 409 with its fixed public message and legacy error string", async ({ code, action, message }) => {
    const response = errorResponse({ code, action, outcome: "not_applied" }, { error: code });
    expect(response.status).toBe(409);
    expect(response.headers.get("content-type")?.split(";")[0]).toBe("application/json");
    expect(await response.json()).toStrictEqual({ error: code, code, message, action, outcome: "not_applied" });
  });

  it("T18 preserves plaidItemId when supplied and omits it when absent", async () => {
    const failure = { code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "not_applied" } as const;
    const plaidItemId = "00000000-0000-4000-8000-0000000000a1";
    const withItem = await errorResponse(failure, { error: "ITEM_LOGIN_REQUIRED", plaidItemId }).text();
    const withoutItem = await errorResponse(failure, { error: "ITEM_LOGIN_REQUIRED" }).text();
    expect(JSON.parse(withItem)).toHaveProperty("plaidItemId", plaidItemId);
    expect(JSON.parse(withoutItem)).not.toHaveProperty("plaidItemId");
    expect(withoutItem).not.toMatch(/plaidItemId|undefined|null/);
  });

  it.each([
    {
      id: "superseded after account success", status: 409, legacyError: "SYNC_SUPERSEDED",
      failure: { code: "SYNC_SUPERSEDED", action: "check_status", outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "not_applied" },
      message: "This sync attempt is no longer valid.",
    },
    {
      id: "recorded login requirement", status: 409, legacyError: "ITEM_LOGIN_REQUIRED",
      failure: { code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied" },
      message: "Your bank connection needs to be updated.",
    },
    {
      id: "unclassified failure after account success", status: 500, legacyError: "Failed to sync transactions",
      failure: { code: "INTERNAL_ERROR", action: "none", outcome: "partial", accountRefreshStatus: "succeeded" },
      message: internalMessage,
    },
  ] as const)("T19 preserves optional progress fields for $id", async ({ failure, status, legacyError, message }) => {
    const response = errorResponse(failure, { error: legacyError });
    expect(response.status).toBe(status);
    expect(await response.json()).toStrictEqual({ ...failure, message, error: legacyError });
  });

  it("T20 serializes the Refresh Accounts compatibility fields, keeping explicit false values", async () => {
    const response = errorResponse(
      { code: "SYNC_ALREADY_IN_PROGRESS", action: "check_status", outcome: "not_applied", accountRefreshStatus: "not_completed" },
      { error: "SYNC_BUSY", success: false, accountRefreshSucceeded: false, transactionSyncStatus: "busy" },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toStrictEqual({
      error: "SYNC_BUSY", success: false, accountRefreshSucceeded: false, transactionSyncStatus: "busy",
      code: "SYNC_ALREADY_IN_PROGRESS", message: "This bank connection is already being synced.",
      action: "check_status", outcome: "not_applied", accountRefreshStatus: "not_completed",
    });
  });

  it("T21 carries an unconfirmed transaction sync status beside an unknown transaction outcome", async () => {
    const failure = {
      code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "partial",
      accountRefreshStatus: "succeeded", transactionOutcome: "unknown",
    } as const;
    const response = errorResponse(failure, {
      error: "TRANSACTION_SYNC_OUTCOME_UNCONFIRMED", accountRefreshSucceeded: true, transactionSyncStatus: "unconfirmed",
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toStrictEqual({
      ...failure, message: unconfirmedMessage, error: "TRANSACTION_SYNC_OUTCOME_UNCONFIRMED",
      accountRefreshSucceeded: true, transactionSyncStatus: "unconfirmed",
    });
  });

  it("T22 omits the compatibility fields when they are not supplied", async () => {
    const text = await errorResponse(internalFailure, legacy).text();
    expect(text).not.toMatch(/accountRefreshSucceeded|transactionSyncStatus|undefined|null/);
  });

  it("T23 maps the batch-level SYNC_BATCH_INCOMPLETE code to HTTP 500 with its fixed message", async () => {
    const response = errorResponse({ code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome: "partial" }, legacy);
    expect(response.status).toBe(500);
    expect(await response.json()).toStrictEqual({
      error: "Failed to sync transactions", code: "SYNC_BATCH_INCOMPLETE",
      message: "Some bank connections could not be synchronized.", action: "check_status", outcome: "partial",
    });
  });

  it("T24 publicFailure is the same allowlisted payload errorResponse serializes, without HTTP or legacy fields", async () => {
    const failure = {
      code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "partial",
      accountRefreshStatus: "succeeded", transactionOutcome: "unknown",
      stack: "SYNTHETIC_PRIVATE_STACK", cause: new Error("SYNTHETIC_PRIVATE_CAUSE"),
    } as const;
    const payload = JSON.parse(JSON.stringify(publicFailure(failure)));
    expect(payload).toStrictEqual({
      code: "SYNC_OUTCOME_UNCONFIRMED", message: unconfirmedMessage, action: "retry", outcome: "partial",
      accountRefreshStatus: "succeeded", transactionOutcome: "unknown",
    });
    const { error, ...fromResponse } = await errorResponse(failure, legacy).json();
    expect(error).toBe("Failed to sync transactions");
    expect(fromResponse).toStrictEqual(payload);
    expect(JSON.stringify(publicFailure(internalFailure))).toBe(JSON.stringify({ code: "INTERNAL_ERROR", message: internalMessage, action: "none" }));
  });

  it.each([
    ["UNAUTHENTICATED", 401], ["AUTH_UNAVAILABLE", 503], ["AUTH_UNVERIFIED", 500], ["PROVIDER_TIMEOUT", 504],
    ["SYNC_OUTCOME_UNCONFIRMED", 503], ["SYNC_ALREADY_IN_PROGRESS", 409], ["SYNC_SUPERSEDED", 409],
    ["ITEM_LOGIN_REQUIRED", 409], ["SYNC_BATCH_INCOMPLETE", 500], ["INTERNAL_ERROR", 500],
    // F2.4.6
    ["ITEM_REVOKED", 409], ["CONNECTION_OUTCOME_UNCONFIRMED", 503], ["ALREADY_CONNECTED", 409],
    ["REQUEST_DEADLINE_EXCEEDED", 504],
  ] as const)("T25 failureStatus(%s) is %i", (code, status) => {
    expect(failureStatus(code)).toBe(status);
  });

  // F2.4.6: each new shared code keeps its legacy error and fixed message, and
  // optional fields stay omitted when the failure does not carry them.
  it.each([
    {
      code: "ITEM_REVOKED", status: 409, failure: { code: "ITEM_REVOKED", action: "check_status", outcome: "not_applied" },
      legacy: { error: "ITEM_REVOKED" }, message: "This bank connection has been disconnected.",
    },
    {
      code: "CONNECTION_OUTCOME_UNCONFIRMED", status: 503,
      failure: { code: "CONNECTION_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "unknown" },
      legacy: { error: "Bank connection outcome is unconfirmed. Check your dashboard before reconnecting." },
      message: "Bank connection outcome is unconfirmed. Check your dashboard before reconnecting.",
    },
    {
      code: "ALREADY_CONNECTED", status: 409, failure: { code: "ALREADY_CONNECTED", action: "check_status" },
      legacy: { error: "This bank connection is already connected." }, message: "This bank connection is already connected.",
    },
    {
      code: "REQUEST_DEADLINE_EXCEEDED", status: 504, failure: { code: "REQUEST_DEADLINE_EXCEEDED", action: "retry" },
      legacy: { error: "Bank connection request failed" }, message: "The request did not complete in time.",
    },
  ] as const)("T26 $code -> $status with its legacy error and fixed message only", async ({ status, failure, legacy: legacyFields, message }) => {
    const withPrivateField = { ...failure, stack: "SYNTHETIC_PRIVATE_STACK" };
    const response = errorResponse(withPrivateField, legacyFields);
    expect(response.status).toBe(status);
    expect(await response.json()).toStrictEqual({ ...legacyFields, ...failure, message });
  });

  it("T16 serializes only the public failure fields", async () => {
    const failure = {
      ...internalFailure,
      stack: "SYNTHETIC_PRIVATE_STACK",
      internalDetails: "SYNTHETIC_INTERNAL_DETAILS",
      accessToken: "SYNTHETIC_TOKEN_CANARY",
    };
    const response = errorResponse(failure, legacy);
    expect(await response.json()).toStrictEqual({
      code: "INTERNAL_ERROR",
      action: "none",
      message: internalMessage,
      error: "Failed to sync transactions",
    });
  });
});

describe("classifySyncFailure followed by errorResponse", () => {
  it.each([
    {
      id: "C01", error: new SyncFailureError(new DeadlineError("PROVIDER_TIMEOUT"), "recorded", "succeeded"),
      status: 504, code: "PROVIDER_TIMEOUT", message: timeoutMessage, transactionOutcome: "not_applied",
    },
    {
      id: "C02", error: new SyncFailureError(
        new SyncCommitUnconfirmedError(new Error("Transaction acknowledgement lost")), "failed", "succeeded",
      ),
      status: 503, code: "SYNC_OUTCOME_UNCONFIRMED", message: unconfirmedMessage, transactionOutcome: "unknown",
    },
  ])("$id preserves account success with transaction outcome $transactionOutcome", async ({
    error, status, code, message, transactionOutcome,
  }) => {
    const failure = classifySyncFailure(error);
    assert.isDefined(failure);
    const response = errorResponse(failure, legacy);
    expect(response.status).toBe(status);
    expect(await response.json()).toStrictEqual({
      code, message, action: "retry", outcome: "partial",
      accountRefreshStatus: "succeeded", transactionOutcome,
      error: "Failed to sync transactions",
    });
  });
});
