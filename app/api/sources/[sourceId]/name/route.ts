import { readStorageJson } from "@/lib/storage/server/body";
import { renameStorageSource } from "@/lib/storage/server/connections";
import { StorageError } from "@/lib/storage/server/error";
import { assertSameOrigin, NO_STORE, requireStorageSession, storageErrorResponse } from "@/lib/storage/server/request";

export async function PATCH(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  try {
    assertSameOrigin(request);
    const { user } = await requireStorageSession(request.headers);
    const { sourceId } = await params;
    const { name } = await readStorageJson(request, 1024);
    const value = typeof name === "string" ? name.normalize("NFC").trim() : "";
    if (!value || Array.from(value).length > 80 || /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(value)) {
      throw new StorageError("Enter a name of 1 to 80 characters without control characters.", 400);
    }
    if (!await renameStorageSource(user.id, sourceId, value)) {
      throw new StorageError("Connected source not found.", 404);
    }
    return Response.json({ name: value }, { headers: NO_STORE });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
