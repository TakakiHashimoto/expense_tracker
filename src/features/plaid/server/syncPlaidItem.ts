import "server-only";
import { withItemDeadline, preparation, providerRequest, cleanup, deadlineCode, LIMITS } from "./deadline";

import { SupabaseClient } from "@supabase/supabase-js";
import { syncTransactions } from "./sync";
import { PlaidApi } from "plaid";
import { fetchPlaidAccounts } from "./accounts";
import { persistPlaidAccounts } from "./persitstPlaidAccounts";
import { persistSyncResult, SyncCommitUnconfirmedError } from "./db";
import { aquireSyncLease, LeaseAcquisitionRejectedError } from "./syncLease";
import { unlockLease } from "./unlockRelase";
import { getPlaidError, logPlaidError, type PlaidOperation } from "./errors";
import {
  SyncFailureError,
  type FailureRecordingStatus,
  type AccountRefreshStatus,
  type CleanupOutcome,
} from "./syncFailureError";
import {
  AccountFencingRejectedError,
  AccountCommitUnconfirmedError,
} from "./rpcCommitOutcome";
import { recordSyncFailure } from "./recordSyncFailure";

interface ArgTypes {
  supabase: SupabaseClient;
  userId: string;
  plaidClient: PlaidApi;
  plaidItemUuid: string;
  accessToken: string;
  refreshAccount: boolean;
  refreshAccountsFirst?: boolean;
}

type SyncPlaidItemResult =
  | { status: "busy" }
  | { status: "login_required" }
  | {
      status: "synced";
      addedCount: number;
      modifiedCount: number;
      removedCount: number;
    };

// PlaidがHTTP Errorを返した場合ではなく、itemGet() が正常に応答したものの、Itemがまだ再認証を必要としている場合に使用します。
class ItemStillRequiresLoginError extends Error {
  constructor() {
    super("Plaid Item still requires authentication");
    this.name = "ItemStillRequiresLoginError";
  }
}

async function traceSyncStage<T>(
  stage: PlaidOperation,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    logPlaidError(stage, error);
    throw error;
  }
}

export function syncPlaidItem(args: ArgTypes): Promise<SyncPlaidItemResult> {
  return withItemDeadline(args.refreshAccount, () => syncItem(args));
}

