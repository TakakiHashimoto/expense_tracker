import "server-only";

import { SupabaseClient } from "@supabase/supabase-js";
import { classifyRows, nullableString } from "./rowResponse";

/** The UPDATE was answered with a complete PostgREST client-error rejection:
 * the statement did not apply, so no lease was taken. */
export class LeaseAcquisitionRejectedError extends Error {
  constructor(cause: unknown) {
    super("Failed to acquire Plaid sync lease", { cause });
    this.name = "LeaseAcquisitionRejectedError";
  }
}
/** The UPDATE may have applied. Only token-matching cleanup is permitted. */
export class LeaseAcquisitionUnconfirmedError extends Error {
  constructor(reason: string, cause?: unknown) {
    super(`Plaid sync lease acquisition is unconfirmed: ${reason}`, { cause });
    this.name = "LeaseAcquisitionUnconfirmedError";
  }
}

const LEASABLE_STATUS = new Set(["active", "error"]);

export async function aquireSyncLease({
  plaidItemUuid,
  supabase,
  userId,
  token = crypto.randomUUID(),
}: {
  plaidItemUuid: string;
  supabase: SupabaseClient;
  userId: string;
  token?: string;
}) {
  const now = new Date();

  const expiresAt = new Date(now.getTime() + 1000 * 60 * 5).toISOString();

  // Array representation (not maybeSingle): an empty or malformed 2xx must not
  // look like a confirmed busy lease. The returned row identifies the Item, the
  // owner and the token this UPDATE wrote, without any schema change.
  const response = await supabase
    .from("plaid_items")
    .update({ sync_lock_token: token, sync_lock_expires_at: expiresAt })
    .eq("id", plaidItemUuid)
    .eq("user_id", userId)
    .neq("status", "revoked")
    .or(
      `sync_lock_expires_at.is.null,sync_lock_expires_at.lt.${now.toISOString()}`,
    )
    .select("id, user_id, sync_lock_token, transactions_cursor, status, last_sync_error, plaid_item_id")
    .retry(false);

  const outcome = classifyRows(response);
  if (outcome.kind === "rejected") throw new LeaseAcquisitionRejectedError(outcome.error);
  if (outcome.kind === "unconfirmed") throw new LeaseAcquisitionUnconfirmedError(outcome.reason, outcome.error);

  // Confirmed no match: another unexpired lease, a revoked Item, or no Item.
  if (outcome.rows.length === 0) {
    return { acquired: false as const };
  }

  const row = outcome.rows[0];
  if (
    row.id !== plaidItemUuid ||
    row.user_id !== userId ||
    row.sync_lock_token !== token ||
    !nullableString(row.transactions_cursor) ||
    typeof row.plaid_item_id !== "string" || row.plaid_item_id === "" ||
    typeof row.status !== "string" || !LEASABLE_STATUS.has(row.status) ||
    !nullableString(row.last_sync_error)
  ) {
    throw new LeaseAcquisitionUnconfirmedError("unexpected_row");
  }

  return {
    acquired: true as const,
    token,
    cursor: row.transactions_cursor as string | null,
    providerItemId: row.plaid_item_id,
    loginRequired:
      row.status === "error" && row.last_sync_error === "ITEM_LOGIN_REQUIRED",
  };
}
