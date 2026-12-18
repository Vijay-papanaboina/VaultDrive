import { randomUUID } from "node:crypto";
import { database } from "@/lib/database";

export interface StorageConnection {
  id: string;
  ownerId: string;
  provider: string;
  label: string;
  googleSubject: string;
  credential: string;
  rootFolderId: string | null;
}

const connectionFields = `id, owner_id AS "ownerId", provider, label,
  google_subject AS "googleSubject", credential, root_folder_id AS "rootFolderId"`;

export async function listStorageSources(ownerId: string) {
  const result = await database.query<{ id: string; label: string; provider: string; rootFolderId: string | null }>(
    `SELECT id, label, provider, root_folder_id AS "rootFolderId" FROM storage_connections
      WHERE owner_id = $1 AND (root_folder_id IS NOT NULL OR created_at > now() - interval '1 hour')
      ORDER BY created_at`,
    [ownerId],
  );
  return result.rows;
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
) {
  const id = randomUUID();
  await database.query(
    `WITH expired AS (
      DELETE FROM storage_connections WHERE root_folder_id IS NULL AND created_at <= now() - interval '1 hour'
    )
    INSERT INTO storage_connections (id, owner_id, provider, label, google_subject, credential)
    VALUES ($1, $2, 'google-drive', $3, $4, $5)`,
    [id, ownerId, label, googleSubject, seal(id)],
  );
  return id;
}

export async function activateDriveSource(
  source: StorageConnection,
  rootFolderId: string,
  label: string,
  rebind: (source: StorageConnection, id: string) => string,
) {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [source.ownerId, source.googleSubject]);
    const pending = await client.query<StorageConnection>(
      `SELECT ${connectionFields} FROM storage_connections WHERE owner_id = $1 AND id = $2
        AND root_folder_id IS NULL AND created_at > now() - interval '1 hour' FOR UPDATE`,
      [source.ownerId, source.id],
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

export async function removeStorageSource(ownerId: string, id: string) {
  await database.query("DELETE FROM storage_connections WHERE owner_id = $1 AND id = $2", [ownerId, id]);
}
