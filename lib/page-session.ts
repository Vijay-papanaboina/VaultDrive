import { getSessionCookie } from "better-auth/cookies";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";

export async function getPageSession(fresh = false) {
  const incoming = await headers();
  if (!getSessionCookie(incoming)) return null;
  const session = await auth.api.getSession({ headers: incoming, query: { disableCookieCache: fresh } });
  // Server Components cannot forward Better Auth's cookie deletions.
  if (!session) redirect("/api/session/verify");
  return session;
}
