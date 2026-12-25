import { startOAuth } from "@/lib/storage/server/oauth";
import { microsoftScope, oneDriveConfig } from "@/lib/storage/server/onedrive-credentials";
import { assertSameOrigin, NO_STORE, requireStorageSession, storageErrorResponse } from "@/lib/storage/server/request";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const { user, session } = await requireStorageSession(request.headers);
    const config = oneDriveConfig();
    const { state, challenge } = await startOAuth(user.id, session.id, "onedrive");
    const url = new URL("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    url.search = new URLSearchParams({
      client_id: config.clientId, redirect_uri: config.redirectUri, response_type: "code",
      scope: microsoftScope, prompt: "select_account", state, code_challenge: challenge, code_challenge_method: "S256",
    }).toString();
    return new Response(null, { status: 303, headers: { ...NO_STORE, Location: url.href } });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
