import "server-only";
import { Deadline, LIMITS, runBounded, deadlineFetch } from "@/features/plaid/server/deadline";
import { logPlaidError } from "@/features/plaid/server/errors";
import { classifyAuthFailure } from "@/lib/auth/classifyAuthFailure";
import { errorResponse } from "@/app/api/plaid/lib/errorResponse";

import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

type CookieWrite = { name: string; value: string; options?: Parameters<NextResponse["cookies"]["set"]>[2] };

/**
 * Session cookies handed to setAll by the Auth SDK. A refresh that the SDK has
 * already accepted (refresh tokens rotate) must reach the browser even when the
 * bounded wait later expires, otherwise the browser keeps a superseded token.
 * Once the proxy has produced its response the journal closes: later SDK
 * callbacks cannot mutate a request/response that has already been handed off.
 */
export function createCookieJournal() {
  const cookies = new Map<string, CookieWrite>();
  let open = true;
  let lateWrites = 0;
  return {
    accept(writes: CookieWrite[]) {
      if (!open) { lateWrites += 1; return false; }
      for (const write of writes) cookies.set(write.name, write);
      return true;
    },
    close() { open = false; },
    get cookies() { return [...cookies.values()]; },
    get lateWrites() { return lateWrites; },
  };
}
type CookieJournal = ReturnType<typeof createCookieJournal>;

/**
 * Session refresh, not authentication: the route's requireApiUser stays the
 * authoritative authenticator. For /api/plaid/* the proxy answers by itself
 * only for a CONFIRMED Auth infrastructure failure (returned or thrown by the
 * SDK, or its own bounded wait expiring): 503 AUTH_UNAVAILABLE, retry,
 * not_applied, since the business operation never started. A missing,
 * invalid, ambiguous or unrecognized failure is not an authentication decision
 * here: the request is forwarded with the cookies the SDK produced, and the
 * route returns its own 401/503/500.
 */
export async function updateSession(request: NextRequest, journal: CookieJournal = createCookieJournal()) {
  // Webhooks authenticate the raw payload themselves; no user session is used.
  if (request.nextUrl.pathname === "/api/plaid/webhook") return NextResponse.next({ request });
  if (!request.nextUrl.pathname.startsWith("/api/plaid/")) return (await refreshSession(request, journal)).response;
  let refreshed: Awaited<ReturnType<typeof refreshSession>>;
  try {
    // A refreshed response observed before the timeout is the outcome, even if
    // its continuation runs after the clock boundary.
    refreshed = await runBounded(Deadline.after(LIMITS.preparation), LIMITS.preparation, "DATABASE_TIMEOUT",
      () => refreshSession(request, journal), undefined, { policy: "observe" });
  } catch (error) {
    journal.close();
    logPlaidError("authenticate", error);
    return classifyAuthFailure(error).code === "AUTH_UNAVAILABLE"
      ? unavailable(journal)
      : forward(request, journal);
  } finally {
    journal.close();
  }
  // getClaims returns (rather than throws) Auth errors, including transport
  // and gateway failures. Only a confirmed infrastructure failure stops here.
  if (refreshed.error && classifyAuthFailure(refreshed.error).code === "AUTH_UNAVAILABLE") {
    logPlaidError("authenticate", refreshed.error);
    return unavailable(journal);
  }
  return refreshed.response;
}

/** Never force logout, never invent a session: only cookies the SDK itself
 * already produced (e.g. a rotated session) are forwarded. */
function withJournalCookies<T extends NextResponse>(response: T, journal: CookieJournal) {
  for (const { name, value, options } of journal.cookies) response.cookies.set(name, value, options);
  return response;
}

function unavailable(journal: CookieJournal) {
  return withJournalCookies(errorResponse(
    { code: "AUTH_UNAVAILABLE", action: "retry", outcome: "not_applied" },
    { error: "Bank authentication temporarily unavailable" },
  ), journal);
}

/** The SDK operation already settled (it threw): accepted writes are already
 * on the request cookies; the browser receives the same writes. */
function forward(request: NextRequest, journal: CookieJournal) {
  return withJournalCookies(NextResponse.next({ request }), journal);
}

async function refreshSession(request: NextRequest, journal: CookieJournal) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      global: { fetch: deadlineFetch },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          // Late SDK continuation after the proxy responded: no mutation.
          if (!journal.accept(cookiesToSet)) return;

          // Update the request cookies (so downstream sees new tokens)
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value),
          );

          // Recreate response and set cookies on it (so browser receives them).
          // Every write accepted so far (latest per name), not only this batch:
          // a later setAll (e.g. a second auth event) must not drop an earlier one.
          response = withJournalCookies(NextResponse.next({ request }), journal);
        },
      },
    },
  );

  // IMPORTANT for SSR stability
  const { error } = await supabase.auth.getClaims(); // validates + refreshes if needed
  return { response, error };
}
