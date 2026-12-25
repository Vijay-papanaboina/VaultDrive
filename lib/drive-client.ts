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

export async function fetchMetaBytes(
  sourceId: string,
  metaFileId: string,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const response = await sessionFetch(storageApiPath(sourceId, `meta/${encodeURIComponent(metaFileId)}`), { signal, cache: "no-store" });
  if (!response.ok) throw new Error(`Failed to fetch metadata file: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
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
