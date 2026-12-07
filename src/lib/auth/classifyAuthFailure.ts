import "server-only";

import {
  isAuthApiError,
  isAuthSessionMissingError,
  isAuthRetryableFetchError,
} from "@supabase/supabase-js";
import { DeadlineError } from "@/features/plaid/server/deadline";
import type { ClassifiedFailure } from "@/features/plaid/server/failure";

/**
 * Pure Auth failure classification shared by route authentication
 * (requireApiUser) and the session-refresh proxy. It has no client, cookie or
 * request dependency, so the proxy can use it without route-only APIs.
 */

export type AuthFailureCode =
  | "UNAUTHENTICATED"
  | "AUTH_UNAVAILABLE"
  | "AUTH_UNVERIFIED"
  | "INTERNAL_ERROR";

export type ClassifiedAuthFailure = ClassifiedFailure & { code: AuthFailureCode };

const INVALID_SESSION_CODES = new Set<string>([
  "bad_jwt",
  "session_not_found",
  "session_expired",
  "refresh_token_not_found",
  "refresh_token_already_used",
  "user_not_found",
]);

const AUTH_UNAVAILABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

const INVALID_SESSION_STATUSES = new Set([400, 401, 403, 404]);

export function classifyAuthFailure(error: unknown): ClassifiedAuthFailure {
  // 1. No authenticated session.
  if (isAuthSessionMissingError(error)) {
    return {
      code: "UNAUTHENTICATED",
      action: "sign_in",
      outcome: "not_applied",
    };
  }

  // 2. Temporary authentication infrastructure failure.
  if (
    isAuthRetryableFetchError(error) ||
    (error instanceof DeadlineError &&
      (error.code === "DATABASE_TIMEOUT" ||
        error.code === "SYNC_DEADLINE_EXCEEDED"))
  ) {
    return {
      code: "AUTH_UNAVAILABLE",
      action: "retry",
      outcome: "not_applied",
    };
  }

  // 3. Authentication API returned an error.
  if (isAuthApiError(error)) {
    const { code, status } = error;

    // 1. Infrastructure failure takes precedence.
    if (status !== undefined && AUTH_UNAVAILABLE_STATUSES.has(status)) {
      return {
        code: "AUTH_UNAVAILABLE",
        action: "retry",
        outcome: "not_applied",
      };
    }

    // 2. Recognized invalid-session rejection.
    if (
      status !== undefined &&
      INVALID_SESSION_STATUSES.has(status) &&
      code !== undefined &&
      INVALID_SESSION_CODES.has(code)
    ) {
      return {
        code: "UNAUTHENTICATED",
        action: "sign_in",
        outcome: "not_applied",
      };
    }

    // 3. Ambiguous authentication rejection.
    if (status === 401 && code === undefined) {
      return {
        code: "AUTH_UNVERIFIED",
        action: "none",
        outcome: "not_applied",
      };
    }
  }

  // 4. Unexpected or unsupported authentication error.
  return { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied" };
}
