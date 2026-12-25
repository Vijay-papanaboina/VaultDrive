import { randomUUID } from "node:crypto";
import { isGcsBucketName, isGcsProjectId } from "@/lib/storage/gcs-setup";
import { database } from "@/lib/database";
import { StorageError } from "./error";
import { safeObjectPath } from "./object-path";

export interface GcsSettings {
  projectId: string;
  bucket: string;
  prefix: string;
  allowUploads: boolean;
  allowDeletes: boolean;
}

export function gcsAccountName(sourceId: string) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sourceId)) {
    throw new StorageError("Invalid storage connection.", 400);
  }
  return "vd-" + sourceId.replaceAll("-", "").slice(0, 26);
}

export function parseGcsSettings(form: URLSearchParams): GcsSettings {
  const projectId = form.get("projectId")?.trim() ?? "";
  const bucket = form.get("bucket")?.trim() ?? "";
  const prefix = form.get("prefix")?.trim().replace(/\/$/, "") ?? "";
  if (!isGcsProjectId(projectId) || !isGcsBucketName(bucket) ||
      (prefix && (!safeObjectPath(prefix) || Buffer.byteLength(prefix) > 900))) {
    throw new StorageError("Enter a valid Google Cloud project ID, bucket and prefix.", 400);
  }
  return { projectId, bucket, prefix: prefix ? prefix + "/" : "", allowUploads: form.get("allowUploads") === "on", allowDeletes: form.get("allowDeletes") === "on" };
}

export async function createPendingGcsSource(ownerId: string) {
  const id = randomUUID();
  await database.query(
    `WITH expired AS (
       DELETE FROM storage_connections WHERE provider = 'gcs'
         AND root_folder_id IS NULL AND created_at <= now() - interval '1 hour'
     )
     INSERT INTO storage_connections (id, owner_id, provider, label)
     VALUES ($1, $2, 'gcs', 'Google Cloud Storage')`,
    [id, ownerId],
  );
  return id;
}

export async function activateGcsSource(ownerId: string, id: string, settings: GcsSettings) {
  const { rowCount } = await database.query(
    `WITH activated AS (
       UPDATE storage_connections SET root_folder_id = 'root', label = $3
       WHERE id = $1 AND owner_id = $2 AND provider = 'gcs' AND root_folder_id IS NULL
         AND created_at > now() - interval '1 hour' RETURNING id
     )
     INSERT INTO storage_gcs_connections (source_id, project_id, bucket, prefix, allow_uploads, allow_deletes)
     SELECT id, $4, $5, $6, $7, $8 FROM activated`,
    [id, ownerId, settings.bucket + (settings.prefix ? "/" + settings.prefix.slice(0, -1) : ""),
      settings.projectId, settings.bucket, settings.prefix, settings.allowUploads, settings.allowDeletes],
  );
  return rowCount === 1;
}

export async function getGcsSettings(ownerId: string, sourceId: string): Promise<GcsSettings | null> {
  const { rows } = await database.query<GcsSettings>(
    `SELECT gcs.project_id AS "projectId", gcs.bucket, gcs.prefix, gcs.allow_uploads AS "allowUploads", gcs.allow_deletes AS "allowDeletes"
     FROM storage_gcs_connections gcs JOIN storage_connections source ON source.id = gcs.source_id
     WHERE source.id = $1 AND source.owner_id = $2 AND source.provider = 'gcs' AND source.root_folder_id IS NOT NULL`,
    [sourceId, ownerId],
  );
  return rows[0] ?? null;
}

export async function setGcsPermissions(ownerId: string, sourceId: string, allowUploads: boolean, allowDeletes: boolean) {
  const { rowCount } = await database.query(
    `UPDATE storage_gcs_connections gcs SET allow_uploads = $3, allow_deletes = $4
     FROM storage_connections source WHERE gcs.source_id = source.id AND source.id = $1 AND source.owner_id = $2`,
    [sourceId, ownerId, allowUploads, allowDeletes],
  );
  return rowCount === 1;
}
