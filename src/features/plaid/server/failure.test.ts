import { describe, expect, it } from "vitest";
import { SyncCommitUnconfirmedError } from "./db";
import { DeadlineError } from "./deadline";
import { classifySyncFailure, getSyncProgress } from "./failure";
import {
  AccountCommitUnconfirmedError,
  AccountFencingRejectedError,
} from "./rpcCommitOutcome";
import { SyncFailureError } from "./syncFailureError";
import {
  LeaseAcquisitionRejectedError,
  LeaseAcquisitionUnconfirmedError,
} from "./syncLease";

describe("classifySyncFailure", () => {
  it.each([
    ["T01", "not_completed", "not_applied"],
    ["T02", "succeeded", "partial"],
  ] as const)("%s preserves account status %s on provider timeout", (_, accounts, outcome) => {
    const error = new SyncFailureError(new DeadlineError("PROVIDER_TIMEOUT"), "recorded", accounts);
    expect(classifySyncFailure(error)).toStrictEqual({
      code: "PROVIDER_TIMEOUT",
      action: "retry",
      outcome,
      accountRefreshStatus: accounts,
      transactionOutcome: "not_applied",
    });
  });

  it("T03 leaves the account commit unconfirmed and the transactions unapplied", () => {
    const cause = new AccountCommitUnconfirmedError(new Error("Account acknowledgement lost"));
    const error = new SyncFailureError(cause, "failed", "unconfirmed");
    expect(classifySyncFailure(error)).toStrictEqual({
      code: "SYNC_OUTCOME_UNCONFIRMED",
      action: "retry",
      outcome: "unknown",
      accountRefreshStatus: "unconfirmed",
      transactionOutcome: "not_applied",
    });
  });

  it.each([
    ["T04", "not_requested", "unknown"],
    ["T05", "succeeded", "partial"],
  ] as const)("%s preserves account status %s on an unconfirmed transaction commit", (_, accounts, outcome) => {
    const cause = new SyncCommitUnconfirmedError(new Error("Transaction acknowledgement lost"));
    const error = new SyncFailureError(cause, "failed", accounts);
    expect(classifySyncFailure(error)).toStrictEqual({
      code: "SYNC_OUTCOME_UNCONFIRMED",
      action: "retry",
      outcome,
      accountRefreshStatus: accounts,
      transactionOutcome: "unknown",
    });
  });

  it("T06 defers account fencing rejection", () => {
    const error = new SyncFailureError(new AccountFencingRejectedError(), "skipped", "not_completed");
    expect(classifySyncFailure(error)).toBeUndefined();
  });

  it("T07 defers a skipped provider timeout even after account success", () => {
    const error = new SyncFailureError(new DeadlineError("PROVIDER_TIMEOUT"), "skipped", "succeeded");
    expect(classifySyncFailure(error)).toBeUndefined();
  });

  it("T08 leaves a provider timeout without sync context unclassified", () => {
    expect(classifySyncFailure(new DeadlineError("PROVIDER_TIMEOUT"))).toBeUndefined();
  });

  it("T09 leaves an unexpected error unclassified", () => {
    expect(classifySyncFailure(new Error("Unexpected failure"))).toBeUndefined();
  });

  it.each(["DATABASE_TIMEOUT", "SYNC_DEADLINE_EXCEEDED", "SYNC_PAGINATION_LIMIT"] as const)(
    "T10 leaves %s unclassified with and without sync context",
    (code) => {
      const error = new DeadlineError(code);
      expect(classifySyncFailure(error)).toBeUndefined();
      expect(classifySyncFailure(new SyncFailureError(error, "recorded", "succeeded"))).toBeUndefined();
    },
  );

  it.each([
    new LeaseAcquisitionRejectedError(new Error("Lease update rejected")),
    new LeaseAcquisitionUnconfirmedError("unexpected_row"),
  ])("T11 leaves $name unclassified", (error) => {
    expect(classifySyncFailure(error)).toBeUndefined();
  });

  it.each([
    null,
    undefined,
    "SyncCommitUnconfirmedError",
    { name: "DeadlineError", code: "PROVIDER_TIMEOUT", message: "PROVIDER_TIMEOUT" },
    42,
  ])("T12 leaves unsupported value %j unclassified", (value) => {
    expect(classifySyncFailure(value)).toBeUndefined();
    expect(classifySyncFailure(new SyncFailureError(value, "recorded"))).toBeUndefined();
  });

  it("preserves financial outcomes when failure recording itself fails", () => {
    const error = new SyncFailureError(new DeadlineError("PROVIDER_TIMEOUT"), "failed", "succeeded");
    expect(classifySyncFailure(error)).toStrictEqual({
      code: "PROVIDER_TIMEOUT",
      action: "retry",
      outcome: "partial",
      accountRefreshStatus: "succeeded",
      transactionOutcome: "not_applied",
    });
  });
});

describe("getSyncProgress", () => {
  it.each([
    ["succeeded", { accountRefreshStatus: "succeeded", outcome: "partial" }],
    ["unconfirmed", { accountRefreshStatus: "unconfirmed", outcome: "unknown" }],
    ["not_completed", { accountRefreshStatus: "not_completed" }],
    ["not_requested", { accountRefreshStatus: "not_requested" }],
  ] as const)("maps confirmed account status %s without inventing other outcomes", (status, expected) => {
    expect(getSyncProgress(new SyncFailureError(new Error("synthetic"), "recorded", status))).toStrictEqual(expected);
  });

  it.each([
    new Error("synthetic"),
    new DeadlineError("SYNC_DEADLINE_EXCEEDED"),
    new SyncCommitUnconfirmedError(new Error("synthetic")),
    undefined,
  ])("returns no progress for an unwrapped error (%s)", (error) => {
    expect(getSyncProgress(error)).toStrictEqual({});
  });
});
