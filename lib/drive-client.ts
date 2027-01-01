import { MAX_ENCRYPTED_METADATA_BYTES, MAX_METADATA_BATCH_FILES } from "@/lib/metadata-limits";
import { sessionFetch } from "@/lib/session-fetch";
import type { BreadcrumbItem, DriveFolder, DriveMetaFile } from "@/types";
import { storageApiPath } from "@/lib/storage-paths";

export async function fetchSubfolders(sourceId: string, parentId: string, signal?: AbortSignal): Promise<DriveFolder[]> {
  const params = new URLSearchParams({ parentId });
  const res = await sessionFetch(
    storageApiPath(sourceId, `folders?${params.toString()}`),
    { signal, cache: "no-store" }
  );
  if (!res.ok) throw new Error("Failed to fetch folders");
  const data = await res.json();
  return data.folders as DriveFolder[];
}

export async function fetchBreadcrumbs(sourceId: string, folderId: string, signal?: AbortSignal): Promise<BreadcrumbItem[]> {
  const params = new URLSearchParams({ folderId });
  const res = await sessionFetch(
    storageApiPath(sourceId, `path?${params.toString()}`),
    { signal, cache: "no-store" }
  );
  if (!res.ok) throw new Error("Failed to fetch breadcrumbs");
  const data = await res.json();
  return data.path as BreadcrumbItem[];
}

export async function fetchMetaList(sourceId: string, folderId: string, signal?: AbortSignal): Promise<DriveMetaFile[]> {
  const params = new URLSearchParams({ folderId });
  const res = await sessionFetch(
    storageApiPath(sourceId, `meta?${params.toString()}`),
    { signal, cache: "no-store" }
  );
  if (!res.ok) throw new Error(`Failed to list meta files: HTTP ${res.status}`);
  const data = await res.json();
  return data.files as DriveMetaFile[];
}

async function* readMetadataFrames(sourceId: string, ids: string[], signal: AbortSignal) {
  const response = await sessionFetch(storageApiPath(sourceId, "meta/batch"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }), signal, cache: "no-store",
  });
  if (!response.ok || !response.body) throw new Error("Failed to fetch metadata: HTTP " + response.status);
  const reader = response.body.getReader();
  let chunk = new Uint8Array(0);
  let offset = 0;
  async function readExact(length: number) {
    const bytes = new Uint8Array(length);
    let written = 0;
    while (written < length) {
      signal.throwIfAborted();
      if (offset === chunk.length) {
        const result = await reader.read();
        if (result.done) throw new Error("Incomplete metadata batch.");
        chunk = result.value;
        offset = 0;
      }
      const count = Math.min(length - written, chunk.length - offset);
      bytes.set(chunk.subarray(offset, offset + count), written);
      offset += count;
      written += count;
    }
    return bytes;
  }
  const seen = new Set<number>();
  try {
    while (seen.size < ids.length) {
      const header = new DataView((await readExact(8)).buffer);
      const index = header.getUint32(0);
      const length = header.getUint32(4);
      if (index >= ids.length || seen.has(index) || length > MAX_ENCRYPTED_METADATA_BYTES) {
        throw new Error("Invalid metadata batch.");
      }
      seen.add(index);
      yield { id: ids[index], bytes: length ? await readExact(length) : undefined };
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function* fetchMetaBatch(sourceId: string, fileIds: string[], signal: AbortSignal) {
  const ids = [...new Set(fileIds)];
  for (let start = 0; start < ids.length; start += MAX_METADATA_BATCH_FILES) {
    const batch = ids.slice(start, start + MAX_METADATA_BATCH_FILES);
    const remaining = new Set(batch);
    try {
      for await (const item of readMetadataFrames(sourceId, batch, signal)) {
        remaining.delete(item.id);
        yield item;
      }
    } catch {
      signal.throwIfAborted();
      for (const id of remaining) yield { id, bytes: undefined };
    }
  }
}

export async function trashMetaFile(
  sourceId: string,
  metaFileId: string,
  expectedMetaName: string,
  expectedModifiedTime: string,
  signal?: AbortSignal,
  expectedRevision?: string
): Promise<{ metaFileId: string; payloadFileId: string }> {
  const response = await sessionFetch(storageApiPath(sourceId, `meta/${encodeURIComponent(metaFileId)}`), {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedMetaName, expectedModifiedTime, expectedRevision }),
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    const message = (await response.text()).trim();
    throw new Error(message || "Could not delete this file pair.");
  }
  const result = await response.json() as { metaFileId?: unknown; payloadFileId?: unknown };
  if (result.metaFileId !== metaFileId || typeof result.payloadFileId !== "string") {
    throw new Error("The server returned an invalid deletion confirmation.");
  }
  return { metaFileId: result.metaFileId, payloadFileId: result.payloadFileId };
}

export async function updateMetaFile(
  sourceId: string,
  fileId: string,
  encryptedBytes: Uint8Array,
  expectedModifiedTime?: string,
  expectedRevision?: string
): Promise<DriveMetaFile> {
  const headers: HeadersInit = {
    "Content-Type": "application/octet-stream",
  };
  if (expectedModifiedTime) {
    headers["If-Unmodified-Since"] = expectedModifiedTime;
  }

  if (expectedRevision) headers["X-VaultDrive-Revision"] = expectedRevision;

  const res = await sessionFetch(storageApiPath(sourceId, `meta/${encodeURIComponent(fileId)}`), {
    method: "PUT",
    headers,
    body: new Uint8Array(encryptedBytes),
    cache: "no-store",
  });
  if (!res.ok) {
    const message = await res.text();
    throw new Error(message || `Failed to update metadata file: HTTP ${res.status}`);
  }
  const data = await res.json();
  return data.file as DriveMetaFile;
}
