import { readBoundedRequestBody } from "@/lib/bounded-request-body";
import { activateDriveSource, getOwnedSource } from "@/lib/storage/server/connections";
import { StorageError } from "@/lib/storage/server/error";
import { getDriveAccessToken, rebindDriveCredential } from "@/lib/storage/server/google-credentials";
import { getDriveFolder, scopedDriveFolderPath } from "@/lib/storage/server/google-drive-connector";
import { appOrigin, assertSameOrigin, NO_STORE, requireStorageSession, storageErrorResponse } from "@/lib/storage/server/request";

export async function POST(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  try {
    assertSameOrigin(request);
    const { user } = await requireStorageSession(request.headers);
    const { sourceId } = await params;
    const source = await getOwnedSource(user.id, sourceId);
    if (!source || source.rootFolderId || source.provider !== "google-drive") {
      throw new StorageError("Pending connection not found.", 404);
    }
    const format = request.headers.get("content-type")?.split(";", 1)[0];
    if (format !== "application/x-www-form-urlencoded") throw new StorageError("Invalid setup form.", 415);
    const bytes = await readBoundedRequestBody(request, 2048);
    const form = new URLSearchParams(new TextDecoder().decode(bytes));
    const folderId = form.get("folderId");
    if (!folderId) throw new StorageError("Select a Drive folder.", 400);
    const { accessToken } = await getDriveAccessToken(source);
    const myDrive = await getDriveFolder(accessToken, "root", request.signal);
    const path = await scopedDriveFolderPath(accessToken, myDrive.id, folderId, request.signal);
    const selected = path.at(-1)!;
    const activeId = await activateDriveSource(source, selected.id, selected.name, rebindDriveCredential);
    if (!activeId) throw new StorageError("This connection setup expired. Connect Drive again.", 409);
    return new Response(null, {
      status: 303,
      headers: { ...NO_STORE, Location: new URL(`/sources/${activeId}/browse/root`, appOrigin()).href },
    });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
