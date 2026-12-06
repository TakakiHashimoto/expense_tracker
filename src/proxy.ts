import { type NextRequest } from "next/server";
import { updateSession } from "@/lib/supabase/proxy";

export async function proxy(request: NextRequest) {
  return updateSession(request);
}

// The Plaid webhook is excluded: it uses no user session, and while a proxy
// matches a route Next.js receives the whole request body before the route
// runs, which would bypass the webhook's bounded body reader and deadline.
export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|api/plaid/webhook$|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
