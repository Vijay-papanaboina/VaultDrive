import { parseVaultRecord, type VaultRecord } from "@/lib/vault-record";
import { readBoundedRequestBody } from "@/lib/bounded-request-body";
import { StorageError } from "./error";

export async function backupBytes(record: VaultRecord, existing?: Response) {
  const text = JSON.stringify(record);
  if (existing) {
    const bytes = await readBoundedRequestBody(existing, 2048);
    const stored = parseVaultRecord(JSON.parse(new TextDecoder().decode(bytes)));
    if (stored.vaultId !== record.vaultId || stored.revision > record.revision ||
      (stored.revision === record.revision && JSON.stringify(stored) !== text)) {
      throw new StorageError("The key backup conflicts with the current vault.", 409);
    }
    if (stored.revision === record.revision) return null;
  }
  return new TextEncoder().encode(text);
}
