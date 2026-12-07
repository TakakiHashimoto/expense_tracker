import { providerRequest, admitCommit, admitExchange, LIMITS } from "@/features/plaid/server/deadline";
import { createPlaidClient } from "../lib/plaid.helper";
import { logPlaidError, isConfirmedExchangeRejection } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import { BODY_LIMITS, readJsonObject, requestBodyFailure } from "../lib/requestBody";
import { errorResponse } from "../lib/errorResponse";
import { fetchPlaidAccounts } from "@/features/plaid/server/accounts";
import { toPlaidAccountPayload } from "@/features/plaid/server/accountPayload";
import { isConfirmedCommitRejection } from "@/features/plaid/server/rpcCommitOutcome";
import { ApiAuthError, requireApiUser } from "@/lib/auth/requireApiUser";
import { createServerRoleClient } from "@/lib/supabase/server-role";
import { NextRequest, NextResponse } from "next/server";
import { unstable_rethrow } from "next/navigation";


const plaidClientId = process.env.PLAID_CLIENT_ID;
const plaidSecret = process.env.PLAID_SECRET;

/**
 * The public token may already have been exchanged, so an external Item may
 * exist even though BankOS has no confirmed record. check_status, never retry:
 * replaying the same public token cannot establish the earlier outcome.
 */
function unconfirmedInitializationResponse() {
  return errorResponse(
    { code: "CONNECTION_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "unknown" },
    { error: "Bank connection outcome is unconfirmed. Check your dashboard before reconnecting." },
  );
}

/** Nothing was exchanged: the exchange callback was never invoked, or Plaid
 * returned a complete, allowlisted validation rejection. */
function notExchangedResponse() {
  return errorResponse(
    { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied" },
    { error: "Failed to connect bank account" },
  );
}

async function handlePost(request: NextRequest) {
  // "Invoked" = the SDK exchange call was entered. That does not prove a request
  // reached Plaid, so any later failure stays unconfirmed (never replayed).
  let exchangeInvoked = false;
  let exchangeSucceeded = false;
  try {
    if (!plaidClientId || !plaidSecret) {
      return errorResponse(
        { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied" },
        { error: "Missing Plaid Credentials" },
      );
    }

    // 1. Authenticate user

    const { user } = await requireApiUser();

    const { public_token, metadata } = await readJsonObject(request, BODY_LIMITS.exchange) as {
      public_token?: unknown; metadata?: { institution?: { name?: unknown; institution_id?: unknown } | null } | null;
    };

    if (typeof public_token !== "string" || public_token.trim() === "") {
      return NextResponse.json(
        { error: "public_token is not provided" },
        { status: 400 },
      );
    }

    // 2. Initialize Plaid client

    const client = createPlaidClient();

    // 3. Exchange public token
    admitExchange();
    // Outcome-sensitive: an exchange success or confirmed rejection observed
    // before the timeout is never replaced by a deadline classification.
    const res = await providerRequest((options) => {
      exchangeInvoked = true;
      return client.itemPublicTokenExchange({ public_token }, options);
    }, LIMITS.exchange, "observe");
    exchangeSucceeded = true;

    const { access_token, item_id } = res.data;

    // 4. Fetch authoritative account snapshot

    const accounts = await fetchPlaidAccounts(client, access_token);

    const snapshotTime = new Date().toISOString();

    const accountPayload = toPlaidAccountPayload(accounts);

    const institutionName = metadata?.institution?.name ?? null;

    const institutionId = metadata?.institution?.institution_id ?? null;

    // 5. Initialize Item, Secret and Accounts atomically

    const serverSupabase = createServerRoleClient();

    let data: unknown;
    let error: unknown;
    let status: number;

    const commit = admitCommit();
    try {
      ({ data, error, status } = await commit(() => serverSupabase
        .rpc("initialize_plaid_item", {
          p_user_id: user.id,
          p_plaid_item_id: item_id,
          p_access_token: access_token,
          p_institution_id: institutionId,
          p_institution_name: institutionName,
          p_accounts: accountPayload,
          p_snapshot_time: snapshotTime,
        })
        .retry(false)));
    } catch (cause) {
      unstable_rethrow(cause);
      logPlaidError("exchange", cause);

      return unconfirmedInitializationResponse();
    }

    // 6. Classify RPC errors

    if (
      error !== null ||
      status !== 200
    ) {
      logPlaidError("exchange", error);

      if (!isConfirmedCommitRejection(error, status)) {
        return unconfirmedInitializationResponse();
      }

      // The database rejected initialization, but the exchange had already
      // succeeded: the external Item may remain unrepresented in BankOS. No
      // outcome is claimed for the whole connection and no replay is advised.
      return errorResponse(
        { code: "INTERNAL_ERROR", action: "none" },
        { error: "Failed to connect bank account" },
      );
    }

    // 7. Validate response shape

    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return unconfirmedInitializationResponse();
    }

    const result = data as Record<string, unknown>;

    // 8. Handle duplicate connection

    // The exchange itself succeeded, so no "not applied" outcome is claimed.
    if (result.status === "already_connected") {
      return errorResponse(
        { code: "ALREADY_CONNECTED", action: "check_status" },
        { error: "This bank connection is already connected." },
      );
    }

    // 9. Return confirmed initialization

    if (
      result.status === "created" &&
      typeof result.item_id === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        result.item_id,
      )
    ) {
      return NextResponse.json({ plaid_item_uuid: result.item_id });
    }

    return unconfirmedInitializationResponse();
  } catch (error) {
    unstable_rethrow(error);
    const bodyFailure = requestBodyFailure(error);
    if (bodyFailure) return bodyFailure;
    // Authentication failed: nothing was exchanged or initialized.
    if (error instanceof ApiAuthError) {
      logPlaidError("authenticate", error.cause);
      return errorResponse(error.failure, {
        error: error.failure.code === "UNAUTHENTICATED" ? "User is not authenticated" : "Failed to fetch user",
      });
    }
    logPlaidError("exchange", error);
    // A returned Plaid validation rejection can confirm exchange failure.
    // Transport loss and later account/init failure cannot justify replay.
    const confirmedRejection = !exchangeSucceeded && isConfirmedExchangeRejection(error);
    if (exchangeInvoked && !confirmedRejection) return unconfirmedInitializationResponse();

    // Admission refused before invocation, a pre-exchange failure, or a
    // confirmed rejection: not a provider timeout, and nothing was exchanged.
    return notExchangedResponse();
  }
}

export const POST = withPlaidErrorBoundary("exchange", handlePost);

export const maxDuration = 60;
