import "server-only";
import { withRouteDeadline, Deadline, DeadlineError, LIMITS, WebhookVerificationUnavailable } from "@/features/plaid/server/deadline";
import { DatabaseOutcomeUnconfirmedError } from "@/features/plaid/server/rowResponse";
import type { ClassifiedFailure } from "@/features/plaid/server/failure";
import { NextResponse } from "next/server";
import { unstable_rethrow } from "next/navigation";
import {
  logPlaidError,
  type PlaidOperation,
} from "@/features/plaid/server/errors";
import { requestBodyFailure } from "./requestBody";
import { errorResponse } from "./errorResponse";

const LEGACY_ERROR = "Bank connection request failed";
const LINK_TOKEN_OPERATIONS = new Set<PlaidOperation>(["link_token", "add_account", "update_link_token"]);
const SYNC_OPERATIONS = new Set<PlaidOperation>(["sync_transactions", "refresh_accounts", "sync_all"]);

/**
 * Fallback for a browser-facing route that produced no response of its own.
 * Only an EXPIRED route-root deadline is REQUEST_DEADLINE_EXCEEDED: it is never
 * called a provider timeout, and the boundary cannot reconstruct progress
 * (e.g. per-Item results) the handler did not return. A DeadlineError that
 * escaped while route time remained (e.g. a stalled body read outside a
 * handler's own catch) is context-free here: INTERNAL_ERROR, no outcome.
 * - Link Token generation: requesting a fresh token is safe (retry); nothing
 *   is claimed about whether the abandoned request was applied.
 * - Synchronization: a financial commit may already have happened, so the
 *   outcome is unknown and the action is check_status, never not_applied.
 * - Exchange: dispatch cannot be excluded, so the connection outcome stays
 *   unconfirmed (check_status); the public token is never to be replayed.
 * - Any other error: INTERNAL_ERROR with no outcome and no retry instruction.
 */
function fallbackFailure(operation: PlaidOperation, routeExpired: boolean): { failure: ClassifiedFailure; error: string } {
  if (!routeExpired) {
    return { failure: { code: "INTERNAL_ERROR", action: "none" }, error: LEGACY_ERROR };
  }
  if (operation === "exchange") {
    return {
      failure: { code: "CONNECTION_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "unknown" },
      error: "Bank connection outcome is unconfirmed. Check your dashboard before reconnecting.",
    };
  }
  if (LINK_TOKEN_OPERATIONS.has(operation)) {
    return { failure: { code: "REQUEST_DEADLINE_EXCEEDED", action: "retry" }, error: LEGACY_ERROR };
  }
  if (SYNC_OPERATIONS.has(operation)) {
    return { failure: { code: "REQUEST_DEADLINE_EXCEEDED", action: "check_status", outcome: "unknown" }, error: LEGACY_ERROR };
  }
  return { failure: { code: "REQUEST_DEADLINE_EXCEEDED", action: "check_status" }, error: LEGACY_ERROR };
}

/** Prevent unexpected provider errors reaching Next's raw exception logger.
 * The route root accepts the handler's own classified response until the
 * route deadline (see withRouteDeadline); only when none was observed does
 * this fallback response replace it. */
export function withPlaidErrorBoundary<Args extends unknown[]>(
  operation: PlaidOperation,
  handler: (...args: Args) => Promise<Response>,
) {
  return async (...args: Args): Promise<Response> => {
    const deadline = Deadline.after(operation === "webhook" ? LIMITS.webhook.route : LIMITS.route);
    try {
      return await withRouteDeadline(operation === "webhook", () => handler(...args), deadline);
    } catch (error) {
      unstable_rethrow(error);
      const bodyFailure = requestBodyFailure(error);
      if (bodyFailure) return bodyFailure;
      logPlaidError(operation, error);
      // Webhook acknowledgement semantics are unchanged (Plaid redelivery).
      if (operation === "webhook") {
        const retryable = error instanceof DeadlineError || error instanceof WebhookVerificationUnavailable ||
          error instanceof DatabaseOutcomeUnconfirmedError;
        return NextResponse.json(
          { error: LEGACY_ERROR, ...(retryable ? { retry: true } : {}) },
          { status: retryable ? 503 : 500, ...(retryable ? { headers: { "Retry-After": "30" } } : {}) },
        );
      }
      const fallback = fallbackFailure(operation, error instanceof DeadlineError && deadline.remaining() <= 0);
      return errorResponse(fallback.failure, { error: fallback.error });
    }
  };
}
