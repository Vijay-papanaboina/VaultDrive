import { randomUUID } from "node:crypto";
import { database } from "@/lib/database";
import { getOwnedSource } from "./connections";

export interface S3Settings {
  roleArn: string;
  bucket: string;
  region: string;
  prefix: string;
  allowUploads: boolean;
  allowDeletes: boolean;
}

export async function createPendingS3Source(ownerId: string) {
  const id = randomUUID();
  await database.query(
    `WITH expired AS (
      DELETE FROM storage_connections WHERE provider = 's3'
        AND root_folder_id IS NULL AND created_at <= now() - interval '1 hour'
    )
    INSERT INTO storage_connections (id, owner_id, provider, label)
    VALUES ($1, $2, 's3', 'Amazon S3')`,
    [id, ownerId],
  );
  return id;
}

export async function getPendingS3Source(ownerId: string, id: string) {
  const source = await getOwnedSource(ownerId, id);
  return source?.provider === "s3" && source.rootFolderId === null
    ? { id: source.id, externalId: source.id }
    : null;
}

export async function activateS3Source(ownerId: string, id: string, settings: S3Settings) {
  const { rowCount } = await database.query(
    `WITH activated AS (
      UPDATE storage_connections
      SET root_folder_id = 'root', label = $3
      WHERE id = $1 AND owner_id = $2 AND provider = 's3' AND root_folder_id IS NULL
        AND created_at > now() - interval '1 hour'
      RETURNING id
    )
    INSERT INTO storage_s3_connections (source_id, role_arn, bucket, region, prefix, allow_uploads, allow_deletes)
    SELECT id, $4, $5, $6, $7, $8, $9 FROM activated`,
    [id, ownerId, settings.prefix ? `${settings.bucket}/${settings.prefix.slice(0, -1)}` : settings.bucket,
      settings.roleArn, settings.bucket, settings.region, settings.prefix, settings.allowUploads, settings.allowDeletes],
  );
  return rowCount === 1;
}

export async function getS3Settings(ownerId: string, sourceId: string): Promise<S3Settings | null> {
  const { rows } = await database.query<S3Settings>(
    `SELECT s3.role_arn AS "roleArn", s3.bucket, s3.region, s3.prefix,
      COALESCE((to_jsonb(s3)->>'allow_uploads')::boolean, false) AS "allowUploads", s3.allow_deletes AS "allowDeletes"
    FROM storage_s3_connections s3
    JOIN storage_connections source ON source.id = s3.source_id
    WHERE source.id = $1 AND source.owner_id = $2 AND source.provider = 's3' AND source.root_folder_id IS NOT NULL`,
    [sourceId, ownerId],
  );
  return rows[0] ?? null;
}

export async function setS3Permissions(ownerId: string, sourceId: string, allowUploads: boolean, allowDeletes: boolean) {
  const { rowCount } = await database.query(
    `UPDATE storage_s3_connections s3 SET allow_uploads = $3, allow_deletes = $4
     FROM storage_connections source
     WHERE s3.source_id = source.id AND source.id = $1 AND source.owner_id = $2`,
    [sourceId, ownerId, allowUploads, allowDeletes],
  );
  return rowCount === 1;
}
