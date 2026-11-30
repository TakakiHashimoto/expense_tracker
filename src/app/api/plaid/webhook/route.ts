import { logPlaidError } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import { NextRequest, NextResponse } from "next/server";
import { PlaidWebhookBody } from "../type/plaidwebhook.type";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";
import { SyncFailureError } from "@/features/plaid/server/syncFailureError";
import { createPlaidClient, getPlaidError } from "../lib/plaid.helper";
import { createServerRoleClient } from "@/lib/supabase/server-role";
import { verifyPlaidWebhook } from "./verifyWebhooks";
import { recordItemError } from "@/features/plaid/server/recordItemError";

async function handlePost(req: NextRequest) {
  const rawBody = await req.text();
  const isVerified = await verifyPlaidWebhook({
    rawBody,
    plaidVerificationHeader: req.headers.get("plaid-verification"),
  });

  if (!isVerified) {
    return NextResponse.json(
      { error: "Invalid Plaid webhook signature" },
      { status: 401 },
    );
  }
  const body = JSON.parse(rawBody) as PlaidWebhookBody;

  if (!body.item_id) {
    return NextResponse.json({ error: "Missing item id" }, { status: 400 });
  }

  const supabase = createServerRoleClient();

  // get information needed for syncPlaidItem
  const { data: plaidItem, error: plaidError } = await supabase
    .from("plaid_items")
    .select("id, user_id, plaid_item_id, status")
    .eq("plaid_item_id", body.item_id)
    .maybeSingle();

  if (plaidError) {
    throw new Error("Failed to fetch Plaid Item", { cause: plaidError });
  }

  if (!plaidItem || plaidItem.status === "revoked") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  if (
    body.webhook_type === "ITEM" &&
    body.webhook_code === "ERROR" &&
    body.error?.error_code === "ITEM_LOGIN_REQUIRED"
  ) {
    const recorded = await recordItemError({
      supabase,
      userId: plaidItem.user_id,
      plaidItemUuid: plaidItem.id,
    });

    if (!recorded) return NextResponse.json({ ok: true, ignored: true });

    return NextResponse.json(
      { ok: true, message: "Login is required" },
      { status: 200 },
    );
  }

  if (
    body.webhook_type === "ITEM" &&
    body.webhook_code === "USER_PERMISSION_REVOKED"
  ) {
    const { data: revokedItem, error } = await supabase
      .from("plaid_items")
      .update({
        status: "revoked",
        updated_at: new Date().toISOString(),
        sync_lock_token: null,
        sync_lock_expires_at: null,
      })
      .eq("id", plaidItem.id)
      .eq("user_id", plaidItem.user_id)
      .neq("status", "revoked")
      .select("id")
      .maybeSingle();

    if (error) {
      throw new Error("Failed to revoke Plaid Item", { cause: error });
    }

    if (!revokedItem) {
      return NextResponse.json({ ok: true, ignored: true });
    }

    return NextResponse.json({
      ok: true,
      message: "This item has become revoked",
    });
  }

  if (body.webhook_type === "ITEM" && body.webhook_code === "LOGIN_REPAIRED") {
    const now = new Date().toISOString();

    const { data: repairedItem, error } = await supabase
      .from("plaid_items")
      .update({
        status: "active",
        last_sync_error: null,
        updated_at: now,
        sync_lock_token: null,
        sync_lock_expires_at: null,
      })
      .eq("id", plaidItem.id)
      .eq("user_id", plaidItem.user_id)
      .eq("status", "error")
      .eq("last_sync_error", "ITEM_LOGIN_REQUIRED")
      .select("id")
      .maybeSingle();

    if (error) {
      throw new Error("Failed to record repaired Plaid Item", { cause: error });
    }

    if (!repairedItem) {
      return NextResponse.json({ ok: true, ignored: true });
    }

    return NextResponse.json({ ok: true });
  }

  if (
    body.webhook_type === "TRANSACTIONS" &&
    body.webhook_code === "SYNC_UPDATES_AVAILABLE"
  ) {
    const { data: secret, error: secretError } = await supabase
      .from("plaid_item_secrets")
      .select("access_token")
      .eq("plaid_item_id", plaidItem.id)
      .single();

    if (!secret || secretError) {
      logPlaidError("webhook", secretError);
      return NextResponse.json(
        { error: "Missing access token" },
        { status: 500 },
      );
    }

    const client = createPlaidClient();
    try {
      const result = await syncPlaidItem({
        supabase,
        userId: plaidItem.user_id,
        plaidClient: client,
        plaidItemUuid: plaidItem.id,
        accessToken: secret.access_token,
        refreshAccount: true,
      });

      if (result.status === "busy") {
        return NextResponse.json(
          { ok: false, retry: true, reason: "SYNC_ALREADY_IN_PROGRESS" },
          { status: 429, headers: { "Retry-After": "30" } },
        );
      }

      if (result.status === "login_required") {
        return NextResponse.json({
          ok: true,
          error: "ITEM_LOGIN_REQUIRED",
          message: "Your bank connection needs to be updated.",
          plaidItemId: plaidItem.id,
        });
      }

      return NextResponse.json({
        ok: true,
        added: result.addedCount,
        modified: result.modifiedCount,
        removed: result.removedCount,
      });
    } catch (e) {
      const originalError = e instanceof SyncFailureError ? e.originalError : e;
      logPlaidError("webhook", originalError);
      if (e instanceof SyncFailureError && e.recordingStatus === "skipped") {
        // false cannot distinguish a transient fence from absence/revocation.
        // Request redelivery without claiming another worker succeeded.
        return NextResponse.json(
          { ok: false, retry: true, reason: "SYNC_SUPERSEDED" },
          { status: 429, headers: { "Retry-After": "30" } },
        );
      }
      const plaidError = getPlaidError(originalError);
      const errorCode = plaidError?.error_code ?? "SYNC_FAILED";
      const requiresUpdate = errorCode === "ITEM_LOGIN_REQUIRED";
      if (
        requiresUpdate &&
        e instanceof SyncFailureError &&
        e.recordingStatus === "recorded"
      ) {
        return NextResponse.json({
          ok: true,
          error: "ITEM_LOGIN_REQUIRED",
          message: "Your bank connection needs to be updated.",
          plaidItemId: plaidItem.id,
        });
      }

      return NextResponse.json(
        { error: "Failed to sync transactions" },
        { status: 500 },
      );
    }
  }

  return NextResponse.json({ ok: true, ignored: true });
}

export const POST = withPlaidErrorBoundary("webhook", handlePost);
