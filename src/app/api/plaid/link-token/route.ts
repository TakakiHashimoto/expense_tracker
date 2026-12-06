import { preparation, providerRequest } from "@/features/plaid/server/deadline";
import { createPlaidClient } from "../lib/plaid.helper";
import { logPlaidError } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import {
  CountryCode,
  Products,
} from "plaid";
import { createClient } from "@/lib/supabase/server";
import { NextResponse } from "next/server";
import { grabUser } from "@/lib/getUser";

const plaidClientId = process.env.PLAID_CLIENT_ID;
const plaidSecret = process.env.PLAID_SECRET;

const appBaseUrl = process.env.APP_BASE_URL;

async function handlePost() {
  try {
    const { user } = await preparation(async () => {
      const supabase = await createClient();
      const user = await grabUser(supabase);
      return { user };
    });

    if (!plaidClientId || !plaidSecret || !appBaseUrl) {
      return NextResponse.json(
        { error: "Missing Plaid Credentials" },
        { status: 500 },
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

    const res = await providerRequest((options) => client.linkTokenCreate(linkTokenRequest, options));
    return NextResponse.json({ link_token: res.data.link_token });
  } catch (e) {
    logPlaidError("link_token", e);
    return NextResponse.json(
      { error: { message: "Failed to create link token" }, success: false },
      { status: 500 },
    );
  }
}

export const POST = withPlaidErrorBoundary("link_token", handlePost);

export const maxDuration = 60;
