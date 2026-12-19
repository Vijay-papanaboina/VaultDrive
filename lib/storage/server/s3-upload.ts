import { randomInt, randomUUID } from "node:crypto";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  HeadObjectCommand, ListPartsCommand, UploadPartCommand, type Part, type S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { PoolClient } from "pg";
import { database } from "@/lib/database";
import type { DriveMetaFile } from "@/types";
import { StorageError } from "./error";
import type { StorageConnector } from "./connector";
import { awsStatus, expectedBucketOwner, getS3Access, s3Error } from "./s3-access";
import type { S3Settings } from "./s3-connections";

const PART_SIZE = 8 * 1024 * 1024;
const MAX_PARTS = 10_000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const UPLOAD_MARKER = "vaultdrive-upload";

interface Upload {
  id: string;
  objectKey: string;
  metaUploadId: string;
  metaSize: number;
  metaAccepted: boolean;
  payloadUploadId: string | null;
  payloadSize: number | null;
  completedAt: Date | null;
}

interface ObjectUpload {
  key: string;
  uploadId: string;
  size: number;
  partSize: number;
}

type WriteOperation = { client: S3Client; expiresAt: number; signal: AbortSignal };
type UploadMethods = Pick<StorageConnector,
  "beginMetadataUpload" | "completeMetadataUpload" | "beginPayloadUpload" |
  "uploadPart" | "uploadStatus" | "completeUpload" | "abortUpload">;

function noUpload(error: unknown) {
  return (error as { name?: string } | null)?.name === "NoSuchUpload" || awsStatus(error) === 404;
}

function metadata(upload: Upload): ObjectUpload {
  return {
    key: upload.objectKey + ".meta", uploadId: upload.metaUploadId,
    size: upload.metaSize, partSize: upload.metaSize,
  };
}

function payload(upload: Upload): ObjectUpload {
  if (!upload.payloadUploadId || !upload.payloadSize) throw new StorageError("The payload upload has not started.", 409);
  return { key: upload.objectKey, uploadId: upload.payloadUploadId, size: upload.payloadSize, partSize: PART_SIZE };
}

function partLength(object: ObjectUpload, partNumber: number) {
  return Math.min(object.partSize, object.size - (partNumber - 1) * object.partSize);
}

