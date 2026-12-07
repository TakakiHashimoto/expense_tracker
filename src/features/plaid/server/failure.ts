import "server-only";

import { DeadlineError } from "./deadline";
import {
  type AccountRefreshStatus,
  SyncFailureError,
} from "./syncFailureError";
import { SyncCommitUnconfirmedError } from "./db";
import { AccountCommitUnconfirmedError } from "./rpcCommitOutcome";

export type FailureCode =
  | "UNAUTHENTICATED"
  | "AUTH_UNAVAILABLE"
  | "AUTH_UNVERIFIED"
  | "PROVIDER_TIMEOUT"
  | "SYNC_OUTCOME_UNCONFIRMED"
  | "SYNC_ALREADY_IN_PROGRESS"
  | "SYNC_SUPERSEDED"
  | "ITEM_LOGIN_REQUIRED"
  // Batch level only (Sync All): failures that no single code describes.
  | "SYNC_BATCH_INCOMPLETE"
  // Update Link Token: the owned Item is revoked; no Link session can repair it.
  | "ITEM_REVOKED"
  // Exchange: the public token may have been exchanged (an external Item may
  // exist) but initialization is not confirmed. Never a replay instruction.
  | "CONNECTION_OUTCOME_UNCONFIRMED"
  // Exchange: initialization found this Item already connected.
  | "ALREADY_CONNECTED"
  // Route root (error boundary): no response before the route deadline. Not a
  // provider timeout; what was applied depends on the operation.
  | "REQUEST_DEADLINE_EXCEEDED"
  | "INTERNAL_ERROR";

export type FailureAction =
  | "retry"
  | "check_status"
  | "reconnect"
  | "sign_in"
  | "none";

export type FailureOutcome = "not_applied" | "unknown" | "partial";

export type ClassifiedFailure = {
  code: FailureCode;
  action: FailureAction;
  outcome?: FailureOutcome;
  accountRefreshStatus?: AccountRefreshStatus;
  transactionOutcome?: "not_applied" | "unknown";
};

/**
 * Confirmed progress carried by a worker failure, independent of its cause.
 * Only a SyncFailureError carries progress: an unwrapped error yields nothing,
 * so no financial outcome is invented for it. "not_completed" and
 * "not_requested" keep the account status without implying an outcome.
 */
export function getSyncProgress(
  error: unknown,
): Pick<ClassifiedFailure, "accountRefreshStatus" | "outcome"> {
  if (!(error instanceof SyncFailureError)) {
    return {};
  }

  const accountRefreshStatus = error.accountRefreshStatus;

  if (accountRefreshStatus === "succeeded") {
    return { accountRefreshStatus, outcome: "partial" };
  }

  if (accountRefreshStatus === "unconfirmed") {
    return { accountRefreshStatus, outcome: "unknown" };
  }

  return { accountRefreshStatus };
}

export function classifySyncFailure(
  error: unknown,
): ClassifiedFailure | undefined {
  const syncFailure = error instanceof SyncFailureError ? error : undefined;

  const originalError =
    syncFailure !== undefined ? syncFailure.originalError : error;

  const accountStatus = syncFailure?.accountRefreshStatus;

  // 1. Account commit outcome is unknown.
  if (originalError instanceof AccountCommitUnconfirmedError) {
    return {
      code: "SYNC_OUTCOME_UNCONFIRMED",
      action: "retry",
      outcome: "unknown",
      accountRefreshStatus: "unconfirmed",
      transactionOutcome: "not_applied",
    };
  }

  // 2. Transaction commit outcome is unknown.
  if (originalError instanceof SyncCommitUnconfirmedError) {
    return {
      code: "SYNC_OUTCOME_UNCONFIRMED",
      action: "retry",
      outcome: accountStatus === "succeeded" ? "partial" : "unknown",
      accountRefreshStatus: accountStatus,
      transactionOutcome: "unknown",
    };
  }

  // 3. Preserve existing fencing/recovery handling.
  if (syncFailure?.recordingStatus === "skipped") {
    return undefined;
  }

  // 4. Provider timeout during synchronization.
  if (
    syncFailure !== undefined &&
    originalError instanceof DeadlineError &&
    originalError.code === "PROVIDER_TIMEOUT"
  ) {
    return {
      code: "PROVIDER_TIMEOUT",
      action: "retry",
      outcome:
        accountStatus === "succeeded"
          ? "partial"
          : accountStatus === "unconfirmed"
            ? "unknown"
            : "not_applied",
      accountRefreshStatus: accountStatus,
      transactionOutcome: "not_applied",
    };
  }

  return undefined;
}
