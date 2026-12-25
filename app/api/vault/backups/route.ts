import { database } from "@/lib/database";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { parseVaultRecord } from "@/lib/vault-record";
import { listStorageSources } from "@/lib/storage/server/connections";
import { assertSameOrigin, NO_STORE, requireStorageSession, storageConnectorForOwner, storageErrorResponse } from "@/lib/storage/server/request";
import { StorageError } from "@/lib/storage/server/error";

export const maxDuration = 120;

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const { user } = await requireStorageSession(request.headers);
    const url = new URL(request.url);
    const source = (await listStorageSources(user.id)).find(item =>
      item.id === url.searchParams.get("sourceId") && item.rootFolderId);
    if (!source) throw new StorageError("Storage source not found.", 404);
    const { rows } = await database.query(
      `SELECT v.envelope, b.revision AS synced FROM vault_keys v
       LEFT JOIN vault_key_backups b ON b.source_id = v.source_id
       WHERE v.owner_id = $1 AND v.source_id = $2`,
      [user.id, source.id],
    );
    if (!rows.length) throw new StorageError("Create a vault first.", 404);
    const record = parseVaultRecord(rows[0].envelope);
    const verify = url.searchParams.get("verify") === "1";
    const failed: string[] = [];
    const skipped: string[] = [];
    if (!source.allowUploads) skipped.push(source.displayName);
    else if (verify || Number(rows[0].synced) !== record.revision) {
      let client: PoolClient | undefined;
      try {
        request.signal.throwIfAborted();
        const connector = await storageConnectorForOwner(user.id, source.id);
        client = await database.connect();
        // Transaction locks stay on one PostgreSQL backend even with transaction pooling.
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout = '15s'");
        await client.query("SELECT pg_advisory_xact_lock(hashtext('vault_backup'), hashtext($1))", [source.id]);
        request.signal.throwIfAborted();
        const latest = await client.query(
          `SELECT v.revision, b.revision AS synced FROM vault_keys v
           LEFT JOIN vault_key_backups b ON b.source_id = $2 WHERE v.owner_id = $1 AND v.source_id = $2`,
          [user.id, source.id],
        );
        if (Number(latest.rows[0]?.revision) !== record.revision) throw new StorageError("Vault changed.", 409);
        if (!verify && Number(latest.rows[0].synced) === record.revision) {
          await client.query("COMMIT");
          return Response.json({ failed, skipped }, { headers: NO_STORE });
        }
        if (verify && Number(latest.rows[0].synced) === record.revision) {
          await client.query("DELETE FROM vault_key_backups WHERE source_id = $1 AND revision = $2", [source.id, record.revision]);
        }
        try {
          for (const copy of ["backup", "main"]) {
            request.signal.throwIfAborted();
            const name = createHash("sha256").update(source.id + ":" + copy).digest("hex").slice(0, 32) + ".dat";
            await connector.saveVaultKey(name, record, request.signal);
          }
        } catch {
          // A failed verification must leave the source eligible for a retry.
          await client.query("COMMIT");
          failed.push(source.displayName);
          return Response.json({ failed, skipped }, { headers: NO_STORE });
        }
        await client.query(
          `INSERT INTO vault_key_backups (source_id, revision) VALUES ($1, $2)
           ON CONFLICT (source_id) DO UPDATE SET revision = EXCLUDED.revision, synced_at = now()
           WHERE vault_key_backups.revision < EXCLUDED.revision`,
          [source.id, record.revision],
        );
        await client.query("COMMIT");
      } catch {
        failed.push(source.displayName);
        if (client) {
          await client.query("ROLLBACK").catch(() => {
            client?.release(true);
            client = undefined;
          });
        }
      } finally {
        client?.release();
      }
    }
    return Response.json({ failed, skipped }, { headers: NO_STORE });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
