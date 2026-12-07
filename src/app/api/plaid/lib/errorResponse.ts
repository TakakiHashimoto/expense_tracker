import "server-only";

import { NextResponse } from "next/server";

import type {
  ClassifiedFailure,
  FailureCode,
} from "@/features/plaid/server/failure";

type HttpErrorDefinition = { status: number; message: string };

type LegacyErrorOptions = {
  error: string | { message: string };
  success?: false;
  plaidItemId?: string;
  /** Refresh Accounts compatibility. Callers derive it from
   * failure.accountRefreshStatus === "succeeded"; it is never a second source of truth. */
  accountRefreshSucceeded?: boolean;
  /** Refresh Accounts compatibility for non-synced transaction results. */
  transactionSyncStatus?: "busy" | "unconfirmed";
};

const HTTP_ERROR_MAP: Record<FailureCode, HttpErrorDefinition> = {
  UNAUTHENTICATED: { status: 401, message: "Please sign in to continue." },
  AUTH_UNAVAILABLE: {
    status: 503,
    message: "Authentication is temporarily unavailable.",
  },
  PROVIDER_TIMEOUT: {
    status: 504,
    message: "The bank data request timed out.",
  },
  SYNC_OUTCOME_UNCONFIRMED: {
    status: 503,
    message:
      "The sync outcome could not be confirmed. Some changes may already have been saved.",
  },
  INTERNAL_ERROR: { status: 500, message: "An unexpected error occurred." },
  AUTH_UNVERIFIED: {
    status: 500,
    message:
      "Authentication could not be verified. If your session has expired, sign in again.",
  },
  SYNC_ALREADY_IN_PROGRESS: {
    status: 409,
    message: "This bank connection is already being synced.",
  },
  SYNC_SUPERSEDED: {
    status: 409,
    message: "This sync attempt is no longer valid.",
  },
  ITEM_LOGIN_REQUIRED: {
    status: 409,
    message: "Your bank connection needs to be updated.",
  },
  SYNC_BATCH_INCOMPLETE: {
    status: 500,
    message: "Some bank connections could not be synchronized.",
  },
  ITEM_REVOKED: {
    status: 409,
    message: "This bank connection has been disconnected.",
  },
  CONNECTION_OUTCOME_UNCONFIRMED: {
    status: 503,
    message:
      "Bank connection outcome is unconfirmed. Check your dashboard before reconnecting.",
  },
  ALREADY_CONNECTED: {
    status: 409,
    message: "This bank connection is already connected.",
  },
  REQUEST_DEADLINE_EXCEEDED: {
    status: 504,
    message: "The request did not complete in time.",
  },
};

/** The allowlisted public fields of a failure, with its fixed public message.
 * Pure: used for top-level responses and for nested per-Item failures.
 * Absent optional fields stay undefined and are omitted by JSON serialization. */
export type PublicFailure = {
  code: FailureCode;
  message: string;
  action: ClassifiedFailure["action"];
  outcome?: ClassifiedFailure["outcome"];
  accountRefreshStatus?: ClassifiedFailure["accountRefreshStatus"];
  transactionOutcome?: ClassifiedFailure["transactionOutcome"];
};

export function publicFailure(failure: ClassifiedFailure): PublicFailure {
  return {
    code: failure.code,
    message: HTTP_ERROR_MAP[failure.code].message,
    action: failure.action,
    outcome: failure.outcome,
    accountRefreshStatus: failure.accountRefreshStatus,
    transactionOutcome: failure.transactionOutcome,
  };
}

export function failureStatus(code: FailureCode): number {
  return HTTP_ERROR_MAP[code].status;
}

export function errorResponse(
  failure: ClassifiedFailure,
  legacy: LegacyErrorOptions,
): NextResponse {
  return NextResponse.json(
    {
      error: legacy.error,
      success: legacy.success,
      plaidItemId: legacy.plaidItemId,
      accountRefreshSucceeded: legacy.accountRefreshSucceeded,
      transactionSyncStatus: legacy.transactionSyncStatus,
      ...publicFailure(failure),
    },
    { status: failureStatus(failure.code) },
  );
}
