import { deleteObjectPair } from "./delete-object-pair";
import { backupBytes } from "./vault-backup";
import { MAX_ENCRYPTED_METADATA_BYTES as MAX_METADATA_BYTES } from "@/lib/metadata-limits";
import { safeObjectPath } from "./object-path";
import { createHash } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, HeadObjectCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { S3PayloadSession } from "@/lib/direct-payload-source";
import type { BreadcrumbItem, DriveFolder, DriveMetaFile } from "@/types";
import type { StorageConnector } from "./connector";
import { StorageError } from "./error";
import { expectedBucketOwner, getS3Access, s3Error } from "./s3-access";
import type { S3Settings } from "./s3-connections";
import { s3UploadMethods } from "./s3-upload";

const MAX_LIST_PAGES = 100;
const PRESIGNED_SECONDS = 180;

function encodePath(path: string) {
  return path ? "s3_" + Buffer.from(path).toString("base64url") : "root";
}

function decodePath(id: string, prefix: string) {
  if (!/^s3_[A-Za-z0-9_-]{1,1366}$/.test(id)) throw new StorageError("Invalid S3 entry.", 400);
  const path = Buffer.from(id.slice(3), "base64url").toString("utf8");
  if (encodePath(path) !== id || !safeObjectPath(path) || Buffer.byteLength(prefix + path) > 1024) {
    throw new StorageError("Invalid S3 entry.", 400);
  }
  return path;
}

function metadataPath(id: string, prefix: string) {
  const path = decodePath(id, prefix);
  if (!/(^|\/)\d{1,32}\.meta$/.test(path)) throw new StorageError("The S3 metadata object was not found.", 404);
  return path;
}

function readOnly(): never {
  throw new StorageError("This Amazon S3 source is read-only.", 405);
}

