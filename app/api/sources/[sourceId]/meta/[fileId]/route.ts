import { MAX_ENCRYPTED_METADATA_BYTES } from "@/lib/metadata-limits";
import { readBoundedRequestBody } from "@/lib/bounded-request-body";
import { readStorageJson } from "@/lib/storage/server/body";
import { StorageError } from "@/lib/storage/server/error";
import { assertSameOrigin, NO_STORE, storageConnector, storageErrorResponse } from "@/lib/storage/server/request";

type Context = { params: Promise<{ sourceId: string; fileId: string }> };

export async function GET(request: Request, { params }: Context) {
  try {
    const { sourceId, fileId } = await params;
    const connector = await storageConnector(request, sourceId);
    const file = await connector.readMetadata(fileId, request.signal);
    return new Response(file.body, { headers: { ...NO_STORE, "Content-Type": "application/octet-stream" } });
  } catch (error) {
    return storageErrorResponse(error);
  }
}

export async function PUT(request: Request, { params }: Context) {
  try {
    assertSameOrigin(request);
    const { sourceId, fileId } = await params;
    const connector = await storageConnector(request, sourceId);
    const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (contentType !== "application/octet-stream") throw new StorageError("Send encrypted metadata as application/octet-stream.", 415);
    const content = await readBoundedRequestBody(request, MAX_ENCRYPTED_METADATA_BYTES);
    if (!content.byteLength) throw new StorageError("Encrypted metadata is empty.", 400);
    const file = await connector.updateMetadata(
      fileId, content, request.headers.get("if-unmodified-since") ?? undefined,
      request.headers.get("x-vaultdrive-revision") ?? undefined,
    );
    return Response.json({ file }, { headers: NO_STORE });
  } catch (error) {
    return storageErrorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: Context) {
  try {
    assertSameOrigin(request);
    const { sourceId, fileId } = await params;
    const connector = await storageConnector(request, sourceId);
    const data = await readStorageJson(request, 4096);
    const { expectedMetaName, expectedModifiedTime, expectedRevision } = data;
    if (expectedRevision !== undefined && (typeof expectedRevision !== "string" || expectedRevision.length > 1024)) {
      throw new StorageError("Invalid metadata revision.", 400);
    }
    if (Object.hasOwn(data, "payloadFileId") || typeof expectedMetaName !== "string" ||
      expectedMetaName.length < 1 || expectedMetaName.length > 1024 ||
      typeof expectedModifiedTime !== "string" || expectedModifiedTime.length > 64 ||
      !Number.isFinite(Date.parse(expectedModifiedTime))) {
      throw new StorageError("Invalid file deletion request.", 400);
    }
    return Response.json(await connector.trash(fileId, { expectedMetaName, expectedModifiedTime, expectedRevision }), { headers: NO_STORE });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
