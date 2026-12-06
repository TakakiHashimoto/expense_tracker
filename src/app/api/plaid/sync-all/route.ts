import { SyncCommitUnconfirmedError } from "@/features/plaid/server/db";
import { AccountCommitUnconfirmedError } from "@/features/plaid/server/rpcCommitOutcome";
import { preparation, canStartItem } from "@/features/plaid/server/deadline";
import { createPlaidClient } from "../lib/plaid.helper";
import { getPlaidError, logPlaidError } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";
import { createClient } from "@/lib/supabase/server";
import { createServerRoleClient } from "@/lib/supabase/server-role";
import { NextResponse } from "next/server";

import { SyncFailureError } from "@/features/plaid/server/syncFailureError";


async function handlePost() {
  try {
    const { supabase, auth } = await preparation(async () => {
      const supabase = await createClient();
      return { supabase, auth: await supabase.auth.getUser() };
    });
    const { data: { user }, error } = auth;

    if (error) {
      return NextResponse.json(
        { error: "Failed to fetch user" },
        { status: 404 },
      );
    }

    if (!user) {
      return NextResponse.json(
        { error: "User is not authenticated" },
        { status: 401 },
      );
    }

    const { data, error: plaidError } = await preparation(() => supabase
      .from("plaid_items")
      .select("id")
      .eq("user_id", user.id).retry(false));

    if (plaidError) {
      return NextResponse.json(
        { error: "Failed to fetch plaid items" },
        { status: 500 },
      );
    }

    if (!data || data.length === 0) {
      return NextResponse.json(
        { error: "No connected bank found" },
        { status: 404 },
      );
    }

    const client = createPlaidClient();

    const notAttemptedItems: string[] = [];
    const unconfirmedItems: string[] = [];
    const skippedItems: string[] = [];
    let addedCount = 0;
    let modifiedCount = 0;
    let removedCount = 0;
    // track how many item is busy
    let busyItemCount = 0;
    let syncedCount = 0;
    const failedItems: Array<{
      plaidItemId: string;
      error: "SYNC_SUPERSEDED" | "ITEM_LOGIN_REQUIRED" | "SYNC_FAILED";
    }> = [];

    const serverSupabase = createServerRoleClient();

    for (const plaidItem of data) {
      if (!canStartItem()) { notAttemptedItems.push(plaidItem.id); continue; }
      try {
        const { data: secret, error: secretError } = await preparation(() => serverSupabase
          .from("plaid_item_secrets")
          .select("access_token")
          .eq("plaid_item_id", plaidItem.id)
          .retry(false).single());

        if (secretError || !secret?.access_token) {
          throw new Error("Failed to fetch Plaid access token");
        }

        const result = await syncPlaidItem({
          supabase: serverSupabase,
          plaidItemUuid: plaidItem.id,
          plaidClient: client,
          userId: user.id,
          accessToken: secret.access_token,
          refreshAccount: true,
        });

        // if status is busy, skip this item
        if (result.status === "busy") {
          busyItemCount += 1;
          skippedItems.push(plaidItem.id);
          continue;
        }

        if (result.status === "login_required") {
          failedItems.push({
            plaidItemId: plaidItem.id,
            error: "ITEM_LOGIN_REQUIRED",
          });

          continue;
        }

        addedCount += result.addedCount;
        modifiedCount += result.modifiedCount;
        removedCount += result.removedCount;
        syncedCount += 1;
      } catch (syncError) {
        const originalError =
          syncError instanceof SyncFailureError
            ? syncError.originalError
            : syncError;
        logPlaidError("sync_all", originalError);
        if (originalError instanceof SyncCommitUnconfirmedError || originalError instanceof AccountCommitUnconfirmedError) {
          unconfirmedItems.push(plaidItem.id);
        }
        let error: "SYNC_SUPERSEDED" | "ITEM_LOGIN_REQUIRED" | "SYNC_FAILED" =
          "SYNC_FAILED";
        if (syncError instanceof SyncFailureError) {
          if (syncError.recordingStatus === "skipped") {
            error = "SYNC_SUPERSEDED";
            skippedItems.push(plaidItem.id);
          } else if (
            syncError.recordingStatus === "recorded" &&
            getPlaidError(originalError)?.error_code === "ITEM_LOGIN_REQUIRED"
          ) {
            error = "ITEM_LOGIN_REQUIRED";
          }
        }
        failedItems.push({ plaidItemId: plaidItem.id, error });
      }
    }
    // Process every Item while preserving non-2xx errors for existing clients.
    if (failedItems.length > 0 || notAttemptedItems.length > 0) {
      const failure =
        failedItems.find((item) => item.error === "SYNC_FAILED") ??
        failedItems.find((item) => item.error === "ITEM_LOGIN_REQUIRED") ??
        failedItems[0] ?? { plaidItemId: "", error: "SYNC_FAILED" };
      return NextResponse.json(
        {
          success: false,
          error:
            failure.error === "SYNC_FAILED"
              ? "Failed to sync transactions"
              : failure.error,
          message:
            failure.error === "ITEM_LOGIN_REQUIRED"
              ? "Your bank connection needs to be updated."
              : "Some bank connections could not be synchronized. Please retry.",
          ...(failure.error === "ITEM_LOGIN_REQUIRED"
            ? { plaidItemId: failure.plaidItemId }
            : {}),
          addedCount,
          modifiedCount,
          removedCount,
          busyItemCount,
          syncedItemCount: syncedCount,
          failedItems,
          notAttemptedItems, unconfirmedItems, skippedItems,
        },
        { status: failure.error === "SYNC_FAILED" ? 500 : 409 },
      );
    }
    return NextResponse.json({
      success: true,
      addedCount,
      modifiedCount,
      removedCount,
      busyItemCount,
      syncedItemCount: syncedCount,
      notAttemptedItems, unconfirmedItems, skippedItems,
    });
  } catch (e) {
    logPlaidError("sync_all", e);

    return NextResponse.json(
      { error: "Failed to sync dashboard transactions" },
      { status: 500 },
    );
  }
}

export const POST = withPlaidErrorBoundary("sync_all", handlePost);

export const maxDuration = 60;
