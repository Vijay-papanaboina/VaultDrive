import { getSessionCookie } from "better-auth/cookies";
import { auth } from "@/lib/auth";

export async function checkSession(headers: Headers, fresh: boolean) {
  const result = await auth.api.getSession({
    headers,
    query: { disableCookieCache: fresh },
    returnHeaders: true,
  });
  const cookies = result.headers.getSetCookie();
  if (!result.response && getSessionCookie(headers) && !cookies.some(cookie => cookie.includes("session_token="))) {
    // Invalid token signatures can return null without Better Auth issuing expiry headers.
    const { authCookies } = await auth.$context;
    for (const cookie of [authCookies.sessionToken, authCookies.sessionData]) {
      cookies.push(cookie.name + "=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax" + (cookie.attributes.secure ? "; Secure" : ""));
    }
  }
  return { session: result.response, cookies };
}

export function attachSessionCookies(response: Response, cookies: string[]) {
  for (const cookie of cookies) response.headers.append("Set-Cookie", cookie);
  return response;
}
