import { startOAuth } from "@/lib/storage/server/oauth";
import { googleStorageConfig, GOOGLE_DRIVE_SCOPE, GOOGLE_READ_SCOPE } from "@/lib/storage/server/google-credentials";
import { appOrigin, assertSameOrigin, NO_STORE, requireStorageSession, storageErrorResponse } from "@/lib/storage/server/request";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const { user, session } = await requireStorageSession(request.headers);
    let config;
    try {
      config = googleStorageConfig();
    } catch {
      return new Response(null, {
        status: 303,
        headers: { ...NO_STORE, Location: new URL("/sources?notice=not-configured", appOrigin()).href },
      });
    }
    const { state, challenge } = await startOAuth(user.id, session.id, "google");
    const authorize = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authorize.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: "code",
      scope: `openid email ${GOOGLE_DRIVE_SCOPE} ${GOOGLE_READ_SCOPE}`,
      access_type: "offline",
      prompt: "select_account consent",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    return new Response(null, { status: 303, headers: { ...NO_STORE, Location: authorize.href, "Referrer-Policy": "no-referrer" } });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
