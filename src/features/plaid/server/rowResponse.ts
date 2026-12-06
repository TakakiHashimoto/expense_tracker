import "server-only";
import { isConfirmedCommitRejection } from "./rpcCommitOutcome";

/**
 * Classification of a PostgREST statement that returns rows (GET, or a
 * mutation with `.select()`, i.e. Prefer: return=representation).
 *
 * maybeSingle() is deliberately NOT used for outcome-bearing statements: the
 * installed postgrest-js (PostgrestBuilder.ts processResponse) maps a 2xx "[]",
 * an empty 2xx body and a JSON `null` body all to `data = null`, so a malformed
 * acknowledgement is indistinguishable from a legitimate no-match. Without it,
 * a confirmed statement is exactly: error === null, HTTP 200, JSON array.
 *
 * F1 deadlineFetch preserves wire 404 before SDK legacy normalization.
 */
export type RowOutcome =
  | { kind: "rows"; rows: Record<string, unknown>[] }
  | { kind: "rejected"; error: unknown }
  | { kind: "unconfirmed"; reason: string; error?: unknown };

export class DatabaseOutcomeUnconfirmedError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "DatabaseOutcomeUnconfirmedError";
  }
}

/** Row statements additionally recognize PostgreSQL insufficient_privilege
 * for an authenticated request (42501/403). The RPC allowlist is unchanged. */
export function isStructuredClientRejection(error: unknown, status: unknown): boolean {
  if (typeof status !== "number") return false;
  if (isConfirmedCommitRejection(error, status)) return true;
  if (status !== 403 || !error || typeof error !== "object") return false;
  const fields = error as Record<string, unknown>;
  return fields.code === "42501" && typeof fields.message === "string" &&
    (fields.details === null || typeof fields.details === "string") &&
    (fields.hint === null || typeof fields.hint === "string");
}

export function classifyRows(response: { data?: unknown; error?: unknown; status?: unknown } | null | undefined, maxRows = 1): RowOutcome {
  if (typeof response !== "object" || response === null) return { kind: "unconfirmed", reason: "missing_response" };
  const { data, error, status } = response;
  if (error !== null) {
    return isStructuredClientRejection(error, status)
      ? { kind: "rejected", error }
      : { kind: "unconfirmed", reason: "error_without_confirmed_rejection", error };
  }
  if (status !== 200) return { kind: "unconfirmed", reason: "unexpected_status" };
  if (!Array.isArray(data)) return { kind: "unconfirmed", reason: "non_array_representation" };
  if (data.length > maxRows) return { kind: "unconfirmed", reason: "unexpected_cardinality" };
  if (!data.every((row) => typeof row === "object" && row !== null && !Array.isArray(row))) {
    return { kind: "unconfirmed", reason: "malformed_row" };
  }
  return { kind: "rows", rows: data as Record<string, unknown>[] };
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const nullableString = (value: unknown) => value === null || typeof value === "string";
