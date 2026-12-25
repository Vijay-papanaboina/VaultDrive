import { randomUUID } from "node:crypto";
import { database } from "@/lib/database";
import { StorageError } from "./error";

export interface StorageConnection {
  id: string;
  ownerId: string;
  provider: string;
  label: string;
  displayName: string;
  googleSubject: string | null;
  credential: string | null;
  rootFolderId: string | null;
}

const connectionFields = `id, owner_id AS "ownerId", provider, label, display_name AS "displayName",
  google_subject AS "googleSubject", credential, root_folder_id AS "rootFolderId"`;

export async function listStorageSources(ownerId: string) {
  const result = await database.query<{ id: string; label: string; displayName: string; provider: string; rootFolderId: string | null }>(
    `SELECT id, label, display_name AS "displayName", provider, root_folder_id AS "rootFolderId" FROM storage_connections
      WHERE owner_id = $1 AND (root_folder_id IS NOT NULL OR created_at > now() - interval '1 hour')
      ORDER BY created_at`,
    [ownerId],
  );
  const ids = result.rows.filter((source) => source.provider === "s3" && source.rootFolderId).map(({ id }) => id);
  const enabled = new Set<string>();
  if (ids.length) {
    const { rows } = await database.query<{ id: string }>(
      `SELECT source_id AS id FROM storage_s3_connections s3
       WHERE source_id = ANY($1::uuid[]) AND (to_jsonb(s3)->>'allow_uploads')::boolean`,
      [ids],
    );
    for (const { id } of rows) enabled.add(id);
  }
  const gcsIds = result.rows.filter((source) => source.provider === "gcs" && source.rootFolderId).map(({ id }) => id);
  if (gcsIds.length) {
    const { rows } = await database.query<{ id: string }>(
      "SELECT source_id AS id FROM storage_gcs_connections WHERE source_id = ANY($1::uuid[]) AND allow_uploads",
      [gcsIds],
    );
    for (const { id } of rows) enabled.add(id);
  }
  const azureIds = result.rows.filter((source) => source.provider === "azure" && source.rootFolderId).map(({ id }) => id);
  if (azureIds.length) {
    const { rows } = await database.query<{ id: string }>(
      "SELECT source_id AS id FROM storage_azure_connections WHERE source_id = ANY($1::uuid[]) AND allow_uploads",
      [azureIds],
    );
    for (const { id } of rows) enabled.add(id);
  }
  return result.rows.map((source) => ({ ...source, allowUploads: ["google-drive", "onedrive", "dropbox"].includes(source.provider) || enabled.has(source.id) }));
}

export async function getOwnedSource(ownerId: string, id: string): Promise<StorageConnection | null> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return null;
  const result = await database.query<StorageConnection>(
    `SELECT ${connectionFields} FROM storage_connections WHERE owner_id = $1 AND id = $2
      AND (root_folder_id IS NOT NULL OR created_at > now() - interval '1 hour')`,
    [ownerId, id],
  );
  return result.rows[0] ?? null;
}

export async function requireActiveSource(ownerId: string, id: string) {
  const source = await getOwnedSource(ownerId, id);
  return source?.rootFolderId ? { ...source, rootFolderId: source.rootFolderId } : null;
}

export async function createPendingDriveSource(
  ownerId: string,
  googleSubject: string,
  label: string,
  seal: (id: string) => string,
  provider: "google-drive" | "onedrive" | "dropbox" = "google-drive",
) {
  const id = randomUUID();
  await database.query(
    `WITH expired AS (
      DELETE FROM storage_connections WHERE provider = $6 AND root_folder_id IS NULL AND created_at <= now() - interval '1 hour'
    )
    INSERT INTO storage_connections (id, owner_id, provider, label, google_subject, credential)
    VALUES ($1, $2, $6, $3, $4, $5)`,
    [id, ownerId, label, googleSubject, seal(id), provider],
  );
  return id;
}

export async function activateDriveSource(
  source: StorageConnection,
  rootFolderId: string,
  label: string,
  rebind: (source: StorageConnection, id: string) => string,
) {
  if (!["google-drive", "onedrive", "dropbox"].includes(source.provider) || !source.googleSubject) return null;
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [source.ownerId, source.googleSubject]);
    const pending = await client.query<StorageConnection>(
      `SELECT ${connectionFields} FROM storage_connections WHERE owner_id = $1 AND id = $2 AND provider = $3
        AND root_folder_id IS NULL AND created_at > now() - interval '1 hour' FOR UPDATE`,
      [source.ownerId, source.id, source.provider],
    );
    const current = pending.rows[0];
    if (!current) {
      await client.query("ROLLBACK");
      return null;
    }
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM storage_connections WHERE owner_id = $1 AND provider = $2 AND google_subject = $3
        AND root_folder_id = $4 FOR UPDATE`,
      [current.ownerId, current.provider, current.googleSubject, rootFolderId],
    );
    const existingId = existing.rows[0]?.id;
    if (existingId) {
      await client.query("UPDATE storage_connections SET credential = $1 WHERE id = $2", [rebind(current, existingId), existingId]);
      await client.query("DELETE FROM storage_connections WHERE id = $1", [current.id]);
    } else {
      await client.query("UPDATE storage_connections SET root_folder_id = $1, label = $2 WHERE id = $3", [rootFolderId, label, current.id]);
    }
    await client.query("COMMIT");
    return existingId ?? current.id;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function renameStorageSource(ownerId: string, id: string, name: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return false;
  try {
    const result = await database.query(
      "UPDATE storage_connections SET display_name = $3 WHERE owner_id = $1 AND id = $2 AND root_folder_id IS NOT NULL",
      [ownerId, id, name],
    );
    return result.rowCount === 1;
  } catch (error) {
    if (error instanceof Error && "constraint" in error && error.constraint === "storage_connections_owner_display_name") {
      throw new StorageError("You already have a source with this name. Choose another name.", 409);
    }
    throw error;
  }
}

export async function removeStorageSource(ownerId: string, id: string) {
  await database.query("DELETE FROM storage_connections WHERE owner_id = $1 AND id = $2", [ownerId, id]);
}
