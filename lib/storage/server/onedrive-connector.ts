import { readBoundedRequestBody } from "@/lib/bounded-request-body";
import { oneDriveUrl } from "@/lib/onedrive-url";
import type { StorageConnection } from "./connections";
import type { StorageConnector } from "./connector";
import { StorageError } from "./error";
import { encodeId, isVaultMetadata, metadata, oneDriveGraph, type Item } from "./onedrive-graph";
import { oneDriveUploads } from "./onedrive-upload";

export function oneDriveConnector(source: StorageConnection): StorageConnector {
  const graph = oneDriveGraph(source);
  const paired = (folder: string, meta: Item, signal?: AbortSignal) =>
    graph.named(folder, meta.name.slice(0, -5), signal);

  return {
    ...oneDriveUploads(source, graph),
    breadcrumbs: graph.path,
    async listFolders(id, signal) {
      return (await graph.children(id, signal)).filter(item => item.folder).map(item => ({
        id: encodeId(item.id), name: item.name, modifiedTime: item.lastModifiedDateTime,
      }));
    },
    async listMetadata(id, signal) {
      return (await graph.children(id, signal)).filter(isVaultMetadata).map(metadata);
    },
    async readMetadata(id, signal) {
      const { item } = await graph.scopedMeta(id, signal);
      const response = await fetch(oneDriveUrl(item["@microsoft.graph.downloadUrl"], "read"), {
        cache: "no-store", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new StorageError("OneDrive metadata could not be read.", 502);
      }
      const body = await readBoundedRequestBody(response, item.size);
      if (body.byteLength !== item.size) throw new StorageError("OneDrive metadata changed.", 409);
      return new Response(new Uint8Array(body));
    },
    async updateMetadata(id, content, expected) {
      const { item } = await graph.scopedMeta(id);
      if (!expected || expected !== item.lastModifiedDateTime) throw new StorageError("Metadata changed. Refresh first.", 409);
      const updated = await graph.request(graph.itemPath(id) + "/content", {
        method: "PUT", headers: { "Content-Type": "application/octet-stream", "If-Match": item.eTag },
        body: new Uint8Array(content),
      });
      return metadata(graph.check(updated));
    },
    async trash(id, expected) {
      const { item, folder } = await graph.scopedMeta(id);
      if (expected.expectedMetaName !== item.name || expected.expectedModifiedTime !== item.lastModifiedDateTime) {
        throw new StorageError("Metadata changed. Refresh first.", 409);
      }
      const payload = await paired(folder, item);
      const remove = (file: Item) => graph.request(graph.itemPath(encodeId(file.id)), {
        method: "DELETE", headers: { "If-Match": file.eTag },
      });
      await remove(payload);
      try {
        await remove(item);
      } catch {
        throw new StorageError("The payload moved to the OneDrive recycle bin, but its metadata remains. Restore the payload before retrying.", 409);
      }
      return { metaFileId: id, payloadFileId: encodeId(payload.id) };
    },
    async openRead(id, signal) {
      const { item, folder } = await graph.scopedMeta(id, signal);
      const payload = await paired(folder, item, signal);
      if (!payload.size) throw new StorageError("Empty OneDrive payload.", 409);
      return {
        transport: "onedrive", downloadUri: oneDriveUrl(payload["@microsoft.graph.downloadUrl"], "read"),
        encryptedSize: payload.size, payloadFileId: encodeId(payload.id), revision: payload.eTag,
        expiresAt: Date.now() + 180_000, partialDownloadAllowed: true,
      };
    },
  };
}
