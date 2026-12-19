import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { BlobGetPropertiesResponse, BlockBlobClient } from "@azure/storage-blob";
import type { PoolClient } from "pg";
import { database } from "@/lib/database";
import { AZURE_GUID, AZURE_STAGING } from "@/lib/storage/azure-setup";
import type { StorageConnector } from "./connector";
import { StorageError } from "./error";
import { azureAccess, azureBlobCapability, azureError, azureStatus } from "./azure-access";
import type { AzureSettings } from "./azure-connections";

const PART_BYTES = 8 * 1024 * 1024;
const MAX_PARTS = 10_000;
const MARKER = "vaultdrive_upload";

interface Upload {
  key: string;
  metaSize: number;
  metaEtag: string | null;
  payloadSize: number | null;
  completedAt: Date | null;
}

function blockId(part: number) {
  return Buffer.from(String(part).padStart(5, "0")).toString("base64");
}

async function properties(blob: BlockBlobClient, signal: AbortSignal) {
  try {
    return await blob.getProperties({ abortSignal: signal });
  } catch (error) {
    if (azureStatus(error) === 404) return null;
    throw error;
  }
}

function owned(blob: BlobGetPropertiesResponse | null, id: string, size: number) {
  return blob?.metadata?.[MARKER] === id && blob.contentLength === size;
}

function stageName(prefix: string, id: string, metadata: boolean) {
  return prefix + AZURE_STAGING + id + (metadata ? ".meta.pending" : ".payload.pending");
}

export async function verifyAzureUploads(settings: AzureSettings, sourceId: string, signal: AbortSignal) {
  const blob = azureAccess(settings, sourceId).container.getBlockBlobClient(stageName(settings.prefix, randomUUID(), true));
  const response = await blob.upload(new Uint8Array(), 0, { abortSignal: signal, conditions: { ifNoneMatch: "*" } });
  if (!response.etag) throw new StorageError("Azure returned an invalid upload verification result.", 502);
  await blob.delete({ abortSignal: signal, conditions: { ifMatch: response.etag } });
}

