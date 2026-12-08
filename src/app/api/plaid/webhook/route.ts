import {
  preparation,
  admitCommit,
  deadlineCode,
} from "@/features/plaid/server/deadline";
import { logPlaidError } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import {
  BODY_LIMITS,
  parseJsonObject,
  readRequestBytes,
  requestBodyFailure,
} from "../lib/requestBody";
import { NextRequest, NextResponse } from "next/server";
import { PlaidWebhookBody } from "../type/plaidwebhook.type";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";
import { SyncFailureError } from "@/features/plaid/server/syncFailureError";
import { createPlaidClient, getPlaidError } from "../lib/plaid.helper";
import { createServerRoleClient } from "@/lib/supabase/server-role";
import { verifyPlaidWebhook } from "./verifyWebhooks";
import { recordItemError } from "@/features/plaid/server/recordItemError";
import {
  classifyRows,
  DatabaseOutcomeUnconfirmedError,
  UUID,
} from "@/features/plaid/server/rowResponse";

const ITEM_STATUS = new Set(["active", "error", "revoked"]);

/** Exactly one row for this provider Item, or a confirmed no-match. */
function verifiedItem(response: unknown, providerItemId: string) {
  const outcome = classifyRows(response as Parameters<typeof classifyRows>[0]);
  if (outcome.kind === "rejected")
    throw new Error("Failed to fetch Plaid Item", { cause: outcome.error });
  if (outcome.kind === "unconfirmed")
    throw new DatabaseOutcomeUnconfirmedError(
      "Plaid Item lookup is unconfirmed",
      outcome.error,
    );
  if (outcome.rows.length === 0) return null;
  const row = outcome.rows[0];
  if (
    typeof row.id !== "string" ||
    !UUID.test(row.id) ||
    typeof row.user_id !== "string" ||
    row.user_id === "" ||
    row.plaid_item_id !== providerItemId ||
    typeof row.status !== "string" ||
    !ITEM_STATUS.has(row.status)
  ) {
    throw new DatabaseOutcomeUnconfirmedError(
      "Plaid Item lookup is unconfirmed",
    );
  }
  return { id: row.id, user_id: row.user_id, status: row.status };
}

/** A conditional state mutation: true = applied to this Item, false = confirmed no match. */
function acknowledged(response: unknown, itemUuid: string, failure: string) {
  const outcome = classifyRows(response as Parameters<typeof classifyRows>[0]);
  if (outcome.kind === "rejected")
    throw new Error(failure, { cause: outcome.error });
  if (outcome.kind === "unconfirmed")
    throw new DatabaseOutcomeUnconfirmedError(
      `${failure}: outcome unconfirmed`,
      outcome.error,
    );
  if (outcome.rows.length === 0) return false;
  if (outcome.rows[0].id !== itemUuid)
    throw new DatabaseOutcomeUnconfirmedError(
      `${failure}: outcome unconfirmed`,
    );
  return true;
}

async function handlePost(req: NextRequest) {
  // Raw bytes, bounded before verification; hashed exactly as received.
  const rawBody = await readRequestBytes(req, BODY_LIMITS.webhook);
  const isVerified = await preparation(() =>
    verifyPlaidWebhook({
      rawBody,
      plaidVerificationHeader: req.headers.get("plaid-verification"),
    }),
  );

  if (!isVerified) {
    return NextResponse.json(
      { error: "Invalid Plaid webhook signature" },
      { status: 401 },
    );
  }
  let body: PlaidWebhookBody;
  try {
    body = parseJsonObject(rawBody) as PlaidWebhookBody;
  } catch (error) {
    return (
      requestBodyFailure(error) ??
      NextResponse.json({ error: "Invalid request body" }, { status: 400 })
    );
  }

  if (typeof body.item_id !== "string" || body.item_id === "") {
    return NextResponse.json({ error: "Missing item id" }, { status: 400 });
  }
  const providerItemId = body.item_id;

  const supabase = createServerRoleClient();

  // get information needed for syncPlaidItem
  const plaidItem = verifiedItem(
    await preparation(() =>
      supabase
        .from("plaid_items")
        .select("id, user_id, plaid_item_id, status")
        .eq("plaid_item_id", providerItemId)
        .retry(false),
    ),
    providerItemId,
  );

  if (!plaidItem || plaidItem.status === "revoked") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  if (
    body.webhook_type === "ITEM" &&
    body.webhook_code === "ERROR" &&
    body.error?.error_code === "ITEM_LOGIN_REQUIRED"
  ) {
    const commit = admitCommit();
    const recorded = await commit(() =>
      recordItemError({
        supabase,
        userId: plaidItem.user_id,
        plaidItemUuid: plaidItem.id,
      }),
    );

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
    const commit = admitCommit();
    const revoked = acknowledged(
      await commit(() =>
        supabase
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
          .retry(false),
      ),
      plaidItem.id,
      "Failed to revoke Plaid Item",
    );

    if (!revoked) {
      return NextResponse.json({ ok: true, ignored: true });
    }

    return NextResponse.json({
      ok: true,
      message: "This item has become revoked",
    });
  }

  if (body.webhook_type === "ITEM" && body.webhook_code === "LOGIN_REPAIRED") {
    const now = new Date().toISOString();

    const commit = admitCommit();
    const repaired = acknowledged(
      await commit(() =>
        supabase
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
          .retry(false),
      ),
      plaidItem.id,
      "Failed to record repaired Plaid Item",
    );

    if (!repaired) {
      return NextResponse.json({ ok: true, ignored: true });
    }

    return NextResponse.json({ ok: true });
  }

  if (
    body.webhook_type === "TRANSACTIONS" &&
    body.webhook_code === "SYNC_UPDATES_AVAILABLE"
  ) {
    const { data: secret, error: secretError } = await preparation(() =>
      supabase
        .from("plaid_item_secrets")
        .select("access_token")
        .eq("plaid_item_id", plaidItem.id)
        .retry(false)
        .single(),
    );

    if (
      !secret ||
      secretError ||
      typeof secret.access_token !== "string" ||
      secret.access_token === ""
    ) {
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
      if (deadlineCode(originalError)) {
        return NextResponse.json(
          { ok: false, retry: true, reason: deadlineCode(originalError) },
          { status: 503, headers: { "Retry-After": "30" } },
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

export const maxDuration = 15;
