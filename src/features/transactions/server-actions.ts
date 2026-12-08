"use server";

import { grabUser } from "@/lib/getUser";
import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { parseTransactionKind } from "./domain/transactionKind";

// Category and kind decisions change financial summaries and budgets too.
function revalidateFinancialViews(transactionId: string) {
  revalidatePath(`/transactions/${transactionId}`);
  revalidatePath("/transactions");
  revalidatePath("/dashboard");
  revalidatePath("/budgets");
}

export async function updateTransactionCategory({
  transactionId,
  categoryId,
}: {
  transactionId: string;
  categoryId: string | null;
}) {
  const supabase = await createClient();
  const user = await grabUser(supabase);

  if (categoryId) {
    const { data: category, error: categoryError } = await supabase
      .from("categories")
      .select("id")
      .eq("id", categoryId)
      .eq("user_id", user.id)
      .eq("is_active", true)
      .single();

    if (categoryError || !category) {
      throw new Error("Invalid category");
    }
  }

  const { data: updatedTransaction, error } = await supabase
    .from("transactions")
    .update({ category_id: categoryId, category_source: "manual" })
    .eq("user_id", user.id)
    .eq("id", transactionId)
    .eq("is_removed", false)
    .select("id")
    .maybeSingle();

  if (error) {
    console.error("Failed to update transaction", error);
    throw new Error("Failed to update transaction category");
  }

  if (!updatedTransaction) {
    throw new Error(
      "This transaction is no longer available. Refresh the transaction list and reopen the posted transaction.",
    );
  }

  revalidateFinancialViews(transactionId);
  return { ok: true };
}

export type UpdateTransactionKindResult =
  | { ok: true }
  | {
      ok: false;
      error: string;
      code: "INVALID_KIND" | "SIGN_CONFLICT" | "UNAVAILABLE";
    };

/**
 * Sets (kind) or resets (null) the user's transaction-kind override.
 *
 * Only transaction_kind_override is written; the column-level grant makes
 * every other column (amount, currency, auto kind, provider IDs, sync state)
 * unwritable for the authenticated role. RLS limits the row to the owner, and
 * the database guard trigger rejects removed rows and kinds that contradict
 * the CURRENT amount direction (e.g. a provider changed the amount meanwhile).
 */
export async function updateTransactionKind({
  transactionId,
  kind,
}: {
  transactionId: unknown;
  kind: unknown;
}): Promise<UpdateTransactionKindResult> {
  if (typeof transactionId !== "string" || transactionId.trim() === "") {
    return { ok: false, error: "Invalid transaction", code: "UNAVAILABLE" };
  }

  const override = kind === null ? null : parseTransactionKind(kind);
  if (kind !== null && override === null) {
    return { ok: false, error: "Invalid transaction kind", code: "INVALID_KIND" };
  }

  const supabase = await createClient();
  const user = await grabUser(supabase);

  const { data: updatedTransaction, error } = await supabase
    .from("transactions")
    .update({ transaction_kind_override: override })
    .eq("user_id", user.id)
    .eq("id", transactionId)
    .eq("is_removed", false)
    .select("id")
    .maybeSingle();

  if (error) {
    if (error.code === "23514") {
      return {
        ok: false,
        error:
          "That kind does not match the direction of this transaction's amount. The transaction may have changed; refresh and try again.",
        code: "SIGN_CONFLICT",
      };
    }
    if (error.code === "55000") {
      return {
        ok: false,
        error: "This transaction is no longer available.",
        code: "UNAVAILABLE",
      };
    }
    console.error("Failed to update transaction kind", error);
    throw new Error("Failed to update transaction kind");
  }

  // Zero rows: not owned, nonexistent, or removed by a concurrent sync.
  if (!updatedTransaction) {
    return {
      ok: false,
      error:
        "This transaction is no longer available. Refresh the transaction list and reopen the posted transaction.",
      code: "UNAVAILABLE",
    };
  }

  revalidateFinancialViews(transactionId);
  return { ok: true };
}
