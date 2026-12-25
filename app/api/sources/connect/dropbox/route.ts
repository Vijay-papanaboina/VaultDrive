import { startOAuth } from "@/lib/storage/server/oauth";
import { dropboxConfig, dropboxScopes } from "@/lib/storage/server/dropbox-credentials";
import { assertSameOrigin, NO_STORE, requireStorageSession, storageErrorResponse } from "@/lib/storage/server/request";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const { user, session } = await requireStorageSession(request.headers);
    const config = dropboxConfig();
    const { state, challenge } = await startOAuth(user.id, session.id, "dropbox");
    const url = new URL("https://www.dropbox.com/oauth2/authorize");
    url.search = new URLSearchParams({
      client_id: config.clientId, redirect_uri: config.redirectUri, response_type: "code",
      token_access_type: "offline", scope: dropboxScopes, state, code_challenge: challenge, code_challenge_method: "S256",
    }).toString();
    return new Response(null, { status: 303, headers: { ...NO_STORE, Location: url.href } });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
