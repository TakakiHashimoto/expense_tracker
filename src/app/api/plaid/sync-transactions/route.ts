import { getPlaidError, logPlaidError } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import { createClient } from "@/lib/supabase/server";
import { NextRequest, NextResponse } from "next/server";
import { Configuration, PlaidApi, PlaidEnvironments } from "plaid";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";
import { grabUser } from "@/lib/getUser";
import { createServerRoleClient } from "@/lib/supabase/server-role";
import { SyncFailureError } from "@/features/plaid/server/syncFailureError";

const plaidClientId = process.env.PLAID_CLIENT_ID;
const plaidEnv = process.env.PLAID_ENV || "sandbox";
const plaidSecret = process.env.PLAID_SECRET;

async function handlePost(request: NextRequest) {
  try {
    if (!plaidClientId || !plaidSecret) {
      return NextResponse.json(
        { error: "Missing Plaid Credentials" },
        { status: 500 },
      );
    }
    const supabase = await createClient();
    const user = await grabUser(supabase);
    const { plaid_item_uuid } = await request.json(); // This is internal DB plaid_items_id = plaid_items.id

    if (!plaid_item_uuid) {
      return NextResponse.json(
        { error: "Missing plaid item uuid" },
        { status: 400 },
      );
    }

    // fetching transaction cursor, which is needed for transaction syncing
    const { data: cursorData, error: cursorError } = await supabase
      .from("plaid_items")
      .select("id")
      .eq("id", plaid_item_uuid)
      .eq("user_id", user.id)
      .single();

    if (cursorError || !cursorData) {
      throw new Error("Failed to fetch plaid items");
    }

    const serverRoleSupabase = createServerRoleClient();

    const { data, error: secretError } = await serverRoleSupabase
      .from("plaid_item_secrets")
      .select("access_token")
      .eq("plaid_item_id", cursorData.id)
      .single();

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

    const config = new Configuration({
      basePath: PlaidEnvironments[plaidEnv],
      baseOptions: {
        headers: {
          "PLAID-CLIENT-ID": plaidClientId,
          "PLAID-SECRET": plaidSecret,
        },
      },
    });

    const client = new PlaidApi(config);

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
        return NextResponse.json(
          {
            error: "SYNC_ALREADY_IN_PROGRESS",
            message: "This bank connection is already being synced.",
          },
          { status: 409 },
        );
      }

      if (data.status === "login_required") {
        return NextResponse.json(
          {
            error: "ITEM_LOGIN_REQUIRED",
            message: "Your bank connection needs to be updated.",
            plaidItemId: plaid_item_uuid,
          },
          { status: 409 },
        );
      }

      return NextResponse.json({
        success: true,
        addedCount: data.addedCount,
        removedCount: data.removedCount,
        modifiedCount: data.modifiedCount,
      });
    } catch (syncError) {
      const originalError =
        syncError instanceof SyncFailureError
          ? syncError.originalError
          : syncError;
      logPlaidError("sync_transactions", originalError);
      if (
        syncError instanceof SyncFailureError &&
        syncError.recordingStatus === "skipped"
      ) {
        return NextResponse.json(
          {
            error: "SYNC_SUPERSEDED",
            message: "This sync attempt is no longer valid.",
          },
          { status: 409 },
        );
      }
      const plaidError = getPlaidError(originalError);
      const errorCode = plaidError?.error_code ?? "SYNC_FAILED";
      const requiresUpdate = errorCode === "ITEM_LOGIN_REQUIRED";

      if (
        requiresUpdate &&
        syncError instanceof SyncFailureError &&
        syncError.recordingStatus === "recorded"
      ) {
        return NextResponse.json(
          {
            error: "ITEM_LOGIN_REQUIRED",
            message: "Your bank connection needs to be updated.",
            plaidItemId: plaid_item_uuid,
          },
          { status: 409 },
        );
      }

      return NextResponse.json(
        { error: "Failed to sync transactions" },
        { status: 500 },
      );
    }
  } catch (syncError) {
    logPlaidError("sync_transactions", syncError);
    return NextResponse.json(
      { error: "Failed to sync transactions" },
      { status: 500 },
    );
  }
}

export const POST = withPlaidErrorBoundary("sync_transactions", handlePost);
