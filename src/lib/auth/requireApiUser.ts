import "server-only";

import { createClient } from "@/lib/supabase/server";
import { preparation } from "@/features/plaid/server/deadline";
import { unstable_rethrow } from "next/navigation";
import {
  classifyAuthFailure,
  type ClassifiedAuthFailure,
} from "./classifyAuthFailure";

// The pure classifier lives in ./classifyAuthFailure (shared with the proxy).
export { classifyAuthFailure };

export class ApiAuthError extends Error {
  constructor(
    public readonly failure: ClassifiedAuthFailure,
    cause?: unknown,
  ) {
    super("API authentication failed", { cause });

    this.name = "ApiAuthError";
  }
}

export async function requireApiUser() {
  const USER_ID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  try {
    return await preparation(async () => {
      const supabase = await createClient();

      const {
        data: { user },
        error,
      } = await supabase.auth.getUser();

      if (error) {
        throw error;
      }

      if (
        !user ||
        typeof user !== "object" ||
        Array.isArray(user) ||
        typeof user.id !== "string" ||
        !USER_ID_PATTERN.test(user.id)
      ) {
        throw new Error("Authentication returned an invalid user");
      }

      return { supabase, user };
    });
  } catch (error) {
    unstable_rethrow(error);
    throw new ApiAuthError(classifyAuthFailure(error), error);
  }
}
