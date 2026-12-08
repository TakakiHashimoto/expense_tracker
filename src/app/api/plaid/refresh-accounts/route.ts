import { preparation } from "@/features/plaid/server/deadline";
import { logPlaidError } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import { BODY_LIMITS, readJsonObject } from "../lib/requestBody";
import { NextRequest, NextResponse } from "next/server";
import { createPlaidClient, getPlaidError } from "../lib/plaid.helper";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";
import { createServerRoleClient } from "@/lib/supabase/server-role";
import {
  SyncFailureError,
  type AccountRefreshStatus,
} from "@/features/plaid/server/syncFailureError";
import { ApiAuthError, requireApiUser } from "@/lib/auth/requireApiUser";
import {
  classifySyncFailure,
  getSyncProgress,
  type ClassifiedFailure,
} from "@/features/plaid/server/failure";
import { errorResponse } from "../lib/errorResponse";
import { unstable_rethrow } from "next/navigation";

type RefreshLegacyFields = {
  success?: false;
  plaidItemId?: string;
  transactionSyncStatus?: "busy" | "unconfirmed";
};

/** accountRefreshSucceeded is derived from the same accountRefreshStatus the
 * response carries, so the two legacy fields can never contradict each other. */
function refreshFailure(
  failure: ClassifiedFailure,
  error: string,
  legacy: RefreshLegacyFields = {},
) {
  return errorResponse(failure, {
    error,
    success: legacy.success,
    plaidItemId: legacy.plaidItemId,
    transactionSyncStatus: legacy.transactionSyncStatus,
    accountRefreshSucceeded: failure.accountRefreshStatus === "succeeded",
  });
}

/** Existing legacy error strings, which distinguish an account refresh failure
 * from a transaction sync failure after the accounts were refreshed. */
function legacyFailureError(status: AccountRefreshStatus | undefined) {
  if (status === "unconfirmed") return "Account refresh outcome is unconfirmed";
  if (status === "succeeded") return "Failed to sync transactions";
  return "Failed to refresh accounts";
}

