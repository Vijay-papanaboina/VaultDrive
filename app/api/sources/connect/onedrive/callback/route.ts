import { createPendingDriveSource } from "@/lib/storage/server/connections";
import { sealCredential } from "@/lib/storage/server/credentials";
import { consumeOAuth } from "@/lib/storage/server/oauth";
import { microsoftToken } from "@/lib/storage/server/onedrive-credentials";
import { appOrigin, NO_STORE, requireStorageSession, SessionExpired, storageErrorResponse } from "@/lib/storage/server/request";

function go(path: string) {
  return new Response(null, { status: 303, headers: { ...NO_STORE, Location: new URL(path, appOrigin()).href } });
}

export async function GET(request: Request) {
  try {
    const { user, session } = await requireStorageSession(request.headers);
    const attempt = await consumeOAuth(request, user.id, session.id, "onedrive").catch(() => undefined);
    if (attempt === undefined) return go("/sources?notice=invalid-request");
    if (!attempt) return go("/sources?notice=onedrive-cancelled");
    const grant = await microsoftToken({ grant_type: "authorization_code", code: attempt.code, code_verifier: attempt.verifier });
    const response = await fetch("https://graph.microsoft.com/v1.0/me/drive?$select=id,owner", {
      headers: { Authorization: "Bearer " + grant.access }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    const drive = await response.json();
    if (!response.ok || typeof drive.id !== "string" || !/^[A-Za-z0-9!_-]{1,256}$/.test(drive.id)) {
      return go("/sources?notice=onedrive-failed");
    }
    const label = typeof drive.owner?.user?.displayName === "string" ? drive.owner.user.displayName.slice(0, 120) : "OneDrive";
    const id = await createPendingDriveSource(user.id, drive.id, label, (id) =>
      sealCredential("onedrive", grant.refresh, user.id, id), "onedrive");
    return go(`/sources/${id}/setup`);
  } catch (error) {
    if (error instanceof SessionExpired) return storageErrorResponse(error);
    return go("/sources?notice=onedrive-failed");
  }
}
