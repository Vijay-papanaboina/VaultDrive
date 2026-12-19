import { randomInt, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { database } from "@/lib/database";
import { validateGcsUploadUrl } from "@/lib/direct-gcs-upload";
import type { StorageConnector } from "./connector";
import { StorageError } from "./error";
import { gcsAccess, gcsObject, gcsObjectsUrl, gcsOk, gcsRequest, gcsXmlObjectUrl, type GcsObject } from "./gcs-access";
import type { GcsSettings } from "./gcs-connections";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MARKER = "vaultdrive-upload";

interface Upload {
  key: string;
  metaSize: number;
  metaGeneration: string | null;
  payloadSize: number | null;
  completedAt: Date | null;
}

function stagedKey(key: string, id: string) {
  return key + "." + id + ".vaultdrive-pending";
}

function uploadMarker(object: GcsObject | null, id: string, size: number) {
  return object?.metadata?.[MARKER] === id && Number(object.size) === size;
}

async function removeObject(bucket: string, key: string, generation: string, token: string, signal: AbortSignal) {
  const url = gcsObjectsUrl(bucket, key);
  url.searchParams.set("ifGenerationMatch", generation);
  const response = await gcsRequest(url, token, signal, { method: "DELETE" });
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
  } else {
    await gcsOk(response);
  }
}

export async function verifyGcsUploads(settings: GcsSettings, sourceId: string, origin: string, signal: AbortSignal) {
  const { token } = await gcsAccess(settings, sourceId, true);
  const id = randomUUID();
  const key = stagedKey(settings.prefix + "0", id);
  const url = gcsObjectsUrl(settings.bucket, undefined, true);
  url.search = new URLSearchParams({ uploadType: "media", name: key, ifGenerationMatch: "0" }).toString();
  const response = await gcsOk(await gcsRequest(url, token, signal, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/octet-stream" }, body: new Uint8Array(),
  }));
  const object = await response.json() as GcsObject;
  if (object.name !== key || !/^\d{1,24}$/.test(object.generation)) {
    throw new StorageError("Cloud Storage returned an invalid permission check result.", 502);
  }
  await removeObject(settings.bucket, key, object.generation, token, signal);
}

