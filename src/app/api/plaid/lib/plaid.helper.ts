import "server-only";

import { Configuration, PlaidApi, PlaidEnvironments } from "plaid";
import { LIMITS } from "@/features/plaid/server/deadline";
export { getPlaidError } from "@/features/plaid/server/errors";

export function createPlaidClient() {
  const plaidClientId = process.env.PLAID_CLIENT_ID;
  const plaidSecret = process.env.PLAID_SECRET;
  const plaidEnv = process.env.PLAID_ENV || "sandbox";
  if (!plaidClientId || !plaidSecret) {
    throw new Error("Missing Plaid env vars");
  }

  const config = new Configuration({
    basePath: PlaidEnvironments[plaidEnv],
    baseOptions: {
      timeout: LIMITS.fallback,
      headers: {
        "PLAID-CLIENT-ID": plaidClientId,
        "PLAID-SECRET": plaidSecret,
      },
    },
  });

  const client = new PlaidApi(config);

  return client;
}
