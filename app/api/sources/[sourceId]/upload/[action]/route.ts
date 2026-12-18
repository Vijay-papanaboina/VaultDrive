import { readStorageJson } from "@/lib/storage/server/body";
import { StorageError } from "@/lib/storage/server/error";
import { appOrigin, assertSameOrigin, NO_STORE, storageConnector, storageErrorResponse } from "@/lib/storage/server/request";

export const runtime = "nodejs";

type Context = { params: Promise<{ sourceId: string; action: string }> };

function uploadId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(value)) {
    throw new StorageError("Invalid upload entry.", 400);
  }
  return value;
}

function uploadSize(value: unknown, limit = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > limit) {
    throw new StorageError("Invalid encrypted upload size.", 400);
  }
  return value;
}

export async function POST(request: Request, { params }: Context) {
  try {
    assertSameOrigin(request);
    const { sourceId, action } = await params;
    const connector = await storageConnector(request, sourceId);
    const data = await readStorageJson(request, 8192);
    if (action === "meta") {
      if (data.opaqueId !== undefined && (typeof data.opaqueId !== "string" || !/^\d{1,32}$/.test(data.opaqueId))) {
        throw new StorageError("Invalid opaque file ID.", 400);
      }
      return Response.json(await connector.beginMetadataUpload(
        uploadId(data.folderId), uploadSize(data.encryptedMetaSize, 25 * 1024 * 1024), appOrigin(), data.opaqueId,
      ), { headers: NO_STORE });
    }
    if (action === "meta-complete") {
      return Response.json({ file: await connector.completeMetadataUpload(uploadId(data.metaFileId)) }, { headers: NO_STORE });
    }
    if (action === "session") {
      return Response.json(await connector.beginPayloadUpload(
        uploadId(data.metaFileId), uploadSize(data.encryptedSize), appOrigin(),
      ), { headers: NO_STORE });
    }
    if (action === "complete") {
      return Response.json({ file: await connector.completeUpload(
        uploadId(data.metaFileId), uploadId(data.payloadFileId),
      ) }, { headers: NO_STORE });
    }
    throw new StorageError("Unknown upload action.", 404);
  } catch (error) {
    return storageErrorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: Context) {
  try {
    assertSameOrigin(request);
    const { sourceId, action } = await params;
    if (action !== "cleanup") throw new StorageError("Unknown upload action.", 404);
    const connector = await storageConnector(request, sourceId);
    const data = await readStorageJson(request, 8192);
    await connector.abortUpload(uploadId(data.metaFileId), data.payloadFileId === undefined ? undefined : uploadId(data.payloadFileId));
    return new Response(null, { status: 204, headers: NO_STORE });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