async function handlePost(req: NextRequest) {
  const { plaidItemUuid } = await readJsonObject(req, BODY_LIMITS.id);

  if (typeof plaidItemUuid !== "string" || plaidItemUuid === "") {
    return NextResponse.json(
      { error: "plaid item uuid is missing" },
      { status: 400 },
    );
  }

  try {
    const { supabase, user } = await requireApiUser();

    // get plaid id
    const { data: plaidItem, error: plaidError } = await preparation(() =>
      supabase
        .from("plaid_items")
        .select("id, transactions_cursor")
        .eq("user_id", user.id)
        .eq("id", plaidItemUuid)
        .retry(false)
        .single(),
    );

    if (!plaidItem || plaidError) {
      return NextResponse.json(
        { error: "Failed to fetch plaid items" },
        { status: 400 },
      );
    }

    // get access token
    const serverSupabase = createServerRoleClient();

    const { data: accessToken, error: secretError } = await preparation(() =>
      serverSupabase
        .from("plaid_item_secrets")
        .select("access_token")
        .eq("plaid_item_id", plaidItem.id)
        .retry(false)
        .single(),
    );

    if (!accessToken || secretError) {
      return NextResponse.json(
        { error: "Failed to fetch access token" },
        { status: 500 },
      );
    }

    const plaidClient = createPlaidClient();

    try {
      const result = await syncPlaidItem({
        supabase: serverSupabase,
        userId: user.id,
        plaidClient,
        plaidItemUuid: plaidItem.id,
        accessToken: accessToken.access_token,
        refreshAccount: true,
        refreshAccountsFirst: true,
      });

      // The lease was not acquired: nothing was applied. This does not prove
      // that another sync is running or has completed.
      if (result.status === "busy") {
        return refreshFailure(
          {
            code: "SYNC_ALREADY_IN_PROGRESS",
            action: "check_status",
            outcome: "not_applied",
            accountRefreshStatus: "not_completed",
          },
          "SYNC_BUSY",
          { success: false, transactionSyncStatus: "busy" },
        );
      }

      if (result.status === "login_required") {
        return refreshFailure(
          {
            code: "ITEM_LOGIN_REQUIRED",
            action: "reconnect",
            outcome: "not_applied",
            accountRefreshStatus: "not_completed",
          },
          "ITEM_LOGIN_REQUIRED",
          { plaidItemId: plaidItem.id },
        );
      }

      return NextResponse.json({
        success: true,
        accountRefreshSucceeded: true,
        accountRefreshStatus: "succeeded",
        transactionSyncStatus: "synced",
        addedCount: result.addedCount,
        modifiedCount: result.modifiedCount,
        removedCount: result.removedCount,
      });
    } catch (syncError) {
      unstable_rethrow(syncError);

      const originalError =
        syncError instanceof SyncFailureError
          ? syncError.originalError
          : syncError;

      logPlaidError("refresh_accounts", originalError);

      const progress = getSyncProgress(syncError);
      const classifiedFailure = classifySyncFailure(syncError);

      // 1. An unknown commit outcome is never overridden by recording metadata.
      if (classifiedFailure?.code === "SYNC_OUTCOME_UNCONFIRMED") {
        const transactionUnknown =
          classifiedFailure.transactionOutcome === "unknown";
        return refreshFailure(
          classifiedFailure,
          transactionUnknown
            ? "TRANSACTION_SYNC_OUTCOME_UNCONFIRMED"
            : legacyFailureError(classifiedFailure.accountRefreshStatus),
          transactionUnknown ? { transactionSyncStatus: "unconfirmed" } : {},
        );
      }

      // Legacy compatibility: the worker wraps every failure after lease
      // acquisition, so an unwrapped error never followed account work. It is
      // reported as not_completed, without any financial outcome.
      const accountRefreshStatus =
        progress.accountRefreshStatus ?? "not_completed";

      // 2. Superseded synchronization. Every ambiguous commit was handled
      // above, so a transaction commit was either never attempted or confirmed
      // rejected (see syncPlaidItem).
      if (
        syncError instanceof SyncFailureError &&
        syncError.recordingStatus === "skipped"
      ) {
        return refreshFailure(
          {
            code: "SYNC_SUPERSEDED",
            action: "check_status",
            ...progress,
            outcome: progress.outcome ?? "not_applied",
            transactionOutcome: "not_applied",
          },
          "SYNC_SUPERSEDED",
        );
      }

      // 3. Confirmed bank reauthentication requirement. Every provider call
      // precedes the transaction commit, so transactions were not applied.
      if (
        getPlaidError(originalError)?.error_code === "ITEM_LOGIN_REQUIRED" &&
        syncError instanceof SyncFailureError &&
        syncError.recordingStatus === "recorded"
      ) {
        return refreshFailure(
          {
            code: "ITEM_LOGIN_REQUIRED",
            action: "reconnect",
            ...progress,
            outcome: progress.outcome ?? "not_applied",
            transactionOutcome: "not_applied",
          },
          "ITEM_LOGIN_REQUIRED",
          { plaidItemId: plaidItem.id },
        );
      }

      // 4. Other known synchronization failures (provider timeout).
      if (classifiedFailure !== undefined) {
        return refreshFailure(
          classifiedFailure,
          legacyFailureError(classifiedFailure.accountRefreshStatus),
        );
      }

      // 5. Unexpected failure: keep confirmed progress, invent nothing else.
      return refreshFailure(
        {
          code: "INTERNAL_ERROR",
          action: "none",
          ...progress,
          accountRefreshStatus,
        },
        legacyFailureError(accountRefreshStatus),
      );
    }
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof ApiAuthError) {
      logPlaidError("authenticate", error.cause);
      return errorResponse(error.failure, {
        error: "Failed to refresh accounts",
      });
    }
    logPlaidError("refresh_accounts", error);
    return errorResponse(
      { code: "INTERNAL_ERROR", action: "none" },
      { error: "Failed to refresh accounts" },
    );
  }
}

export const POST = withPlaidErrorBoundary("refresh_accounts", handlePost);

export const maxDuration = 60;