export function s3UploadMethods(
  sourceId: string,
  settings: S3Settings,
  folderPrefix: (folderId: string) => string,
  metadataId: (key: string) => string,
): UploadMethods {
  const bucketOwner = expectedBucketOwner(settings);
  const bucket = { Bucket: settings.bucket, ExpectedBucketOwner: bucketOwner };

  async function operation<T>(work: (access: WriteOperation) => Promise<T>, timeout = 30_000) {
    if (!settings.allowUploads) throw new StorageError("Uploads are disabled for this S3 source.", 405);
    const signal = AbortSignal.timeout(timeout);
    try {
      const access = await getS3Access(settings, sourceId, true);
      signal.throwIfAborted();
      return await work({ ...access, signal });
    } catch (error) {
      if (signal.aborted) throw new StorageError("Amazon S3 did not finish the upload request in time. Resume to check its status.", 504);
      throw s3Error(error);
    }
  }

  async function withUpload<T>(
    id: string, access: WriteOperation, work: (upload: Upload, transaction: PoolClient) => Promise<T>,
  ) {
    if (!UUID.test(id)) throw new StorageError("Invalid S3 upload.", 400);
    const transaction = await database.connect();
    try {
      await transaction.query("BEGIN");
      await transaction.query("SET LOCAL lock_timeout = '5s'");
      const { rows: [upload] } = await transaction.query<Upload>(
        `SELECT u.id, u.object_key AS "objectKey", u.meta_upload_id AS "metaUploadId",
          u.meta_size AS "metaSize", u.meta_accepted AS "metaAccepted",
          u.payload_upload_id AS "payloadUploadId", u.payload_size::float8 AS "payloadSize",
          u.completed_at AS "completedAt"
        FROM storage_s3_uploads u JOIN storage_s3_connections s ON s.source_id = u.source_id
        WHERE u.source_id = $1 AND u.id = $2 AND s.allow_uploads
        AND u.created_at > now() - interval '1 day' FOR UPDATE OF u`,
        [sourceId, id],
      );
      if (!upload) throw new StorageError("The S3 upload was not found or has expired.", 404);
      access.signal.throwIfAborted();
      const result = await work(upload, transaction);
      await transaction.query("COMMIT");
      return result;
    } catch (error) {
      await transaction.query("ROLLBACK").catch(() => undefined);
      if ((error as { code?: string } | null)?.code === "55P03") {
        throw new StorageError("Another request is updating this upload. Try again shortly.", 409);
      }
      throw error;
    } finally {
      transaction.release();
    }
  }

  async function initiate({ client, signal }: WriteOperation, key: string, id: string) {
    const { UploadId } = await client.send(new CreateMultipartUploadCommand({
      ...bucket, Key: key, ContentType: "application/octet-stream",
      ServerSideEncryption: "AES256", ChecksumAlgorithm: "SHA256",
      Metadata: { [UPLOAD_MARKER]: id },
    }), { abortSignal: signal });
    if (!UploadId) throw new StorageError("S3 did not start a multipart upload.", 502);
    return UploadId;
  }

  async function abort(client: S3Client, key: string, uploadId: string) {
    try {
      await client.send(new AbortMultipartUploadCommand({ ...bucket, Key: key, UploadId: uploadId }), {
        abortSignal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      if (!noUpload(error)) throw error;
    }
  }

  async function signPart(access: WriteOperation, object: ObjectUpload, partNumber: number, checksum: string) {
    const size = partLength(object, partNumber);
    if (size <= 0 || partNumber < 1 || partNumber > MAX_PARTS) {
      throw new StorageError("This part is outside the S3 upload.", 400);
    }
    access.signal.throwIfAborted();
    const expiresIn = Math.min(180, Math.floor((access.expiresAt - Date.now()) / 1000) - 5);
    if (expiresIn <= 0) throw new StorageError("AWS upload authorization expired. Try again.", 503);
    const url = await getSignedUrl(access.client, new UploadPartCommand({
      ...bucket, Key: object.key, UploadId: object.uploadId, PartNumber: partNumber,
      ContentLength: size, ChecksumSHA256: checksum,
    }), {
      expiresIn,
      signableHeaders: new Set(["content-length"]),
      unhoistableHeaders: new Set(["x-amz-checksum-sha256", "x-amz-expected-bucket-owner"]),
    });
    return { url, bucketOwner };
  }

  async function listParts(access: WriteOperation, object: ObjectUpload) {
    const parts: Part[] = [];
    let marker: string | undefined;
    for (let page = 0; page < 10; page++) {
      const response = await access.client.send(new ListPartsCommand({
        ...bucket, Key: object.key, UploadId: object.uploadId, PartNumberMarker: marker,
      }), { abortSignal: access.signal });
      parts.push(...(response.Parts ?? []));
      if (!response.IsTruncated) return parts;
      if (!response.NextPartNumberMarker || response.NextPartNumberMarker === marker) break;
      marker = response.NextPartNumberMarker;
    }
    throw new StorageError("S3 returned an invalid multipart listing.", 502);
  }

  async function published(access: WriteOperation, object: ObjectUpload, id: string) {
    try {
      const response = await access.client.send(new HeadObjectCommand({ ...bucket, Key: object.key }), {
        abortSignal: access.signal,
      });
      if (response.Metadata?.[UPLOAD_MARKER] !== id || response.ContentLength !== object.size) {
        throw new StorageError("An object already exists with this file ID.", 409);
      }
      return response;
    } catch (error) {
      // S3 may return AccessDenied for a missing key with a prefix-scoped role.
      if (awsStatus(error) === 404 || awsStatus(error) === 403) return null;
      throw error;
    }
  }

  function verifiedParts(parts: Part[], object: ObjectUpload) {
    let size = 0;
    for (const [index, part] of parts.entries()) {
      const number = index + 1;
      const expected = partLength(object, number);
      if (part.PartNumber !== number || part.Size !== expected || expected <= 0 || !part.ETag || !part.ChecksumSHA256) {
        throw new StorageError("S3 reported unexpected upload parts.", 409);
      }
      size += expected;
    }
    return size;
  }

  async function publish(access: WriteOperation, object: ObjectUpload) {
    const parts = await listParts(access, object);
    if (verifiedParts(parts, object) !== object.size) throw new StorageError("The S3 upload is incomplete.", 409);
    await access.client.send(new CompleteMultipartUploadCommand({
      ...bucket, Key: object.key, UploadId: object.uploadId, IfNoneMatch: "*",
      MultipartUpload: { Parts: parts.map(({ PartNumber, ETag, ChecksumSHA256 }) => ({ PartNumber, ETag, ChecksumSHA256 })) },
    }), { abortSignal: access.signal });
  }

  return {
    beginMetadataUpload(folder, size, _origin, requestedId, checksum) {
      return operation(async (access) => {
        if (!checksum) throw new StorageError("A checksum is required for S3 metadata uploads.", 400);
        const id = randomUUID();
        const opaqueId = requestedId ?? `${Date.now()}${randomInt(100_000_000, 1_000_000_000)}`;
        const key = folderPrefix(folder) + opaqueId;
        if (Buffer.byteLength(key + ".meta") > 1024) throw new StorageError("The S3 folder path is too long.", 400);
        const uploadId = await initiate(access, key + ".meta", id);
        try {
          const session = await signPart(access, { key: key + ".meta", uploadId, size, partSize: size }, 1, checksum);
          const { rowCount } = await database.query(
            `WITH expired AS (
               DELETE FROM storage_s3_uploads WHERE source_id = $1 AND object_key <> $3
                 AND created_at <= now() - interval '1 day'
             )
             INSERT INTO storage_s3_uploads (id, source_id, object_key, meta_upload_id, meta_size)
             SELECT $2, source_id, $3, $4, $5 FROM storage_s3_connections
             WHERE source_id = $1 AND allow_uploads
             ON CONFLICT (source_id, object_key) DO UPDATE SET id = EXCLUDED.id,
               meta_upload_id = EXCLUDED.meta_upload_id, meta_size = EXCLUDED.meta_size,
               meta_accepted = false, payload_upload_id = NULL, payload_size = NULL,
               completed_at = NULL, created_at = now()
             WHERE storage_s3_uploads.created_at <= now() - interval '1 day'`,
            [sourceId, id, key, uploadId, size],
          );
          if (!rowCount) throw new StorageError("The S3 file ID is already in use or uploads were disabled.", 409);
          return { transport: "s3", metaFile: { id }, opaqueId, sessionUrl: session.url, bucketOwner };
        } catch (error) {
          await abort(access.client, key + ".meta", uploadId).catch(() => undefined);
          throw error;
        }
      });
    },
    completeMetadataUpload(id) {
      return operation((access) => withUpload(id, access, async (upload, db) => {
        if (!upload.metaAccepted) {
          const object = metadata(upload);
          if (verifiedParts(await listParts(access, object), object) !== object.size) {
            throw new StorageError("The S3 metadata upload is incomplete.", 409);
          }
          await db.query("UPDATE storage_s3_uploads SET meta_accepted = true WHERE id = $1", [id]);
        }
        // The sidecar remains hidden until its payload is committed.
        return { id };
      }));
    },
    beginPayloadUpload(id, size) {
      return operation(async (access) => {
        if (size > PART_SIZE * MAX_PARTS) throw new StorageError("The file is too large for the S3 multipart limit.", 413);
        let created: { key: string; uploadId: string } | undefined;
        try {
          return await withUpload(id, access, async (upload, db) => {
            if (!upload.metaAccepted) throw new StorageError("Upload the metadata first.", 409);
            if (upload.payloadSize !== null && upload.payloadSize !== size) {
              throw new StorageError("The payload size changed during upload.", 409);
            }
            if (!upload.payloadUploadId) {
              const uploadId = await initiate(access, upload.objectKey, id);
              created = { key: upload.objectKey, uploadId };
              await db.query("UPDATE storage_s3_uploads SET payload_upload_id = $1, payload_size = $2 WHERE id = $3", [uploadId, size, id]);
            }
            return { transport: "s3", payloadFileId: id, partSize: PART_SIZE, finalizationRequired: true };
          });
        } catch (error) {
          if (created) await abort(access.client, created.key, created.uploadId).catch(() => undefined);
          throw error;
        }
      });
    },
    uploadPart(id, partNumber, checksum) {
      return operation((access) => withUpload(id, access, (upload) => {
        if (upload.completedAt) throw new StorageError("This upload is already complete.", 409);
        if (!checksum) throw new StorageError("A checksum is required for S3 upload parts.", 400);
        return signPart(access, payload(upload), partNumber, checksum);
      }));
    },
    uploadStatus(id) {
      return operation((access) => withUpload(id, access, async (upload) => {
        const object = payload(upload);
        if (upload.completedAt) return { offset: object.size };
        try {
          return { offset: verifiedParts(await listParts(access, object), object) };
        } catch (error) {
          if (!noUpload(error) || !(await published(access, object, id))) throw error;
          return { offset: object.size };
        }
      }));
    },
    completeUpload(id, payloadId) {
      return operation((access) => withUpload(id, access, async (upload, db): Promise<DriveMetaFile> => {
        if (id !== payloadId) throw new StorageError("The S3 upload IDs do not match.", 400);
        const sidecar = metadata(upload);
        if (!upload.completedAt) {
          const content = payload(upload);
          // Check for conflicts on both keys before publishing either object.
          // An earlier attempt may have committed one or both objects at S3.
          const [publishedContent, publishedSidecar] = await Promise.all([
            published(access, content, id),
            published(access, sidecar, id),
          ]);
          if (!publishedContent) await publish(access, content);
          if (!publishedSidecar) await publish(access, sidecar);
          await db.query("UPDATE storage_s3_uploads SET completed_at = now() WHERE id = $1", [id]);
        }
        return {
          id: metadataId(sidecar.key),
          name: sidecar.key.split("/").at(-1)!,
          size: String(upload.metaSize),
          modifiedTime: (upload.completedAt ?? new Date()).toISOString(),
        };
      }), 100_000);
    },
    abortUpload(id, payloadId) {
      return operation(async (access) => {
        if (payloadId !== undefined && payloadId !== id) throw new StorageError("The S3 upload IDs do not match.", 400);
        try {
          await withUpload(id, access, async (upload, db) => {
            if (upload.completedAt) return;
            await abort(access.client, metadata(upload).key, upload.metaUploadId);
            if (upload.payloadUploadId) await abort(access.client, upload.objectKey, upload.payloadUploadId);
            await db.query("DELETE FROM storage_s3_uploads WHERE id = $1", [id]);
          });
        } catch (error) {
          if (!(error instanceof StorageError && error.status === 404)) throw error;
        }
      });
    },
  };
}
