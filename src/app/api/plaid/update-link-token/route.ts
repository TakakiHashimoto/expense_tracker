import { preparation, providerRequest } from "@/features/plaid/server/deadline";
import { logPlaidError } from "@/features/plaid/server/errors";
import { withPlaidErrorBoundary } from "../lib/error-boundary";
import { BODY_LIMITS, readJsonObject, requestBodyFailure } from "../lib/requestBody";
import { createClient } from "@/lib/supabase/server";
import { NextRequest, NextResponse } from "next/server";
import { CountryCode } from "plaid";
import { createPlaidClient } from "../lib/plaid.helper";
import { createServerRoleClient } from "@/lib/supabase/server-role";

const plaidClientId = process.env.PLAID_CLIENT_ID;
const plaidSecret = process.env.PLAID_SECRET;

async function handlePost(request: NextRequest) {
  const { supabase, auth } = await preparation(async () => {
      const supabase = await createClient();
      return { supabase, auth: await supabase.auth.getUser() };
    });
    const { data: { user }, error } = auth;

  if (error) {
    return NextResponse.json(
      { error: "Failed to find a user" },
      { status: 401 },
    );
  }

  if (!user) {
    return NextResponse.json(
      { error: "User is not authenticated" },
      { status: 401 },
    );
  }

  try {
    if (!plaidClientId || !plaidSecret) {
      return NextResponse.json(
        { error: "Missing plaid credential" },
        { status: 500 },
      );
    }

    const { plaid_item_uuid } = await readJsonObject(request, BODY_LIMITS.id);

    if (!plaid_item_uuid || typeof plaid_item_uuid !== "string") {
      return NextResponse.json({ error: "Missing plaid id" }, { status: 400 });
    }

    const { data: plaidItem, error: plaidItemError } = await preparation(() => supabase
      .from("plaid_items")
      .select("id, status")
      .eq("user_id", user.id)
      .eq("id", plaid_item_uuid)
      .retry(false).single());

    if (!plaidItem || plaidItemError) {
      return NextResponse.json(
        { error: "Plaid Item not found" },
        { status: 404 },
      );
    }

    if (plaidItem.status === "revoked") {
      return NextResponse.json(
        {
          error: "ITEM_REVOKED",
          message: "This bank connection has been disconnected.",
        },
        { status: 409 },
      );
    }

    // fetch the access_token
    const serverSupabase = createServerRoleClient();

    const { data: accessToken, error: accessTokenError } = await preparation(() => serverSupabase
      .from("plaid_item_secrets")
      .select("access_token")
      .eq("plaid_item_id", plaidItem.id)
      .retry(false).single());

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

    const linkTokenResponse = await providerRequest((options) => client.linkTokenCreate(linkTokenRequest, options));
    return NextResponse.json(
      { link_token: linkTokenResponse.data.link_token },
      { status: 200 },
    );
  } catch (e) {
    const bodyFailure = requestBodyFailure(e);
    if (bodyFailure) return bodyFailure;
    logPlaidError("update_link_token", e);
    return NextResponse.json(
      { error: "Failed to create update link token" },
      { status: 500 },
    );
  }
}

export const POST = withPlaidErrorBoundary("update_link_token", handlePost);

export const maxDuration = 60;
