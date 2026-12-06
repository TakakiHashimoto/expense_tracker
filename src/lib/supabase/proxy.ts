import "server-only";
import { Deadline, LIMITS, runBounded, deadlineFetch } from "@/features/plaid/server/deadline";
import { logPlaidError } from "@/features/plaid/server/errors";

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

export async function updateSession(request: NextRequest, journal: CookieJournal = createCookieJournal()) {
  // Webhooks authenticate the raw payload themselves; no user session is used.
  if (request.nextUrl.pathname === "/api/plaid/webhook") return NextResponse.next({ request });
  if (!request.nextUrl.pathname.startsWith("/api/plaid/")) return refreshSession(request, journal);
  try {
    // A refreshed response observed before the timeout is the outcome, even if
    // its continuation runs after the clock boundary.
    return await runBounded(Deadline.after(LIMITS.preparation), LIMITS.preparation, "DATABASE_TIMEOUT",
      () => refreshSession(request, journal), undefined, { policy: "observe" });
  } catch (error) {
    journal.close();
    logPlaidError("authenticate", error);
    const response = NextResponse.json({ error: "Bank authentication temporarily unavailable" }, { status: 503 });
    // Never force logout on a timeout, never invent a session: only cookies the
    // SDK itself already produced (e.g. a rotated session) are forwarded.
    for (const { name, value, options } of journal.cookies) response.cookies.set(name, value, options);
    return response;
  } finally {
    journal.close();
  }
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

          // Recreate response and set cookies on it (so browser receives them)
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  // IMPORTANT for SSR stability
  await supabase.auth.getClaims(); // validates + refreshes if needed
  return response;
}
