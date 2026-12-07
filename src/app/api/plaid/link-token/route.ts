import {
  DeadlineError,
  providerRequest,
} from "@/features/plaid/server/deadline";
import { createPlaidClient } from "../lib/plaid.helper";
import { logPlaidError } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import { CountryCode, Products } from "plaid";
import { NextResponse } from "next/server";
import { ApiAuthError, requireApiUser } from "@/lib/auth/requireApiUser";
import { errorResponse } from "../lib/errorResponse";
import { unstable_rethrow } from "next/navigation";

const plaidClientId = process.env.PLAID_CLIENT_ID;
const plaidSecret = process.env.PLAID_SECRET;

const appBaseUrl = process.env.APP_BASE_URL;

async function handlePost() {
  try {
    const { user } = await requireApiUser();

    if (!plaidClientId || !plaidSecret || !appBaseUrl) {
      return errorResponse(
        { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied" },
        { error: "Missing Plaid Credentials" },
      );
    }
    const client = createPlaidClient();

    // setting the config to pass into link token request
    const linkTokenRequest = {
      user: { client_user_id: user.id },
      client_name: "Takaki's Expense Tracker",
      products: [Products.Transactions],
      country_codes: [CountryCode.Ca],
      language: "en",
      transactions: { days_requested: 90 },
      // in production this should become real URL
      webhook: `${appBaseUrl}/api/plaid/webhook`,
    };

    // actually requesting to plaid api to get link token

    const res = await providerRequest((options) =>
      client.linkTokenCreate(linkTokenRequest, options),
    );
    return NextResponse.json({ link_token: res.data.link_token });
  } catch (error) {
    unstable_rethrow(error);
    const legacy = {
      error: { message: "Failed to create link token" },
      success: false as const,
    };

    // 1. Authentication failure.
    if (error instanceof ApiAuthError) {
      logPlaidError("authenticate", error.cause);
      return errorResponse(error.failure, legacy);
    }
    logPlaidError("link_token", error);
    // 2. Provider timeout.
    if (error instanceof DeadlineError && error.code === "PROVIDER_TIMEOUT") {
      return errorResponse(
        { code: "PROVIDER_TIMEOUT", action: "retry", outcome: "unknown" },
        legacy,
      );
    }
    // 3. Unexpected failure.
    return errorResponse({ code: "INTERNAL_ERROR", action: "none" }, legacy);
  }
}

export const POST = withPlaidErrorBoundary("link_token", handlePost);
export const maxDuration = 60;
