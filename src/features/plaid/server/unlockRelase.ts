import "server-only";

import { SupabaseClient } from "@supabase/supabase-js";
import { classifyRows } from "./rowResponse";

export async function unlockLease({
  plaidItemUuid,
  userId,
  supabase,
  token,
}: {
  plaidItemUuid: string;
  userId: string;
  supabase: SupabaseClient;
  token: string;
}) {
  // release the lock: (plaidItemUuid and userId matches)

  // Array representation: maybeSingle would turn an empty/malformed 2xx body
  // into the same null as a confirmed no-match.
  const response = await supabase
    .from("plaid_items")
    .update({ sync_lock_token: null, sync_lock_expires_at: null })
    .eq("id", plaidItemUuid)
    .eq("user_id", userId)
    .eq("sync_lock_token", token)
    .retry(false)
    .select("id");

  if (response?.error) {
    throw new Error("Failed to release Plaid sync lease", { cause: response.error });
  }
  const outcome = classifyRows(response);
  if (outcome.kind !== "rows") throw new Error("Plaid lease release outcome is unconfirmed");
  if (outcome.rows.length === 0) return false;
  if (outcome.rows[0].id !== plaidItemUuid) {
    throw new Error("Plaid lease release outcome is unconfirmed");
  }
  return true;
}
