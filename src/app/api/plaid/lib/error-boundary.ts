import "server-only";
import { withRouteDeadline, DeadlineError, WebhookVerificationUnavailable } from "@/features/plaid/server/deadline";
import { DatabaseOutcomeUnconfirmedError } from "@/features/plaid/server/rowResponse";
import { NextResponse } from "next/server";
import { unstable_rethrow } from "next/navigation";
import {
  logPlaidError,
  type PlaidOperation,
} from "@/features/plaid/server/errors";
import { requestBodyFailure } from "./requestBody";

/** Prevent unexpected provider errors reaching Next's raw exception logger.
 * The route root accepts the handler's own classified response until the
 * route deadline (see withRouteDeadline); only when none was observed does
 * this generic response replace it. */
export function withPlaidErrorBoundary<Args extends unknown[]>(
  operation: PlaidOperation,
  handler: (...args: Args) => Promise<Response>,
) {
  return async (...args: Args): Promise<Response> => {
    try {
      return await withRouteDeadline(operation === "webhook", () => handler(...args));
    } catch (error) {
      unstable_rethrow(error);
      const bodyFailure = requestBodyFailure(error);
      if (bodyFailure) return bodyFailure;
      logPlaidError(operation, error);
      const retryable = operation === "webhook" && (error instanceof DeadlineError || error instanceof WebhookVerificationUnavailable ||
        error instanceof DatabaseOutcomeUnconfirmedError);
      return NextResponse.json(
        { error: "Bank connection request failed", ...(retryable ? { retry: true } : {}) },
        { status: retryable ? 503 : 500, ...(retryable ? { headers: { "Retry-After": "30" } } : {}) },
      );
    }
  };
}
