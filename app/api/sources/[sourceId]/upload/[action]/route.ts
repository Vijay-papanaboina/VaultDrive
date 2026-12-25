import { DROPBOX_CHUNK_BYTES } from "@/lib/dropbox-transfer";
import { readBoundedRequestBody } from "@/lib/bounded-request-body";
import { MAX_ENCRYPTED_METADATA_BYTES } from "@/lib/metadata-limits";
import { readStorageJson } from "@/lib/storage/server/body";
import { StorageError } from "@/lib/storage/server/error";
import { appOrigin, assertSameOrigin, NO_STORE, storageConnector, storageErrorResponse } from "@/lib/storage/server/request";

export const runtime = "nodejs";
export const maxDuration = 120;

type Context = { params: Promise<{ sourceId: string; action: string }> };

function uploadId(value: unknown, maxLength = 256): string {
  if (typeof value !== "string" || value.length > maxLength || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new StorageError("Invalid upload entry.", 400);
  }
  return value;
}

function uploadChecksum(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9+/]{43}=$/.test(value) ||
    Buffer.from(value, "base64").toString("base64") !== value) {
    throw new StorageError("Invalid SHA-256 upload checksum.", 400);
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
    if (action === "chunk" && connector.uploadChunk) {
      const query = new URL(request.url).searchParams;
      const id = uploadId(query.get("id"));
      const kind = query.get("kind");
      if (kind !== "meta" && kind !== "payload") throw new StorageError("Invalid upload stage.", 400);
      if (request.headers.get("content-type") !== "application/octet-stream") throw new StorageError("Send encrypted bytes.", 415);
      const range = /^bytes (?:\*|(\d+)-(\d+))\/(\d+)$/.exec(request.headers.get("content-range") ?? "");
      if (!range) throw new StorageError("Invalid chunk range.", 400);
      const total = uploadSize(Number(range[3]));
      const offset = range[1] === undefined ? null : Number(range[1]);
      const bytes = await readBoundedRequestBody(request, DROPBOX_CHUNK_BYTES);
      if (offset === null ? bytes.length !== 0 : !Number.isSafeInteger(offset) || !bytes.length ||
        offset + bytes.length - 1 !== Number(range[2]) || offset + bytes.length > total) {
        throw new StorageError("Invalid chunk length.", 400);
      }
      return Response.json({ offset: await connector.uploadChunk(id, kind, total, offset, bytes, request.signal) }, { headers: NO_STORE });
    }
    const data = await readStorageJson(request, 8192);
    if (action === "meta") {
      if (data.opaqueId !== undefined && (typeof data.opaqueId !== "string" || !/^\d{1,32}$/.test(data.opaqueId))) {
        throw new StorageError("Invalid opaque file ID.", 400);
      }
      return Response.json(await connector.beginMetadataUpload(
        uploadId(data.folderId, 1380), uploadSize(data.encryptedMetaSize, MAX_ENCRYPTED_METADATA_BYTES), appOrigin(), data.opaqueId,
        data.checksum === undefined ? undefined : uploadChecksum(data.checksum),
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
    if (action === "part" && connector.uploadPart) {
      return Response.json(await connector.uploadPart(
        uploadId(data.metaFileId), uploadSize(data.partNumber, 10_000),
        data.checksum === undefined ? undefined : uploadChecksum(data.checksum),
      ), { headers: NO_STORE });
    }
    if (action === "status" && connector.uploadStatus) {
      return Response.json(await connector.uploadStatus(uploadId(data.metaFileId)), { headers: NO_STORE });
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