export function s3Connector(sourceId: string, label: string, settings: S3Settings): StorageConnector {
  const bucket = { Bucket: settings.bucket, ExpectedBucketOwner: expectedBucketOwner(settings) };
  const folderPath = (id: string) => id === "root" ? "" : decodePath(id, settings.prefix);
  const folderPrefix = (path: string) => settings.prefix + (path ? path + "/" : "");
  const relativePath = (key: string) => key.startsWith(settings.prefix) ? key.slice(settings.prefix.length) : "";
  const execute = async <T>(signal: AbortSignal, run: (client: S3Client, signal: AbortSignal, expiresAt: number) => Promise<T>, write: boolean | "delete" = false) => {
    const operation = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    try {
      operation.throwIfAborted();
      const { client, expiresAt } = await getS3Access(settings, sourceId, write);
      operation.throwIfAborted();
      return await run(client, operation, expiresAt);
    } catch (error) {
      signal.throwIfAborted();
      if (operation.aborted) throw new StorageError("Amazon S3 did not respond in time.", 504);
      throw s3Error(error);
    }
  };

  async function* list(client: S3Client, prefix: string, signal: AbortSignal) {
    let token: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const response = await client.send(new ListObjectsV2Command({
        ...bucket,
        Prefix: prefix,
        Delimiter: "/",
        ContinuationToken: token,
      }), { abortSignal: signal });
      yield response;
      if (!response.IsTruncated) return;
      if (!response.NextContinuationToken || token === response.NextContinuationToken) {
        throw new StorageError("S3 returned an invalid listing cursor.", 502);
      }
      token = response.NextContinuationToken;
    }
    throw new StorageError("This S3 folder has too many entries to browse. Use a narrower prefix.", 413);
  }

  return {
    async saveVaultKey(name, record, signal) {
      if (!settings.allowUploads) readOnly();
      await execute(signal, async (client, abortSignal) => {
        const Key = settings.prefix + name;
        const options = { abortSignal };
        const existing = await client.send(new GetObjectCommand({ ...bucket, Key, Range: "bytes=0-2048" }), options)
          .catch(error => { if (s3Error(error).status !== 404) throw error; return null; });
        if (existing && (!existing.Body || !existing.ETag)) throw new StorageError("Invalid backup.", 409);
        const body = await backupBytes(record, existing?.Body ? new Response(existing.Body.transformToWebStream()) : undefined);
        if (body) await client.send(new PutObjectCommand({
          ...bucket, Key, Body: body, ContentType: "application/json",
          ...(existing ? { IfMatch: existing.ETag } : { IfNoneMatch: "*" }),
        }), options);
      }, true);
    },
    ...s3UploadMethods(sourceId, settings, (id) => folderPrefix(folderPath(id)), (key) => encodePath(relativePath(key))),
    listFolders(id, signal) {
      const prefix = folderPrefix(folderPath(id));
      return execute(signal, async (client, requestSignal) => {
        const folders: DriveFolder[] = [];
        for await (const page of list(client, prefix, requestSignal)) {
          for (const { Prefix: child } of page.CommonPrefixes ?? []) {
            if (!child?.startsWith(prefix) || !child.endsWith("/")) continue;
            const name = child.slice(prefix.length, -1);
            const path = relativePath(child).slice(0, -1);
            if (name && !name.includes("/") && safeObjectPath(path)) folders.push({ id: encodePath(path), name });
          }
        }
        return folders;
      });
    },
    listMetadata(id, signal) {
      const prefix = folderPrefix(folderPath(id));
      return execute(signal, async (client, requestSignal) => {
        const files: DriveMetaFile[] = [];
        for await (const page of list(client, prefix, requestSignal)) {
          for (const item of page.Contents ?? []) {
            if (!item.Key?.startsWith(prefix) || !item.LastModified || typeof item.Size !== "number") continue;
            const name = item.Key.slice(prefix.length);
            if (!/^\d{1,32}\.meta$/.test(name)) continue;
            files.push({
              id: encodePath(relativePath(item.Key)),
              name,
              size: String(item.Size),
              modifiedTime: item.LastModified.toISOString(),
              revision: item.ETag,
            });
          }
        }
        return files;
      });
    },
    async breadcrumbs(id, signal) {
      signal.throwIfAborted();
      const path = folderPath(id);
      const crumbs: BreadcrumbItem[] = [{ id: "root", name: label }];
      if (path) {
        let parent = "";
        for (const name of path.split("/")) {
          parent = parent ? parent + "/" + name : name;
          crumbs.push({ id: encodePath(parent), name });
        }
      }
      return crumbs;
    },
    readMetadata(id, signal) {
      const key = settings.prefix + metadataPath(id, settings.prefix);
      return execute(signal, async (client, requestSignal) => {
        const { Body, ContentLength } = await client.send(new GetObjectCommand({
          ...bucket,
          Key: key,
          Range: `bytes=0-${MAX_METADATA_BYTES}`,
        }), { abortSignal: requestSignal });
        if (!Body) throw new StorageError("S3 returned an empty metadata response.", 502);
        const stream = Body.transformToWebStream();
        if (typeof ContentLength !== "number" || ContentLength > MAX_METADATA_BYTES) {
          await stream.cancel().catch(() => undefined);
          throw new StorageError("The encrypted metadata is too large.", 413);
        }
        let length = 0;
        const bounded = stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            length += chunk.byteLength;
            if (length > ContentLength) controller.error(new Error("S3 metadata size changed."));
            else controller.enqueue(chunk);
          },
          flush(controller) {
            if (length !== ContentLength) controller.error(new Error("S3 metadata response ended early."));
          },
        }), { signal: requestSignal });
        return new Response(bounded);
      });
    },
    openRead(id, signal) {
      const meta = settings.prefix + metadataPath(id, settings.prefix);
      const key = meta.slice(0, -".meta".length);
      return execute(signal, async (client, requestSignal, temporaryExpiry): Promise<S3PayloadSession> => {
        const [, object] = await Promise.all([
          client.send(new HeadObjectCommand({ ...bucket, Key: meta }), { abortSignal: requestSignal }),
          client.send(new HeadObjectCommand({ ...bucket, Key: key }), { abortSignal: requestSignal }),
        ]);
        const { ContentLength, ETag } = object;
        if (
          typeof ContentLength !== "number" || !Number.isSafeInteger(ContentLength) || ContentLength <= 0 ||
          !ETag || !/^"[a-zA-Z0-9_-]{1,128}"$/.test(ETag)
        ) {
          throw new StorageError("S3 returned invalid payload metadata.", 502);
        }

        const now = Date.now();
        const expiresIn = Math.min(PRESIGNED_SECONDS, Math.floor((temporaryExpiry - now) / 1000) - 5);
        if (expiresIn <= 0) throw new StorageError("The AWS role credentials expired. Try again.", 503);
        requestSignal.throwIfAborted();
        const downloadUri = await getSignedUrl(client, new GetObjectCommand({
          ...bucket,
          Key: key,
          IfMatch: ETag,
          ResponseCacheControl: "private, no-store",
        }), {
          expiresIn,
          signableHeaders: new Set(["if-match"]),
          unhoistableHeaders: new Set(["x-amz-expected-bucket-owner"]),
        });
        const payloadFileId = createHash("sha256")
          .update(JSON.stringify([settings.bucket, bucket.ExpectedBucketOwner, key, ETag])).digest("base64url");
        return {
          transport: "s3", downloadUri, payloadFileId,
          encryptedSize: ContentLength, etag: ETag, bucketOwner: bucket.ExpectedBucketOwner,
          partialDownloadAllowed: true, expiresAt: now + expiresIn * 1000,
        };
      });
    },
    async updateMetadata() { return readOnly(); },
    async trash(id, expected) {
      if (!settings.allowDeletes) throw new StorageError("S3 deletion is disabled.", 405);
      const path = metadataPath(id, settings.prefix);
      return execute(AbortSignal.timeout(30_000), async (client, abortSignal) => {
        const options = { abortSignal };
        return deleteObjectPair(id, settings.prefix + path, encodePath(path.slice(0, -5)), expected,
          async Key => {
            const object = await client.send(new HeadObjectCommand({ ...bucket, Key }), options);
            return { revision: object.ETag, modifiedTime: object.LastModified?.toISOString() };
          },
          async (Key, IfMatch) => {
            await client.send(new DeleteObjectCommand({ ...bucket, Key, IfMatch }), options);
          });
      }, "delete");
    },
  };
}
