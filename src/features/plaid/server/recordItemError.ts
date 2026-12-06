import "server-only";

import { SupabaseClient } from "@supabase/supabase-js";
import { classifyRows, DatabaseOutcomeUnconfirmedError } from "./rowResponse";

interface RecordItemErrorArgs {
  supabase: SupabaseClient;
  userId: string;
  plaidItemUuid: string;
}

export async function recordItemError({
  supabase,
  userId,
  plaidItemUuid,
}: RecordItemErrorArgs): Promise<boolean> {
  const response = await supabase
    .from("plaid_items")
    .update({
      last_sync_status: "failed",
      last_sync_error: "ITEM_LOGIN_REQUIRED",
      status: "error",
      updated_at: new Date().toISOString(),
      sync_lock_token: null,
      sync_lock_expires_at: null,
    })
    .eq("user_id", userId)
    .eq("id", plaidItemUuid)
    .neq("status", "revoked")
    .select("id")
    .retry(false);

  const outcome = classifyRows(response);
  if (outcome.kind === "rejected") {
    // The webhook boundary owns sanitized logging.
    throw new Error("Failed to record Plaid Item error", { cause: outcome.error });
  }
  if (outcome.kind === "unconfirmed") {
    throw new DatabaseOutcomeUnconfirmedError("Plaid Item error recording is unconfirmed", outcome.error);
  }
  // Confirmed no match: absent or revoked Item.
  if (outcome.rows.length === 0) return false;
  if (outcome.rows[0].id !== plaidItemUuid) {
    throw new DatabaseOutcomeUnconfirmedError("Plaid Item error recording is unconfirmed");
  }
  return true;
}
