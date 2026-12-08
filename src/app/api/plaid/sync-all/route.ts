import { preparation, canStartItem } from "@/features/plaid/server/deadline";
import { createPlaidClient } from "../lib/plaid.helper";
import { getPlaidError, logPlaidError } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";
import { createServerRoleClient } from "@/lib/supabase/server-role";
import { NextResponse } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { SyncFailureError } from "@/features/plaid/server/syncFailureError";
import { ApiAuthError, requireApiUser } from "@/lib/auth/requireApiUser";
import {
  classifySyncFailure,
  getSyncProgress,
  type ClassifiedFailure,
  type FailureOutcome,
} from "@/features/plaid/server/failure";
import {
  errorResponse,
  failureStatus,
  publicFailure,
  type PublicFailure,
} from "../lib/errorResponse";

type LegacyItemError =
  | "SYNC_SUPERSEDED"
  | "ITEM_LOGIN_REQUIRED"
  | "SYNC_FAILED";

/** Exactly one terminal result per owned Item. */
type ItemResult =
  | {
      plaidItemId: string;
      status: "synced";
      addedCount: number;
      modifiedCount: number;
      removedCount: number;
    }
  | { plaidItemId: string; status: "busy"; failure: ClassifiedFailure }
  | {
      plaidItemId: string;
      status: "failed";
      failure: ClassifiedFailure;
      legacyError: LegacyItemError;
    }
  | { plaidItemId: string; status: "not_attempted"; reason: "deadline_budget" };

type FailedItem = Extract<ItemResult, { status: "failed" }>;

/** Public per-Item result: explicitly serialized, no internal error data. */
type SyncAllItemResult =
  | Extract<ItemResult, { status: "synced" | "not_attempted" }>
  | { plaidItemId: string; status: "busy" | "failed"; failure: PublicFailure };

const BUSY: ClassifiedFailure = {
  code: "SYNC_ALREADY_IN_PROGRESS",
  action: "check_status",
  outcome: "not_applied",
};
const LOGIN_REQUIRED: ClassifiedFailure = {
  code: "ITEM_LOGIN_REQUIRED",
  action: "reconnect",
  outcome: "not_applied",
};

/**
 * Per-Item precedence (refreshAccount without refreshAccountsFirst: every
 * provider call precedes both commits, as in sync-transactions):
 * 1. an explicitly unconfirmed commit, 2. superseded, 3. a recorded login
 * requirement, 4. other classified failures, 5. a generic fallback with only
 * confirmed progress. `dispatched` is false when the failure happened before
 * the worker was invoked (secret lookup): nothing was applied for that Item.
 */
function classifyItemFailure(
  syncError: unknown,
  dispatched: boolean,
): { failure: ClassifiedFailure; legacyError: LegacyItemError } {
  const classified = classifySyncFailure(syncError);
  if (classified?.code === "SYNC_OUTCOME_UNCONFIRMED") {
    return { failure: classified, legacyError: "SYNC_FAILED" };
  }
  const progress = getSyncProgress(syncError);
  if (
    syncError instanceof SyncFailureError &&
    syncError.recordingStatus === "skipped"
  ) {
    return {
      failure: {
        code: "SYNC_SUPERSEDED",
        action: "check_status",
        ...progress,
        outcome: progress.outcome ?? "not_applied",
        transactionOutcome: "not_applied",
      },
      legacyError: "SYNC_SUPERSEDED",
    };
  }
  if (
    syncError instanceof SyncFailureError &&
    syncError.recordingStatus === "recorded" &&
    getPlaidError(syncError.originalError)?.error_code === "ITEM_LOGIN_REQUIRED"
  ) {
    return {
      failure: {
        ...LOGIN_REQUIRED,
        ...progress,
        outcome: progress.outcome ?? "not_applied",
        transactionOutcome: "not_applied",
      },
      legacyError: "ITEM_LOGIN_REQUIRED",
    };
  }
  if (classified !== undefined)
    return { failure: classified, legacyError: "SYNC_FAILED" };
  return {
    failure: {
      code: "INTERNAL_ERROR",
      action: "none",
      ...progress,
      ...(dispatched ? {} : { outcome: "not_applied" }),
    },
    legacyError: "SYNC_FAILED",
  };
}

