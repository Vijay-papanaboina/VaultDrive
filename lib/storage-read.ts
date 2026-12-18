import { createDirectPayloadSource, type DirectPayloadSource, type DirectPayloadSourceOptions } from "@/lib/direct-payload-source";
import { storageApiPath } from "@/lib/storage-paths";

export function openStorageRead(
  sourceId: string,
  metaFileId: string,
  options: Omit<DirectPayloadSourceOptions, "sessionUrl"> = {},
): DirectPayloadSource {
  return createDirectPayloadSource(metaFileId, {
    ...options,
    sessionUrl: storageApiPath(sourceId, `payload/${encodeURIComponent(metaFileId)}`),
  });
}
