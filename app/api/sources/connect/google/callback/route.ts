import { consumeOAuth } from "@/lib/storage/server/oauth";
import { createPendingDriveSource } from "@/lib/storage/server/connections";
import { exchangeDriveAuthorization, sealDriveCredential } from "@/lib/storage/server/google-credentials";
import { appOrigin, NO_STORE, requireStorageSession, SessionExpired, storageErrorResponse } from "@/lib/storage/server/request";

function go(path: string) {
  return new Response(null, {
    status: 303,
    headers: { ...NO_STORE, Location: new URL(path, appOrigin()).href, "Referrer-Policy": "no-referrer" },
  });
}

export async function GET(request: Request) {
  try {
    const { user, session } = await requireStorageSession(request.headers);
    const attempt = await consumeOAuth(request, user.id, session.id, "google").catch(() => undefined);
    if (attempt === undefined) return go("/sources?notice=invalid-request");
    if (!attempt) return go("/sources?notice=cancelled");
    const grant = await exchangeDriveAuthorization(attempt.code, attempt.verifier);
    const sourceId = await createPendingDriveSource(user.id, grant.subject, grant.label, (id) =>
      sealDriveCredential(grant.refreshToken, user.id, id));
    return go(`/sources/${sourceId}/setup`);
  } catch (error) {
    if (error instanceof SessionExpired) return storageErrorResponse(error);
    return go("/sources?notice=connection-failed");
  }
}