/**
 * Batch outcome over every Item (busy and never-attempted Items applied nothing):
 * partial when any Item synced or confirmed persistence; else unknown when an
 * Item's outcome is unknown; else not_applied when every failed Item is known
 * not applied; otherwise omitted. Per-Item outcomes are never overwritten.
 */
function batchOutcome(
  results: ItemResult[],
  failed: FailedItem[],
): FailureOutcome | undefined {
  if (
    results.some((r) => r.status === "synced") ||
    failed.some((r) => r.failure.outcome === "partial")
  )
    return "partial";
  if (failed.some((r) => r.failure.outcome === "unknown")) return "unknown";
  if (failed.every((r) => r.failure.outcome === "not_applied"))
    return "not_applied";
  return undefined;
}

/**
 * Batch code: an explicitly unconfirmed commit wins (check_status: Items may
 * need different recoveries); a batch whose failures share one code among
 * PROVIDER_TIMEOUT, SYNC_SUPERSEDED or ITEM_LOGIN_REQUIRED, with every Item
 * attempted, keeps that code and action; anything else is SYNC_BATCH_INCOMPLETE.
 */
function batchFailure(
  results: ItemResult[],
  failed: FailedItem[],
  notAttempted: number,
): ClassifiedFailure {
  const outcome = batchOutcome(results, failed);
  if (failed.some((r) => r.failure.code === "SYNC_OUTCOME_UNCONFIRMED")) {
    return {
      code: "SYNC_OUTCOME_UNCONFIRMED",
      action: "check_status",
      outcome,
    };
  }
  const codes = new Set(failed.map((r) => r.failure.code));
  const [only] = codes;
  if (
    notAttempted === 0 &&
    codes.size === 1 &&
    (only === "PROVIDER_TIMEOUT" ||
      only === "SYNC_SUPERSEDED" ||
      only === "ITEM_LOGIN_REQUIRED")
  ) {
    return { code: only, action: failed[0].failure.action, outcome };
  }
  return { code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome };
}

function toPublicResult(result: ItemResult): SyncAllItemResult {
  switch (result.status) {
    case "synced":
      return {
        plaidItemId: result.plaidItemId,
        status: "synced",
        addedCount: result.addedCount,
        modifiedCount: result.modifiedCount,
        removedCount: result.removedCount,
      };
    case "not_attempted":
      return {
        plaidItemId: result.plaidItemId,
        status: "not_attempted",
        reason: result.reason,
      };
    default:
      return {
        plaidItemId: result.plaidItemId,
        status: result.status,
        failure: publicFailure(result.failure),
      };
  }
}

