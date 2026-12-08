import {
  DeadlineError,
  preparation,
  providerRequest,
} from "@/features/plaid/server/deadline";
import { logPlaidError } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import {
  BODY_LIMITS,
  readJsonObject,
  requestBodyFailure,
} from "../lib/requestBody";
import { errorResponse } from "../lib/errorResponse";
import { ApiAuthError, requireApiUser } from "@/lib/auth/requireApiUser";
import { NextRequest, NextResponse } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { CountryCode } from "plaid";
import { createPlaidClient } from "../lib/plaid.helper";
import { createServerRoleClient } from "@/lib/supabase/server-role";

const plaidClientId = process.env.PLAID_CLIENT_ID;
const plaidSecret = process.env.PLAID_SECRET;

async function handlePost(request: NextRequest) {
  // Set when the Link Token request is handed to the SDK (see add-account).
  let providerDispatched = false;
  try {
    const { supabase, user } = await requireApiUser();

    if (!plaidClientId || !plaidSecret) {
      return errorResponse(
        { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied" },
        { error: "Missing plaid credential" },
      );
    }

    const { plaid_item_uuid } = await readJsonObject(request, BODY_LIMITS.id);

    if (!plaid_item_uuid || typeof plaid_item_uuid !== "string") {
      return NextResponse.json({ error: "Missing plaid id" }, { status: 400 });
    }

    const { data: plaidItem, error: plaidItemError } = await preparation(() =>
      supabase
        .from("plaid_items")
        .select("id, status")
        .eq("user_id", user.id)
        .eq("id", plaid_item_uuid)
        .retry(false)
        .single(),
    );

    if (!plaidItem || plaidItemError) {
      return NextResponse.json(
        { error: "Plaid Item not found" },
        { status: 404 },
      );
    }

    // A revoked Item cannot be repaired by an update-mode Link session: no
    // secret lookup, no provider request, and no reconnect recommendation.
    if (plaidItem.status === "revoked") {
      return errorResponse(
        {
          code: "ITEM_REVOKED",
          action: "check_status",
          outcome: "not_applied",
        },
        { error: "ITEM_REVOKED" },
      );
    }

    // fetch the access_token
    const serverSupabase = createServerRoleClient();

    const { data: accessToken, error: accessTokenError } = await preparation(
      () =>
        serverSupabase
          .from("plaid_item_secrets")
          .select("access_token")
          .eq("plaid_item_id", plaidItem.id)
          .retry(false)
          .single(),
    );

    if (accessTokenError || !accessToken) {
      return NextResponse.json(
        { error: "Failed to fetch access token" },
        { status: 404 },
      );
    }

    const client = createPlaidClient();

    // setting the config to pass into link token request
    const linkTokenRequest = {
      user: { client_user_id: user.id },
      client_name: "Takaki's Expense Tracker",
      country_codes: [CountryCode.Ca],
      language: "en",
      access_token: accessToken.access_token,
    };

    const linkTokenResponse = await providerRequest((options) => {
      providerDispatched = true;
      return client.linkTokenCreate(linkTokenRequest, options);
    });
    return NextResponse.json(
      { link_token: linkTokenResponse.data.link_token },
      { status: 200 },
    );
  } catch (e) {
    unstable_rethrow(e);
    const bodyFailure = requestBodyFailure(e);
    if (bodyFailure) return bodyFailure;

    // 1. Authentication failure: nothing else was attempted.
    if (e instanceof ApiAuthError) {
      logPlaidError("authenticate", e.cause);
      return errorResponse(e.failure, {
        error:
          e.failure.code === "UNAUTHENTICATED"
            ? "User is not authenticated"
            : "Failed to find a user",
      });
    }
    logPlaidError("update_link_token", e);
    const legacy = { error: "Failed to create update link token" };

    // 2. A dispatched Link Token request timed out: retry requests a fresh token.
    if (
      providerDispatched &&
      e instanceof DeadlineError &&
      e.code === "PROVIDER_TIMEOUT"
    ) {
      return errorResponse(
        { code: "PROVIDER_TIMEOUT", action: "retry", outcome: "unknown" },
        legacy,
      );
    }
    // 3. Anything else. Before dispatch no Link Token was requested.
    return errorResponse(
      {
        code: "INTERNAL_ERROR",
        action: "none",
        ...(providerDispatched ? {} : { outcome: "not_applied" as const }),
      },
      legacy,
    );
  }
}

export const POST = withPlaidErrorBoundary("update_link_token", handlePost);

export const maxDuration = 60;
