import { createPendingDriveSource } from "@/lib/storage/server/connections";
import { sealCredential } from "@/lib/storage/server/credentials";
import { consumeOAuth } from "@/lib/storage/server/oauth";
import { authorizeDropbox } from "@/lib/storage/server/dropbox-credentials";
import { appOrigin, NO_STORE, requireStorageSession, SessionExpired, storageErrorResponse } from "@/lib/storage/server/request";

function go(path: string) {
  return new Response(null, { status: 303, headers: { ...NO_STORE, Location: new URL(path, appOrigin()).href } });
}

export async function GET(request: Request) {
  try {
    const { user, session } = await requireStorageSession(request.headers);
    const attempt = await consumeOAuth(request, user.id, session.id, "dropbox").catch(() => undefined);
    if (attempt === undefined) return go("/sources?notice=invalid-request");
    if (!attempt) return go("/sources?notice=dropbox-cancelled");
    const grant = await authorizeDropbox(attempt.code, attempt.verifier);
    const id = await createPendingDriveSource(user.id, grant.account, "Dropbox", (id) =>
      sealCredential("dropbox", grant.refresh, user.id, id), "dropbox");
    return go(`/sources/${id}/setup`);
  } catch (error) {
    if (error instanceof SessionExpired) return storageErrorResponse(error);
    return go("/sources?notice=dropbox-failed");
  }
}