async function handlePost() {
  try {
    const { supabase, user } = await requireApiUser();

    const { data, error: plaidError } = await preparation(() =>
      supabase
        .from("plaid_items")
        .select("id")
        .eq("user_id", user.id)
        .retry(false),
    );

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
    const serverSupabase = createServerRoleClient();
    const results: ItemResult[] = [];

    // Sequential by design: each Item uses its own lease and cursor fencing,
    // and canStartItem() admits a new Item only while its reserves still fit.
    for (const plaidItem of data) {
      if (!canStartItem()) {
        results.push({
          plaidItemId: plaidItem.id,
          status: "not_attempted",
          reason: "deadline_budget",
        });
        continue;
      }
      let dispatched = false;
      try {
        const { data: secret, error: secretError } = await preparation(() =>
          serverSupabase
            .from("plaid_item_secrets")
            .select("access_token")
            .eq("plaid_item_id", plaidItem.id)
            .retry(false)
            .single(),
        );

        if (secretError || !secret?.access_token) {
          throw new Error("Failed to fetch Plaid access token");
        }

        dispatched = true;
        const result = await syncPlaidItem({
          supabase: serverSupabase,
          plaidItemUuid: plaidItem.id,
          plaidClient: client,
          userId: user.id,
          accessToken: secret.access_token,
          refreshAccount: true,
        });

        if (result.status === "busy") {
          results.push({
            plaidItemId: plaidItem.id,
            status: "busy",
            failure: BUSY,
          });
        } else if (result.status === "login_required") {
          results.push({
            plaidItemId: plaidItem.id,
            status: "failed",
            failure: LOGIN_REQUIRED,
            legacyError: "ITEM_LOGIN_REQUIRED",
          });
        } else {
          results.push({
            plaidItemId: plaidItem.id,
            status: "synced",
            addedCount: result.addedCount,
            modifiedCount: result.modifiedCount,
            removedCount: result.removedCount,
          });
        }
      } catch (syncError) {
        unstable_rethrow(syncError);
        logPlaidError(
          "sync_all",
          syncError instanceof SyncFailureError
            ? syncError.originalError
            : syncError,
        );
        results.push({
          plaidItemId: plaidItem.id,
          status: "failed",
          ...classifyItemFailure(syncError, dispatched),
        });
      }
    }

    // Legacy fields, derived from the same per-Item results.
    const synced = results.filter((r) => r.status === "synced");
    const failed = results.filter(
      (r): r is FailedItem => r.status === "failed",
    );
    const legacy = {
      addedCount: synced.reduce((sum, r) => sum + r.addedCount, 0),
      modifiedCount: synced.reduce((sum, r) => sum + r.modifiedCount, 0),
      removedCount: synced.reduce((sum, r) => sum + r.removedCount, 0),
      busyItemCount: results.filter((r) => r.status === "busy").length,
      syncedItemCount: synced.length,
    };
    const failedItems = failed.map((r) => ({
      plaidItemId: r.plaidItemId,
      error: r.legacyError,
    }));
    // Busy and superseded Items, in processing order (they may overlap failedItems).
    const skippedItems = results
      .filter(
        (r) =>
          r.status === "busy" ||
          (r.status === "failed" && r.legacyError === "SYNC_SUPERSEDED"),
      )
      .map((r) => r.plaidItemId);
    const notAttemptedItems = results
      .filter((r) => r.status === "not_attempted")
      .map((r) => r.plaidItemId);
    const unconfirmedItems = failed
      .filter((r) => r.failure.code === "SYNC_OUTCOME_UNCONFIRMED")
      .map((r) => r.plaidItemId);
    const itemResults = results.map(toPublicResult);

    // Any failed or unattempted Item keeps the existing non-2xx contract.
    if (failed.length > 0 || notAttemptedItems.length > 0) {
      // Legacy representative error (unchanged selection, kept for existing
      // clients); the batch-accurate classification is code/action/outcome.
      const representative = failedItems.find(
        (item) => item.error === "SYNC_FAILED",
      ) ??
        failedItems.find((item) => item.error === "ITEM_LOGIN_REQUIRED") ??
        failedItems[0] ?? { plaidItemId: "", error: "SYNC_FAILED" as const };
      const failure = publicFailure(
        batchFailure(results, failed, notAttemptedItems.length),
      );
      return NextResponse.json(
        {
          success: false,
          error:
            representative.error === "SYNC_FAILED"
              ? "Failed to sync transactions"
              : representative.error,
          plaidItemId:
            representative.error === "ITEM_LOGIN_REQUIRED"
              ? representative.plaidItemId
              : undefined,
          code: failure.code,
          message: failure.message,
          action: failure.action,
          outcome: failure.outcome,
          ...legacy,
          failedItems,
          notAttemptedItems,
          unconfirmedItems,
          skippedItems,
          itemResults,
        },
        { status: failureStatus(failure.code) },
      );
    }
    // 200 covers synced and busy Items only; it is not proof that every Item synced.
    return NextResponse.json({
      success: true,
      ...legacy,
      notAttemptedItems,
      unconfirmedItems,
      skippedItems,
      itemResults,
    });
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof ApiAuthError) {
      logPlaidError("authenticate", e.cause);
      return errorResponse(e.failure, {
        error:
          e.failure.code === "UNAUTHENTICATED"
            ? "User is not authenticated"
            : "Failed to fetch user",
      });
    }
    logPlaidError("sync_all", e);
    return errorResponse(
      { code: "INTERNAL_ERROR", action: "none" },
      { error: "Failed to sync dashboard transactions" },
    );
  }
}

export const POST = withPlaidErrorBoundary("sync_all", handlePost);

export const maxDuration = 60;