async function syncItem({
  supabase,
  userId,
  plaidClient,
  plaidItemUuid,
  accessToken,
  refreshAccount,
  refreshAccountsFirst = false,
}: ArgTypes): Promise<SyncPlaidItemResult> {
  const attemptedToken = crypto.randomUUID();
  let leaseAttempted = false;
  let lease: Awaited<ReturnType<typeof aquireSyncLease>>;
  try {
    // Outcome-sensitive write: an acquisition observed before the timeout is
    // kept (and later released by the normal cleanup path).
    lease = await preparation(() => {
      leaseAttempted = true;
      return traceSyncStage("acquire_lease", () =>
        aquireSyncLease({ plaidItemUuid, supabase, userId, token: attemptedToken }));
    }, { policy: "observe" });
  } catch (error) {
    // The UPDATE may have committed without a response. Cleanup is conditional
    // on our attempted token; a delayed acquisition can still outlive cleanup.
    // A complete PostgREST rejection confirms that nothing was written.
    try {
      if (leaseAttempted && !(error instanceof LeaseAcquisitionRejectedError)) {
        await cleanup("unlock", () => unlockLease({ plaidItemUuid, userId, supabase, token: attemptedToken }));
      }
    } catch (releaseError) { logPlaidError("release_lease", releaseError); }
    throw error;
  }

  // if operation is locked
  if (!lease.acquired) {
    return { status: "busy" as const };
  }

  const cleanupOutcome: CleanupOutcome = { release: "not_attempted" };
  let accountRefreshStatus: AccountRefreshStatus = refreshAccount
    ? "not_completed"
    : "not_requested";

  const refreshAccounts = async () => {
    const accounts = await traceSyncStage("fetch_accounts", () =>
      fetchPlaidAccounts(plaidClient, accessToken),
    );

    const snapshotTime = new Date().toISOString();

    await traceSyncStage("persist_accounts", () =>
      persistPlaidAccounts({
        supabase,
        userId,
        plaidItemUuid,
        accounts,
        snapshotTime,
        leaseToken: lease.token,
        expectedCursor: lease.cursor,
      }),
    );

    accountRefreshStatus = "succeeded";
  };

  try {
    if (lease.loginRequired) {
      const response = await traceSyncStage("check_item_status", () =>
        // Outcome-sensitive: a login requirement observed before the timeout
        // must not be replaced by a generic deadline classification.
        providerRequest((options) => plaidClient.itemGet({ access_token: accessToken }, options), LIMITS.request, "observe"),
      );

      const item = response?.data?.item;

      // Reject unexpected responses or mismatched Items.
      if (
        !item ||
        typeof item.item_id !== "string" ||
        item.item_id !== lease.providerItemId
      ) {
        throw new Error("Plaid Item recovery response is invalid");
      }

      // Plaid confirms that authentication is still required.
      if (item.error?.error_code === "ITEM_LOGIN_REQUIRED") {
        throw new ItemStillRequiresLoginError();
      }

      // Only an explicit null confirms a healthy Item.
      if (item.error !== null) {
        throw new Error("Plaid Item recovery could not be confirmed");
      }
    }

    if (refreshAccount && refreshAccountsFirst) {
      await refreshAccounts();
    }

    const { added, modified, removed, cursor } = await traceSyncStage(
      "plaid_transactions",
      () => syncTransactions(accessToken, lease.cursor, plaidClient),
    );

    if (refreshAccount && !refreshAccountsFirst) {
      await refreshAccounts();
    }

    // Compute the response before commit; no fallible follow-up work belongs
    // in this catch after a confirmed atomic commit.
    const result = {
      status: "synced" as const,
      addedCount: added.length,
      modifiedCount: modified.length,
      removedCount: removed.length,
    };
    // transaction syncing is integrated to one big db transaction to maintain atomicity
    await traceSyncStage("atomic_commit", () =>
      persistSyncResult({
        userId,
        itemUuid: plaidItemUuid,
        leaseToken: lease.token,
        expectedCursor: lease.cursor,
        cursor,
        added,
        modified,
        removed,
      }),
    );
    return result;
  } catch (syncError) {
    // Account persistence outcome is unknown.
    if (syncError instanceof AccountCommitUnconfirmedError) {
      accountRefreshStatus = "unconfirmed";

      throw new SyncFailureError(syncError, "failed", accountRefreshStatus, cleanupOutcome);
    }

    // Account persistence was rejected by fencing.
    if (syncError instanceof AccountFencingRejectedError) {
      throw new SyncFailureError(syncError, "skipped", accountRefreshStatus, cleanupOutcome);
    }

    // Transaction persistence outcome is unknown.
    if (syncError instanceof SyncCommitUnconfirmedError) {
      throw new SyncFailureError(syncError, "failed", accountRefreshStatus, cleanupOutcome);
    }

    const recoveryLoginRequired =
      syncError instanceof ItemStillRequiresLoginError;
    const plaidError = getPlaidError(syncError);
    const errorCode = recoveryLoginRequired
      ? "ITEM_LOGIN_REQUIRED"
      : (plaidError?.error_code ?? deadlineCode(syncError) ?? "SYNC_FAILED");

    const requiresUpdate = errorCode === "ITEM_LOGIN_REQUIRED";

    let recordingStatus: FailureRecordingStatus = "failed";

    try {
      const recorded = await cleanup("record", () => recordSyncFailure({
        supabase,
        userId,
        plaidItemUuid,
        leaseToken: lease.token,
        expectedCursor: lease.cursor,
        errorCode,
        requiresUpdate,
      }));

      recordingStatus = recorded ? "recorded" : "skipped";
    } catch (recordError) {
      logPlaidError("record_sync_failure", recordError);
    }

    if (recoveryLoginRequired && recordingStatus === "recorded") {
      return { status: "login_required" as const };
    }

    throw new SyncFailureError(
      syncError,
      recordingStatus,
      accountRefreshStatus,
      cleanupOutcome,
    );
  } finally {
    try {
      const released = await cleanup("unlock", () => unlockLease({
        plaidItemUuid,
        userId,
        supabase,
        token: lease.token,
      }));
      cleanupOutcome.release = released ? "confirmed" : "rejected";
    } catch (error) {
      cleanupOutcome.release = "unconfirmed";
      logPlaidError("release_lease", error);
    }
  }
}
