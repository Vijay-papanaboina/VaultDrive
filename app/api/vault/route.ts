import { requireActiveSource } from "@/lib/storage/server/connections";
import { database } from "@/lib/database";
import { parseVaultRecord } from "@/lib/vault-record";
import { readStorageJson } from "@/lib/storage/server/body";
import { StorageError } from "@/lib/storage/server/error";
import { assertSameOrigin, NO_STORE, requireStorageSession, storageErrorResponse } from "@/lib/storage/server/request";

async function vaultSource(request: Request) {
  const { user } = await requireStorageSession(request.headers);
  const sourceId = new URL(request.url).searchParams.get("sourceId");
  const source = sourceId && await requireActiveSource(user.id, sourceId);
  if (!source) throw new StorageError("Storage source not found.", 404);
  return source;
}

export async function GET(request: Request) {
  try {
    const source = await vaultSource(request);
    const { rows } = await database.query("SELECT envelope FROM vault_keys WHERE owner_id = $1 AND source_id = $2", [source.ownerId, source.id]);
    return Response.json({ record: rows[0]?.envelope ?? null }, { headers: NO_STORE });
  } catch (error) {
    return storageErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    assertSameOrigin(request);
    const source = await vaultSource(request);
    const { record, previous } = await readStorageJson(request, 2048);
    let envelope;
    try {
      envelope = parseVaultRecord(record);
    } catch {
      throw new StorageError("Invalid vault key record.", 400);
    }
    if (previous !== 0 && (typeof previous !== "number" || !Number.isSafeInteger(previous) ||
      previous < 1 || envelope.revision !== previous + 1)) {
      throw new StorageError("Invalid vault key revision.", 400);
    }
    const result = previous === 0
      ? await database.query(
        `INSERT INTO vault_keys (owner_id, vault_id, revision, envelope, source_id)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [source.ownerId, envelope.vaultId, envelope.revision, envelope, source.id],
      )
      : await database.query(
        `UPDATE vault_keys SET envelope = $4, revision = $3, updated_at = now()
         WHERE owner_id = $1 AND vault_id = $2 AND revision = $5 AND source_id = $6`,
        [source.ownerId, envelope.vaultId, envelope.revision, envelope, previous, source.id],
      );
    if (result.rowCount !== 1) throw new StorageError("Vault changed. Reload and unlock again.", 409);
    return Response.json({ saved: true }, { headers: NO_STORE });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
