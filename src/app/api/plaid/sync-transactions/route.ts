import { preparation } from "@/features/plaid/server/deadline";
import { createPlaidClient } from "../lib/plaid.helper";
import { getPlaidError, logPlaidError } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import {
  BODY_LIMITS,
  readJsonObject,
  requestBodyFailure,
} from "../lib/requestBody";
import { NextRequest, NextResponse } from "next/server";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";
import { createServerRoleClient } from "@/lib/supabase/server-role";
import { SyncFailureError } from "@/features/plaid/server/syncFailureError";
import { ApiAuthError, requireApiUser } from "@/lib/auth/requireApiUser";
import {
  classifySyncFailure,
  getSyncProgress,
} from "@/features/plaid/server/failure";
import { errorResponse } from "../lib/errorResponse";
import { unstable_rethrow } from "next/navigation";

const plaidClientId = process.env.PLAID_CLIENT_ID;
const plaidSecret = process.env.PLAID_SECRET;

async function handlePost(request: NextRequest) {
  try {
    if (!plaidClientId || !plaidSecret) {
      return errorResponse(
        { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied" },
        { error: "Missing Plaid Credentials" },
      );
    }
    const { supabase, user } = await requireApiUser();
    const { plaid_item_uuid } = await readJsonObject(request, BODY_LIMITS.id); // This is internal DB plaid_items_id = plaid_items.id

    if (typeof plaid_item_uuid !== "string" || plaid_item_uuid === "") {
      return NextResponse.json(
        { error: "Missing plaid item uuid" },
        { status: 400 },
      );
    }

    // fetching transaction cursor, which is needed for transaction syncing
    const { data: cursorData, error: cursorError } = await preparation(() =>
      supabase
        .from("plaid_items")
        .select("id")
        .eq("id", plaid_item_uuid)
        .eq("user_id", user.id)
        .retry(false)
        .single(),
    );

    if (cursorError || !cursorData) {
      throw new Error("Failed to fetch plaid items");
    }

    const serverRoleSupabase = createServerRoleClient();

    const { data, error: secretError } = await preparation(() =>
      serverRoleSupabase
        .from("plaid_item_secrets")
        .select("access_token")
        .eq("plaid_item_id", cursorData.id)
        .retry(false)
        .single(),
    );

    if (secretError || !data) {
      return NextResponse.json({ error: "Couldn't find " }, { status: 404 });
    }

    // You also need access token for transaction syncing
    const access_token = data.access_token;

    if (!access_token) {
      return NextResponse.json(
        { error: "access_token not found" },
        { status: 404 },
      );
    }

    const client = createPlaidClient();

    try {
      const data = await syncPlaidItem({
        supabase: serverRoleSupabase,
        userId: user.id,
        plaidClient: client,
        plaidItemUuid: cursorData.id,
        accessToken: access_token,
        refreshAccount: true,
      });

      // if session is ocupied, then return conflict
      if (data.status === "busy") {
        return errorResponse(
          {
            code: "SYNC_ALREADY_IN_PROGRESS",
            action: "check_status",
            outcome: "not_applied",
          },
          { error: "SYNC_ALREADY_IN_PROGRESS" },
        );
      }

      if (data.status === "login_required") {
        return errorResponse(
          {
            code: "ITEM_LOGIN_REQUIRED",
            action: "reconnect",
            outcome: "not_applied",
          },
          { error: "ITEM_LOGIN_REQUIRED", plaidItemId: plaid_item_uuid },
        );
      }

      return NextResponse.json({
        success: true,
        addedCount: data.addedCount,
        removedCount: data.removedCount,
        modifiedCount: data.modifiedCount,
      });
    } catch (syncError) {
      unstable_rethrow(syncError);

      const originalError =
        syncError instanceof SyncFailureError
          ? syncError.originalError
          : syncError;

      logPlaidError("sync_transactions", originalError);

      const progress = getSyncProgress(syncError);
      const classifiedFailure = classifySyncFailure(syncError);

      // 1. An unknown commit outcome is never overridden by recording metadata.
      if (classifiedFailure?.code === "SYNC_OUTCOME_UNCONFIRMED") {
        return errorResponse(classifiedFailure, {
          error: "Failed to sync transactions",
        });
      }

      // 2. Superseded synchronization.
      if (
        syncError instanceof SyncFailureError &&
        syncError.recordingStatus === "skipped"
      ) {
        return errorResponse(
          {
            code: "SYNC_SUPERSEDED",
            action: "check_status",
            ...progress,
            outcome: progress.outcome ?? "not_applied",
            transactionOutcome: "not_applied",
          },
          { error: "SYNC_SUPERSEDED" },
        );
      }

      // 3. Confirmed bank reauthentication requirement.
      const plaidError = getPlaidError(originalError);

      if (
        plaidError?.error_code === "ITEM_LOGIN_REQUIRED" &&
        syncError instanceof SyncFailureError &&
        syncError.recordingStatus === "recorded"
      ) {
        return errorResponse(
          {
            code: "ITEM_LOGIN_REQUIRED",
            action: "reconnect",
            ...progress,
            outcome: progress.outcome ?? "not_applied",
            transactionOutcome: "not_applied",
          },
          { error: "ITEM_LOGIN_REQUIRED", plaidItemId: plaid_item_uuid },
        );
      }

      // 4. Other known synchronization failures.
      if (classifiedFailure !== undefined) {
        return errorResponse(classifiedFailure, {
          error: "Failed to sync transactions",
        });
      }

      // 5. Unexpected or unsupported failure.
      return errorResponse(
        { code: "INTERNAL_ERROR", action: "none", ...progress },
        { error: "Failed to sync transactions" },
      );
    }
  } catch (error) {
    unstable_rethrow(error);
    const bodyFailure = requestBodyFailure(error);
    if (bodyFailure) {
      return bodyFailure;
    }
    if (error instanceof ApiAuthError) {
      logPlaidError("authenticate", error.cause);
      return errorResponse(error.failure, {
        error: "Failed to sync transactions",
      });
    }
    logPlaidError("sync_transactions", error);
    return errorResponse(
      { code: "INTERNAL_ERROR", action: "none" },
      { error: "Failed to sync transactions" },
    );
  }
}

export const POST = withPlaidErrorBoundary("sync_transactions", handlePost);

export const maxDuration = 60;