export function gcsUploadMethods(
  sourceId: string,
  settings: GcsSettings,
  folderPrefix: (id: string) => string,
  metadataId: (key: string) => string,
): Pick<StorageConnector, "beginMetadataUpload" | "completeMetadataUpload" | "beginPayloadUpload" | "completeUpload" | "abortUpload"> {
  const { bucket } = settings;
  function requireUploads() {
    if (!settings.allowUploads) throw new StorageError("Uploads are disabled for this Cloud Storage source.", 405);
  }

  async function withUpload<T>(id: string, run: (upload: Upload, db: PoolClient, token: string, signal: AbortSignal) => Promise<T>) {
    requireUploads();
    if (!UUID.test(id)) throw new StorageError("Invalid Cloud Storage upload.", 400);
    const { token } = await gcsAccess(settings, sourceId, true);
    const signal = AbortSignal.timeout(60_000);
    const db = await database.connect();
    try {
      await db.query("BEGIN");
      await db.query("SET LOCAL lock_timeout = '5s'");
      const { rows: [upload] } = await db.query<Upload>(
        `SELECT object_key AS key, meta_size AS "metaSize", meta_generation AS "metaGeneration",
           payload_size::float8 AS "payloadSize", completed_at AS "completedAt"
         FROM storage_gcs_uploads u JOIN storage_gcs_connections c ON c.source_id = u.source_id
         WHERE u.source_id = $1 AND u.id = $2 AND c.allow_uploads
           AND u.created_at > now() - interval '1 day' FOR UPDATE OF u FOR SHARE OF c`,
        [sourceId, id],
      );
      if (!upload) throw new StorageError("This Cloud Storage upload is missing or expired.", 404);
      const result = await run(upload, db, token, signal);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      if ((error as { code?: string } | null)?.code === "55P03") {
        throw new StorageError("Another request is updating this upload. Try again shortly.", 409);
      }
      throw error;
    } finally {
      db.release();
    }
  }

  async function initiate(key: string, id: string, origin: string, token: string, signal: AbortSignal) {
    const url = gcsXmlObjectUrl(bucket, key);
    const response = await gcsOk(await gcsRequest(url, token, signal, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/octet-stream",
        "Cache-Control": "private, no-store",
        "X-Goog-Resumable": "start",
        "X-Goog-If-Generation-Match": "0",
        ["X-Goog-Meta-" + MARKER]: id,
      },
      body: new Uint8Array(),
    }));
    await response.body?.cancel();
    const sessionUrl = validateGcsUploadUrl(response.headers.get("Location") ?? "");
    if (decodeURIComponent(new URL(sessionUrl).pathname) !== decodeURIComponent(url.pathname)) {
      throw new StorageError("Cloud Storage returned a session for another object.", 502);
    }
    return sessionUrl;
  }

  async function publishMeta(upload: Upload, id: string, token: string, signal: AbortSignal) {
    const key = upload.key + ".meta";
    const target = await gcsObject(bucket, key, token, signal);
    if (target) {
      if (uploadMarker(target, id, upload.metaSize)) return target;
      throw new StorageError("A metadata object already exists with this file ID.", 409);
    }
    const staged = stagedKey(upload.key, id);
    const url = gcsObjectsUrl(bucket, staged);
    url.pathname += `/rewriteTo/b/${bucket}/o/${encodeURIComponent(key)}`;
    url.search = new URLSearchParams({
      sourceGeneration: upload.metaGeneration!,
      ifSourceGenerationMatch: upload.metaGeneration!,
      ifGenerationMatch: "0",
    }).toString();
    for (let attempt = 0; attempt < 8; attempt++) {
      const response = await gcsOk(await gcsRequest(url, token, signal, { method: "POST" }));
      const result = await response.json() as { done?: boolean; resource?: GcsObject; rewriteToken?: string };
      if (result.done && result.resource && uploadMarker(result.resource, id, upload.metaSize)) return result.resource;
      if (!result.rewriteToken) break;
      url.searchParams.set("rewriteToken", result.rewriteToken);
    }
    throw new StorageError("Cloud Storage did not publish the metadata. Resume to check its status.", 502);
  }

  return {
    async beginMetadataUpload(folder, size, origin, opaqueId) {
      requireUploads();
      const id = randomUUID();
      const key = folderPrefix(folder) + (opaqueId ?? `${Date.now()}${randomInt(100_000_000, 1_000_000_000)}`);
      const staged = stagedKey(key, id);
      if (Buffer.byteLength(staged) > 1024) throw new StorageError("The Cloud Storage folder path is too long.", 400);
      const { token } = await gcsAccess(settings, sourceId, true);
      const signal = AbortSignal.timeout(30_000);
      const [payload, sidecar] = await Promise.all([
        gcsObject(bucket, key, token, signal),
        gcsObject(bucket, key + ".meta", token, signal),
      ]);
      if (payload || sidecar) throw new StorageError("This file ID is already in use.", 409);
      const { rowCount } = await database.query(
        `WITH expired AS (
           DELETE FROM storage_gcs_uploads WHERE source_id = $1 AND object_key <> $3
             AND created_at <= now() - interval '1 day'
         )
         INSERT INTO storage_gcs_uploads (id, source_id, object_key, meta_size)
         SELECT $2, source_id, $3, $4 FROM storage_gcs_connections WHERE source_id = $1 AND allow_uploads
         ON CONFLICT (source_id, object_key) DO UPDATE SET id = EXCLUDED.id, meta_size = EXCLUDED.meta_size,
           meta_generation = NULL, payload_size = NULL, completed_at = NULL, created_at = now()
         WHERE storage_gcs_uploads.created_at <= now() - interval '1 day'`,
        [sourceId, id, key, size],
      );
      if (!rowCount) throw new StorageError("This file ID is reserved or uploads are disabled.", 409);
      try {
        const sessionUrl = await withUpload(id, (_upload, _db, currentToken, currentSignal) =>
          initiate(staged, id, origin, currentToken, currentSignal),
        );
        return { transport: "gcs", metaFile: { id }, opaqueId: key.slice(key.lastIndexOf("/") + 1), sessionUrl };
      } catch (error) {
        await database.query("DELETE FROM storage_gcs_uploads WHERE id = $1", [id]).catch(() => undefined);
        throw error;
      }
    },
    completeMetadataUpload(id) {
      return withUpload(id, async (upload, db, token, signal) => {
        if (!upload.metaGeneration) {
          const object = await gcsObject(bucket, stagedKey(upload.key, id), token, signal);
          if (!object || !uploadMarker(object, id, upload.metaSize)) throw new StorageError("The encrypted metadata is incomplete.", 409);
          await db.query("UPDATE storage_gcs_uploads SET meta_generation = $2 WHERE id = $1", [id, object.generation]);
        }
        return { id };
      });
    },
    beginPayloadUpload(id, size, origin) {
      if (size > 5 * 1024 ** 4) throw new StorageError("The file exceeds the Cloud Storage object size limit.", 413);
      return withUpload(id, async (upload, db, token, signal) => {
        if (!upload.metaGeneration || upload.completedAt || (upload.payloadSize !== null && upload.payloadSize !== size)) {
          throw new StorageError("The upload cannot accept this payload.", 409);
        }
        if (await gcsObject(bucket, upload.key + ".meta", token, signal)) {
          throw new StorageError("A metadata object already exists with this file ID.", 409);
        }
        const sessionUrl = await initiate(upload.key, id, origin, token, signal);
        await db.query("UPDATE storage_gcs_uploads SET payload_size = $2 WHERE id = $1", [id, size]);
        return { transport: "gcs", payloadFileId: id, sessionUrl, finalizationRequired: true };
      });
    },
    async completeUpload(id, payloadId) {
      if (id !== payloadId) throw new StorageError("The upload IDs do not match.", 400);
      return withUpload(id, async (upload, db, token, signal) => {
        if (!upload.metaGeneration || upload.payloadSize === null) throw new StorageError("The upload has not started.", 409);
        const key = upload.key + ".meta";
        let modifiedTime = upload.completedAt?.toISOString();
        if (!modifiedTime) {
          const payload = await gcsObject(bucket, upload.key, token, signal);
          if (!uploadMarker(payload, id, upload.payloadSize)) throw new StorageError("The encrypted payload is incomplete.", 409);
          const meta = await publishMeta(upload, id, token, signal);
          await db.query("UPDATE storage_gcs_uploads SET completed_at = now() WHERE id = $1", [id]);
          await removeObject(bucket, stagedKey(upload.key, id), upload.metaGeneration, token, signal).catch(() => undefined);
          modifiedTime = meta.updated;
        }
        return { id: metadataId(key), name: key.slice(key.lastIndexOf("/") + 1), size: String(upload.metaSize), modifiedTime };
      });
    },
    async abortUpload(id, payloadId) {
      if (payloadId !== undefined && id !== payloadId) throw new StorageError("The upload IDs do not match.", 400);
      try {
        await withUpload(id, async (upload, db, token, signal) => {
          if (upload.completedAt) return;
          const sidecar = await gcsObject(bucket, upload.key + ".meta", token, signal);
          const payload = upload.payloadSize === null ? null : await gcsObject(bucket, upload.key, token, signal);
          const staged = await gcsObject(bucket, stagedKey(upload.key, id), token, signal);
          if (!sidecar && payload && uploadMarker(payload, id, upload.payloadSize!)) {
            await removeObject(bucket, payload.name, payload.generation, token, signal);
          }
          if (staged && uploadMarker(staged, id, upload.metaSize)) {
            await removeObject(bucket, staged.name, staged.generation, token, signal);
          }
          await db.query("DELETE FROM storage_gcs_uploads WHERE id = $1", [id]);
        });
      } catch (error) {
        if (!(error instanceof StorageError && error.status === 404)) throw error;
      }
    },
  };
}