export function azureUploadMethods(
  sourceId: string,
  settings: AzureSettings,
  folderPrefix: (folderId: string) => string,
  metadataId: (key: string) => string,
): Pick<StorageConnector, "beginMetadataUpload" | "completeMetadataUpload" | "beginPayloadUpload" | "uploadPart" | "uploadStatus" | "completeUpload" | "abortUpload"> {
  const access = azureAccess(settings, sourceId);

  function requireUploads() {
    if (!settings.allowUploads) throw new StorageError("Uploads are disabled for this Azure source.", 405);
  }

  async function withUpload<T>(id: string, run: (row: Upload, db: PoolClient, signal: AbortSignal) => Promise<T>) {
    requireUploads();
    if (!AZURE_GUID.test(id)) throw new StorageError("Invalid Azure upload.", 400);
    const db = await database.connect();
    const signal = AbortSignal.timeout(60_000);
    try {
      await db.query("BEGIN");
      await db.query("SET LOCAL lock_timeout = '5s'");
      const { rows: [row] } = await db.query<Upload>(
        `SELECT u.object_key AS key, u.meta_size AS "metaSize", u.meta_etag AS "metaEtag",
           u.payload_size::float8 AS "payloadSize", u.completed_at AS "completedAt"
         FROM storage_azure_uploads u JOIN storage_azure_connections c ON c.source_id = u.source_id
         WHERE u.source_id = $1 AND u.id = $2 AND c.allow_uploads
           AND u.created_at > now() - interval '1 day' FOR UPDATE OF u FOR SHARE OF c`,
        [sourceId, id],
      );
      if (!row) throw new StorageError("This Azure upload is missing or expired.", 404);
      const result = await run(row, db, signal);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      if ((error as { code?: string } | null)?.code === "55P03") {
        throw new StorageError("Another request is updating this upload. Try again shortly.", 409);
      }
      if (signal.aborted) throw new StorageError("Azure did not finish finalizing. Resume the upload to check its status.", 504);
      throw azureError(error);
    } finally {
      db.release();
    }
  }

  async function signBlock(name: string, part: number, signal: AbortSignal) {
    const { url } = await azureBlobCapability(settings, access, name, "w");
    signal.throwIfAborted();
    const signed = new URL(url);
    signed.searchParams.set("comp", "block");
    signed.searchParams.set("blockid", blockId(part));
    return signed.href;
  }

  async function stagedParts(blob: BlockBlobClient, size: number, partSize: number, signal: AbortSignal) {
    let blocks: Array<{ name: string; size: number }>;
    try {
      const result = await blob.getBlockList("uncommitted", { abortSignal: signal });
      blocks = result.uncommittedBlocks ?? [];
    } catch (error) {
      if (azureStatus(error) === 404) return { ids: [], offset: 0 };
      throw error;
    }
    const ids: string[] = [];
    let offset = 0;
    const listed = new Map(blocks.map((block) => [block.name, block]));
    if (listed.size !== blocks.length) throw new StorageError("Azure listed duplicate upload blocks.", 409);
    for (let part = 1; part <= listed.size; part++) {
      const block = listed.get(blockId(part));
      const expected = Math.min(size - offset, partSize);
      if (!block || expected <= 0 || block.size !== expected) {
        throw new StorageError("Azure reported unexpected upload blocks.", 409);
      }
      ids.push(block.name);
      offset += expected;
    }
    return { ids, offset };
  }

  async function commitStage(blob: BlockBlobClient, id: string, size: number, partSize: number, signal: AbortSignal) {
    const prior = await properties(blob, signal);
    if (prior) {
      if (owned(prior, id, size) && prior.etag) return prior.etag;
      throw new StorageError("The temporary Azure blob changed.", 409);
    }
    const { ids, offset } = await stagedParts(blob, size, partSize, signal);
    if (offset !== size) throw new StorageError("The Azure upload is incomplete.", 409);
    const { etag } = await blob.commitBlockList(ids, {
      abortSignal: signal,
      conditions: { ifNoneMatch: "*" },
      metadata: { [MARKER]: id },
      blobHTTPHeaders: { blobContentType: "application/octet-stream", blobCacheControl: "private, no-store" },
    });
    if (!etag) throw new StorageError("Azure returned an invalid upload revision.", 502);
    return etag;
  }

  async function copyPayload(stage: BlockBlobClient, target: BlockBlobClient, id: string, size: number, signal: AbortSignal) {
    const active = await properties(target, signal);
    if (active) {
      if (active.metadata?.[MARKER] !== id) throw new StorageError("A blob already exists with this file ID.", 409);
      if (active.copyStatus === "pending") throw new StorageError("Azure is still publishing the payload. Resume shortly.", 409);
      if (active.copyStatus === "success" && active.contentLength === size) return;
      if (!active.etag || !["failed", "aborted"].includes(active.copyStatus ?? "")) {
        throw new StorageError("The published Azure blob changed.", 409);
      }
      await target.delete({ abortSignal: signal, conditions: { ifMatch: active.etag } });
    }
    const etag = await commitStage(stage, id, size, PART_BYTES, signal);
    // Both blobs belong to the same account and the Entra identity can read
    // the source. Keep signed URLs out of Azure's persisted copy properties.
    await target.beginCopyFromURL(stage.url, {
      abortSignal: signal, metadata: { [MARKER]: id },
      conditions: { ifNoneMatch: "*" }, sourceConditions: { ifMatch: etag },
    });
    for (;;) {
      const published = await properties(target, signal);
      if (owned(published, id, size) && published?.copyStatus === "success") return;
      if (published?.metadata?.[MARKER] !== id || published.copyStatus !== "pending") {
        throw new StorageError("Azure could not publish the payload. Resume the upload.", 502);
      }
      await delay(1000, undefined, { signal });
    }
  }

  return {
    async beginMetadataUpload(folder, size, _origin, opaqueId) {
      requireUploads();
      const id = randomUUID();
      const key = folderPrefix(folder) + (opaqueId ?? `${Date.now()}${randomInt(100_000_000, 1_000_000_000)}`);
      const stage = stageName(settings.prefix, id, true);
      if (Buffer.byteLength(key + ".meta") > 1024 || access.container.getBlobClient(stage).url.length > 2048) {
        throw new StorageError("The Azure folder path or vault prefix is too long.", 400);
      }
      const signal = AbortSignal.timeout(30_000);
      try {
        const existing = await Promise.all([key, key + ".meta"].map((name) =>
          properties(access.container.getBlockBlobClient(name), signal)));
        if (existing.some(Boolean)) throw new StorageError("This file ID is already in use.", 409);
        const { rowCount } = await database.query(
          `WITH expired AS (
             DELETE FROM storage_azure_uploads WHERE source_id = $1 AND object_key <> $3
               AND created_at <= now() - interval '1 day'
           )
           INSERT INTO storage_azure_uploads (id, source_id, object_key, meta_size)
           SELECT $2, source_id, $3, $4 FROM storage_azure_connections WHERE source_id = $1 AND allow_uploads
           ON CONFLICT (source_id, object_key) DO UPDATE SET id = EXCLUDED.id, meta_size = EXCLUDED.meta_size,
             meta_etag = NULL, payload_size = NULL, completed_at = NULL, created_at = now()
           WHERE storage_azure_uploads.created_at <= now() - interval '1 day'`,
          [sourceId, id, key, size],
        );
        if (!rowCount) throw new StorageError("This file ID is reserved or uploads are disabled.", 409);
        try {
          const sessionUrl = await withUpload(id, (_row, _db, operation) => signBlock(stage, 1, operation));
          return { transport: "azure", metaFile: { id }, opaqueId: key.split("/").at(-1)!, sessionUrl };
        } catch (error) {
          await database.query("DELETE FROM storage_azure_uploads WHERE id = $1", [id]).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        throw azureError(error);
      }
    },
    completeMetadataUpload(id) {
      return withUpload(id, async (upload, db, signal) => {
        if (!upload.metaEtag) {
          const blob = access.container.getBlockBlobClient(stageName(settings.prefix, id, true));
          const etag = await commitStage(blob, id, upload.metaSize, upload.metaSize, signal);
          await db.query("UPDATE storage_azure_uploads SET meta_etag = $2 WHERE id = $1", [id, etag]);
        }
        return { id };
      });
    },
    beginPayloadUpload(id, size) {
      if (size > PART_BYTES * MAX_PARTS) throw new StorageError("The file exceeds the Azure block upload limit.", 413);
      return withUpload(id, async (upload, db) => {
        if (!upload.metaEtag || upload.completedAt || (upload.payloadSize !== null && upload.payloadSize !== size)) {
          throw new StorageError("The Azure upload cannot accept this payload.", 409);
        }
        await db.query("UPDATE storage_azure_uploads SET payload_size = $2 WHERE id = $1", [id, size]);
        return { transport: "azure", payloadFileId: id, partSize: PART_BYTES, finalizationRequired: true };
      });
    },
    uploadPart(id, part) {
      return withUpload(id, async (upload, _db, signal) => {
        if (!upload.payloadSize || upload.completedAt || part > Math.ceil(upload.payloadSize / PART_BYTES)) {
          throw new StorageError("Invalid Azure upload block number.", 400);
        }
        return { url: await signBlock(stageName(settings.prefix, id, false), part, signal) };
      });
    },
    uploadStatus(id) {
      return withUpload(id, async (upload, _db, signal) => {
        if (!upload.payloadSize) throw new StorageError("The Azure payload has not started.", 409);
        if (upload.completedAt) return { offset: upload.payloadSize };
        const staged = access.container.getBlockBlobClient(stageName(settings.prefix, id, false));
        if (owned(await properties(staged, signal), id, upload.payloadSize)) return { offset: upload.payloadSize };
        return { offset: (await stagedParts(staged, upload.payloadSize, PART_BYTES, signal)).offset };
      });
    },
    async completeUpload(id, payloadId) {
      if (id !== payloadId) throw new StorageError("The Azure upload IDs do not match.", 400);
      const stagedMeta = access.container.getBlockBlobClient(stageName(settings.prefix, id, true));
      const stagedPayload = access.container.getBlockBlobClient(stageName(settings.prefix, id, false));
      const file = await withUpload(id, async (upload, db, signal) => {
        if (!upload.metaEtag || !upload.payloadSize) throw new StorageError("The Azure upload has not started.", 409);
        const meta = access.container.getBlockBlobClient(upload.key + ".meta");
        if (!upload.completedAt) {
          const existing = await properties(meta, signal);
          if (existing && !owned(existing, id, upload.metaSize)) throw new StorageError("A metadata blob already exists with this file ID.", 409);
          let sourceAuthorization;
          if (!existing) {
            const source = await properties(stagedMeta, signal);
            if (!owned(source, id, upload.metaSize) || source?.etag !== upload.metaEtag) {
              throw new StorageError("The temporary Azure metadata changed. Cancel and start a new upload.", 409);
            }
            const { token } = await access.getToken();
            sourceAuthorization = { scheme: "Bearer", value: token };
          }
          await copyPayload(stagedPayload, access.container.getBlockBlobClient(upload.key), id, upload.payloadSize, signal);
          if (sourceAuthorization) {
            await meta.syncUploadFromURL(stagedMeta.url, {
              abortSignal: signal, metadata: { [MARKER]: id }, sourceAuthorization,
              conditions: { ifNoneMatch: "*" }, sourceConditions: { ifMatch: upload.metaEtag },
            });
          }
          await db.query("UPDATE storage_azure_uploads SET completed_at = now() WHERE id = $1", [id]);
        }
        return { id: metadataId(meta.name), name: meta.name.split("/").at(-1)!, size: String(upload.metaSize), modifiedTime: (upload.completedAt ?? new Date()).toISOString() };
      });
      const signal = AbortSignal.timeout(10_000);
      await Promise.allSettled([stagedMeta, stagedPayload].map((blob) => blob.deleteIfExists({ abortSignal: signal })));
      return file;
    },
    async abortUpload(id, payloadId) {
      if (payloadId !== undefined && id !== payloadId) throw new StorageError("The Azure upload IDs do not match.", 400);
      try {
        await withUpload(id, async (upload, db, signal) => {
          if (upload.completedAt) return;
          const payload = access.container.getBlockBlobClient(upload.key);
          const [sidecar, object] = await Promise.all([
            properties(access.container.getBlockBlobClient(upload.key + ".meta"), signal),
            properties(payload, signal),
          ]);
          if (!sidecar && object?.metadata?.[MARKER] === id) {
            if (object.copyStatus === "pending" && object.copyId) {
              try {
                await payload.abortCopyFromURL(object.copyId, { abortSignal: signal });
              } catch (error) {
                if ((error as { code?: string } | null)?.code !== "NoPendingCopyOperation") throw error;
              }
            }
            const current = await properties(payload, signal);
            if (current?.metadata?.[MARKER] === id && current.etag) {
              await payload.delete({ abortSignal: signal, conditions: { ifMatch: current.etag } });
            }
          }
          for (const metadata of [true, false]) {
            await access.container.getBlockBlobClient(stageName(settings.prefix, id, metadata)).deleteIfExists({ abortSignal: signal });
          }
          await db.query("DELETE FROM storage_azure_uploads WHERE id = $1", [id]);
        });
      } catch (error) {
        if (!(error instanceof StorageError && error.status === 404)) throw error;
      }
    },
  };
}
