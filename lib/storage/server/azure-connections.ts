import { randomUUID } from "node:crypto";
import { database } from "@/lib/database";
import { AZURE_ACCOUNT, AZURE_CONTAINER, AZURE_GUID, AZURE_STAGING } from "@/lib/storage/azure-setup";
import { StorageError } from "./error";
import { safeObjectPath } from "./object-path";

export interface AzureSettings {
  tenantId: string;
  clientId: string;
  account: string;
  container: string;
  prefix: string;
  allowUploads: boolean;
  allowDeletes: boolean;
}

export function parseAzureSettings(form: URLSearchParams): AzureSettings {
  const tenantId = form.get("tenantId")?.trim().toLowerCase() ?? "";
  const clientId = form.get("clientId")?.trim().toLowerCase() ?? "";
  const account = form.get("account")?.trim() ?? "";
  const container = form.get("container")?.trim() ?? "";
  const prefix = form.get("prefix")?.trim().replace(/\/$/, "") ?? "";
  if (!AZURE_GUID.test(tenantId) || !AZURE_GUID.test(clientId) || !AZURE_ACCOUNT.test(account) ||
      !AZURE_CONTAINER.test(container) ||
      (prefix && (!safeObjectPath(prefix) || Buffer.byteLength(prefix) > 900 ||
        prefix.split("/").includes(AZURE_STAGING.slice(0, -1))))) {
    throw new StorageError("Enter a valid Azure tenant, client ID, account, container, and prefix.", 400);
  }
  return { tenantId, clientId, account, container, prefix: prefix ? prefix + "/" : "", allowUploads: form.get("allowUploads") === "on", allowDeletes: form.get("allowDeletes") === "on" };
}

export async function createPendingAzureSource(ownerId: string) {
  const id = randomUUID();
  await database.query(
    `WITH expired AS (
       DELETE FROM storage_connections WHERE provider = 'azure'
         AND root_folder_id IS NULL AND created_at <= now() - interval '1 hour'
     )
     INSERT INTO storage_connections (id, owner_id, provider, label)
     VALUES ($1, $2, 'azure', 'Azure Blob Storage')`,
    [id, ownerId],
  );
  return id;
}

export async function activateAzureSource(ownerId: string, id: string, settings: AzureSettings) {
  const { rowCount } = await database.query(
    `WITH activated AS (
       UPDATE storage_connections SET root_folder_id = 'root', label = $3
       WHERE id = $1 AND owner_id = $2 AND provider = 'azure' AND root_folder_id IS NULL
         AND created_at > now() - interval '1 hour' RETURNING id
     )
     INSERT INTO storage_azure_connections (source_id, tenant_id, client_id, account, container, prefix, allow_uploads, allow_deletes)
     SELECT id, $4, $5, $6, $7, $8, $9, $10 FROM activated`,
    [id, ownerId, settings.account + "/" + settings.container + (settings.prefix ? "/" + settings.prefix.slice(0, -1) : ""),
      settings.tenantId, settings.clientId, settings.account, settings.container, settings.prefix, settings.allowUploads, settings.allowDeletes],
  );
  return rowCount === 1;
}

export async function getAzureSettings(ownerId: string, sourceId: string): Promise<AzureSettings | null> {
  const { rows } = await database.query<AzureSettings>(
    `SELECT azure.tenant_id AS "tenantId", azure.client_id AS "clientId", azure.account, azure.container, azure.prefix, azure.allow_uploads AS "allowUploads", azure.allow_deletes AS "allowDeletes"
     FROM storage_azure_connections azure JOIN storage_connections source ON source.id = azure.source_id
     WHERE source.id = $1 AND source.owner_id = $2 AND source.provider = 'azure' AND source.root_folder_id IS NOT NULL`,
    [sourceId, ownerId],
  );
  return rows[0] ?? null;
}

export async function setAzurePermissions(ownerId: string, sourceId: string, allowUploads: boolean, allowDeletes: boolean) {
  const { rowCount } = await database.query(
    `UPDATE storage_azure_connections azure SET allow_uploads = $3, allow_deletes = $4
     FROM storage_connections source WHERE azure.source_id = source.id AND source.id = $1 AND source.owner_id = $2`,
    [sourceId, ownerId, allowUploads, allowDeletes],
  );
  return rowCount === 1;
}
