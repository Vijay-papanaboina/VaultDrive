import type { StorageConnector } from "./connector";
import { StorageError } from "./error";

type ObjectInfo = { revision?: string; modifiedTime?: string } | null;

// The provider adapters resolve both names beneath the configured source prefix.
export async function deleteObjectPair(
  id: string,
  metadata: string,
  payloadFileId: string,
  expected: Parameters<StorageConnector["trash"]>[1],
  inspect: (key: string) => Promise<ObjectInfo>,
  remove: (key: string, revision: string) => Promise<void>,
) {
  const payload = metadata.slice(0, -5);
  if (metadata.split("/").at(-1) !== expected.expectedMetaName || !expected.expectedRevision) {
    throw new StorageError("Refresh the file list before deleting this pair.", 409);
  }
  const [sidecar, original] = await Promise.all([inspect(metadata), inspect(payload)]);
  if (!sidecar || !original) throw new StorageError("The encrypted file pair is incomplete.", 404);
  if (sidecar.revision !== expected.expectedRevision || sidecar.modifiedTime !== expected.expectedModifiedTime || !original.revision) {
    throw new StorageError("The file changed. Refresh the file list before deleting it.", 409);
  }
  await remove(payload, original.revision);
  try {
    await remove(metadata, sidecar.revision);
  } catch {
    throw new StorageError("The payload was deleted but the metadata could not be removed. Check the source before retrying.", 409);
  }
  return { metaFileId: id, payloadFileId };
}
